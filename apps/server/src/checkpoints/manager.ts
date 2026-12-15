import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PathGuard } from '../tools/path-guard.ts';
import { ShadowGitStore } from './shadow-git.ts';
import { CheckpointStore } from './store.ts';
import {
  CheckpointError,
  type FileCheckpointEntry,
  type FileCheckpointView,
  type NonRecoverableOpEntry,
  type RestoreConflict,
  type RestoreResult,
  type StageCheckpointView,
} from './types.ts';

const MAX_DIFF_BYTES = 512 * 1024;
const MAX_DIFF_PREVIEW_CHARS = 8_000;
const SCOPE_NOTICE =
  '恢复范围覆盖工作区所有文件修改（包括直接文件工具及 Shell / Python / MCP 通过影子快照捕获的改动）；不撤销数据库、网络请求或远程服务等外部副作用。';

export interface PreEditSnapshot {
  readonly relPath: string;
  readonly canonicalPath: string;
  readonly exists: boolean;
  readonly sha256: string | null;
  readonly mode: number | null;
  readonly data: Buffer | null;
}

function hashBuffer(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function looksBinary(data: Buffer): boolean {
  const sample = data.subarray(0, Math.min(data.byteLength, 8192));
  return sample.includes(0);
}

function buildDiffPreview(relPath: string, before: Buffer | null, after: Buffer | null): string {
  if (before === null && after === null) return `--- ${relPath}\n+++ ${relPath}\n(no change)`;
  if ((before !== null && (before.byteLength > MAX_DIFF_BYTES || looksBinary(before)))
    || (after !== null && (after.byteLength > MAX_DIFF_BYTES || looksBinary(after)))) {
    return `Binary or large file change: ${relPath} (${before ? `${String(before.byteLength)}B` : 'absent'} -> ${after ? `${String(after.byteLength)}B` : 'deleted'})`;
  }
  const beforeLines = before === null ? [] : before.toString('utf8').split('\n');
  const afterLines = after === null ? [] : after.toString('utf8').split('\n');
  const lines: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];

  let prefix = 0;
  while (prefix < beforeLines.length && prefix < afterLines.length && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix
    && suffix < afterLines.length - prefix
    && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);
  if (removed.length === 0 && added.length === 0) return `--- ${relPath}\n+++ ${relPath}\n(no textual delta)`;

  lines.push(`@@ -${String(prefix + 1)},${String(removed.length)} +${String(prefix + 1)},${String(added.length)} @@`);
  for (const l of removed.slice(0, 120)) lines.push('-' + l);
  if (removed.length > 120) lines.push(`... (${String(removed.length - 120)} more removed lines)`);
  for (const l of added.slice(0, 120)) lines.push('+' + l);
  if (added.length > 120) lines.push(`... (${String(added.length - 120)} more added lines)`);

  const joined = lines.join('\n');
  return joined.length > MAX_DIFF_PREVIEW_CHARS ? joined.slice(0, MAX_DIFF_PREVIEW_CHARS) + '\n…(truncated)' : joined;
}

function writeAtomic(targetPath: string, data: Buffer, mode: number | null): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = targetPath + '.helm-restore-' + randomUUID();
  writeFileSync(tmp, data);
  if (mode !== null) {
    try { chmodSync(tmp, mode & 0o777); } catch { /* ignore */ }
  }
  renameSync(tmp, targetPath);
}

function removeEmptyParents(filePath: string, workspaceRoot: string): void {
  let root: string;
  try { root = realpathSync(workspaceRoot); } catch { root = resolve(workspaceRoot); }
  let dir = dirname(resolve(filePath));
  while (dir !== root && dir.startsWith(root + '/')) {
    try {
      if (readdirSync(dir).length > 0) break;
      rmdirSync(dir);
      dir = dirname(dir);
    } catch {
      break;
    }
  }
}

export interface CheckpointManagementApi {
  listCheckpoints(sessionId: string, cwd: string): StageCheckpointView[];
  restore(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly checkpointId: string;
    readonly scope: 'file' | 'stage';
    readonly path?: string;
    readonly force?: boolean;
  }): RestoreResult;
  deleteSession(sessionId: string): void;
}

export class CheckpointManager implements CheckpointManagementApi {
  readonly #store: CheckpointStore;
  readonly #shadow: ShadowGitStore;
  readonly #protectedPaths: readonly string[];

  constructor(options: { readonly dataDir: string; readonly protectedPaths?: readonly string[] }) {
    this.#store = new CheckpointStore(options.dataDir);
    this.#shadow = new ShadowGitStore(options.dataDir);
    this.#protectedPaths = [resolve(options.dataDir), ...(options.protectedPaths ?? [])];
  }

  captureShadowBefore(sessionId: string, cwd: string): string | null {
    return this.#shadow.captureTree(sessionId, cwd);
  }

  recordShadowAfter(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly runId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly beforeTree: string;
  }): void {
    const afterTree = this.#shadow.captureTree(input.sessionId, input.cwd);
    if (afterTree === null || afterTree === input.beforeTree) return;
    const changes = this.#shadow.diffTrees(input.sessionId, input.cwd, input.beforeTree, afterTree);
    if (changes.length === 0) return;

    const guard = this.#guard(input.cwd);
    const now = Date.now();
    const stage = this.#store.ensureStage({
      checkpointId: randomUUID(),
      sessionId: input.sessionId,
      runId: input.runId,
      now,
    });

    for (const change of changes) {
      let canonical: string;
      try {
        canonical = guard.resolve(change.path);
      } catch {
        continue;
      }
      const relPath = guard.relativePath(canonical);
      const beforeData = change.status === 'A'
        ? null
        : this.#shadow.readBlobAtTree(input.sessionId, input.cwd, input.beforeTree, change.path);
      const beforeExists = beforeData !== null;
      const beforeSha256 = beforeData === null ? null : this.#store.saveBlob(beforeData);

      let afterExists = false;
      let afterData: Buffer | null = null;
      let afterSha256: string | null = null;
      let afterMode: number | null = null;
      if (existsSync(canonical) && statSync(canonical).isFile()) {
        afterExists = true;
        afterMode = statSync(canonical).mode;
        afterData = readFileSync(canonical);
        afterSha256 = this.#store.saveBlob(afterData);
      }
      if (beforeExists === afterExists && beforeSha256 === afterSha256) continue;

      const existingEntry = this.#store.getFileEntry(stage.checkpointId, relPath);
      const effectiveBeforeData = existingEntry !== null
        ? (existingEntry.beforeSha256 === null ? null : this.#store.readBlob(existingEntry.beforeSha256))
        : beforeData;

      this.#store.upsertFileEntry({
        entryId: randomUUID(),
        checkpointId: stage.checkpointId,
        sessionId: input.sessionId,
        runId: input.runId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        relPath,
        beforeExists,
        beforeSha256,
        beforeMode: beforeExists ? afterMode : null,
        afterExists,
        afterSha256,
        diffPreview: buildDiffPreview(relPath, effectiveBeforeData, afterData),
        updatedAt: now,
      });
    }
  }

  deleteSession(sessionId: string): void {
    this.#store.deleteSession(sessionId);
    this.#shadow.deleteSession(sessionId);
  }

  #guard(cwd: string): PathGuard {
    return new PathGuard(cwd, this.#protectedPaths);
  }

  captureBefore(input: {
    readonly cwd: string;
    readonly paths: readonly string[];
  }): PreEditSnapshot[] {
    const guard = this.#guard(input.cwd);
    const seen = new Set<string>();
    const snapshots: PreEditSnapshot[] = [];

    for (const raw of input.paths) {
      let canonical: string;
      try {
        canonical = guard.resolve(raw);
      } catch {
        continue;
      }
      const relPath = guard.relativePath(canonical);
      if (seen.has(relPath)) continue;
      seen.add(relPath);

      if (existsSync(canonical) && statSync(canonical).isFile()) {
        const stat = statSync(canonical);
        const data = readFileSync(canonical);
        const sha256 = this.#store.saveBlob(data);
        snapshots.push({ relPath, canonicalPath: canonical, exists: true, sha256, mode: stat.mode, data });
      } else {
        snapshots.push({ relPath, canonicalPath: canonical, exists: false, sha256: null, mode: null, data: null });
      }
    }
    return snapshots;
  }

  recordAfter(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly snapshots: readonly PreEditSnapshot[];
  }): void {
    if (input.snapshots.length === 0) return;
    const now = Date.now();
    const stage = this.#store.ensureStage({
      checkpointId: randomUUID(),
      sessionId: input.sessionId,
      runId: input.runId,
      now,
    });

    for (const snap of input.snapshots) {
      let afterExists = false;
      let afterSha256: string | null = null;
      let afterData: Buffer | null = null;
      if (existsSync(snap.canonicalPath) && statSync(snap.canonicalPath).isFile()) {
        afterExists = true;
        afterData = readFileSync(snap.canonicalPath);
        afterSha256 = this.#store.saveBlob(afterData);
      }
      // Skip if file neither existed nor changed
      if (snap.exists === afterExists && snap.sha256 === afterSha256) continue;

      const existingEntry = this.#store.getFileEntry(stage.checkpointId, snap.relPath);
      const effectiveBeforeData = existingEntry !== null
        ? (existingEntry.beforeSha256 === null ? null : this.#store.readBlob(existingEntry.beforeSha256))
        : snap.data;

      this.#store.upsertFileEntry({
        entryId: randomUUID(),
        checkpointId: stage.checkpointId,
        sessionId: input.sessionId,
        runId: input.runId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        relPath: snap.relPath,
        beforeExists: snap.exists,
        beforeSha256: snap.sha256,
        beforeMode: snap.mode,
        afterExists,
        afterSha256,
        diffPreview: buildDiffPreview(snap.relPath, effectiveBeforeData, afterData),
        updatedAt: now,
      });
    }
  }

  recordNonRecoverable(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly summary: string;
  }): void {
    const now = Date.now();
    const stage = this.#store.ensureStage({
      checkpointId: randomUUID(),
      sessionId: input.sessionId,
      runId: input.runId,
      now,
    });
    this.#store.recordNonRecoverableOp({
      opId: randomUUID(),
      checkpointId: stage.checkpointId,
      sessionId: input.sessionId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      summary: input.summary,
      at: now,
    });
  }

  #inspectDisk(guard: PathGuard, relPath: string): { readonly exists: boolean; readonly sha256: string | null } {
    try {
      const canonical = guard.resolve(relPath);
      if (!existsSync(canonical) || !statSync(canonical).isFile()) {
        return { exists: false, sha256: null };
      }
      return { exists: true, sha256: hashBuffer(readFileSync(canonical)) };
    } catch {
      return { exists: false, sha256: null };
    }
  }

  listCheckpoints(sessionId: string, cwd: string): StageCheckpointView[] {
    const guard = this.#guard(cwd);
    const stages = this.#store.listStages(sessionId);
    return stages.map(stage => {
      const entries = this.#store.listFileEntries(stage.checkpointId);
      const files: FileCheckpointView[] = entries.map(entry => {
        const disk = this.#inspectDisk(guard, entry.relPath);
        const latest = this.#store.latestTrackedHash(sessionId, entry.relPath);
        const externallyModified = latest.found ? disk.sha256 !== latest.sha256 : disk.sha256 !== entry.afterSha256;
        return {
          ...entry,
          externallyModified,
          currentSha256: disk.sha256,
          currentExists: disk.exists,
        };
      });
      return {
        ...stage,
        files,
        nonRecoverableOps: this.#store.listNonRecoverableOps(stage.checkpointId),
        scopeNotice: SCOPE_NOTICE,
      };
    });
  }

  restore(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly checkpointId: string;
    readonly scope: 'file' | 'stage';
    readonly path?: string;
    readonly force?: boolean;
  }): RestoreResult {
    const guard = this.#guard(input.cwd);
    const stage = this.#store.getStage(input.sessionId, input.checkpointId);
    if (stage === null) {
      throw new CheckpointError('CHECKPOINT_NOT_FOUND', 'Checkpoint does not exist in this session.', 404);
    }
    const allStages = this.#store.listStages(input.sessionId);
    const stageIdx = allStages.findIndex(s => s.checkpointId === stage.checkpointId);

    const targets: FileCheckpointEntry[] = input.scope === 'file'
      ? (() => {
          if (!input.path) throw new CheckpointError('INVALID_INPUT', 'Single-file restore requires path.', 400);
          const allFiles = this.#store.listFileEntries(stage.checkpointId);
          const matched = allFiles.find(f => f.relPath === input.path);
          if (matched === undefined) {
            throw new CheckpointError('CHECKPOINT_FILE_NOT_FOUND', `File "${input.path}" was not modified in this checkpoint.`, 404);
          }
          return [matched];
        })()
      : (() => {
          // Stage restore rolls back this stage AND any later stages in the session
          // by taking the earliest recorded `before*` state for each modified path from `stage` onward.
          const affectedStages = stageIdx >= 0 ? allStages.slice(stageIdx) : [stage];
          const earliestByPath = new Map<string, FileCheckpointEntry>();
          for (const s of affectedStages) {
            for (const entry of this.#store.listFileEntries(s.checkpointId)) {
              if (!earliestByPath.has(entry.relPath)) {
                earliestByPath.set(entry.relPath, entry);
              }
            }
          }
          return [...earliestByPath.values()];
        })();

    if (targets.length === 0) {
      throw new CheckpointError('CHECKPOINT_EMPTY', 'This checkpoint has no restorable file changes.', 409);
    }

    // Pre-flight external concurrent edit detection across ALL target files before touching disk!
    const conflicts: RestoreConflict[] = [];
    for (const entry of targets) {
      const disk = this.#inspectDisk(guard, entry.relPath);
      const latest = this.#store.latestTrackedHash(input.sessionId, entry.relPath);
      const expected = latest.found ? latest.sha256 : entry.afterSha256;
      if (!input.force && disk.sha256 !== expected) {
        conflicts.push({
          relPath: entry.relPath,
          expectedSha256: expected,
          actualSha256: disk.sha256,
          reason: 'File was modified externally since the last checkpoint; refusing to silently overwrite user edits.',
        });
      }
    }

    if (conflicts.length > 0) {
      throw new CheckpointError(
        'CHECKPOINT_CONFLICT',
        `External modifications detected on ${String(conflicts.length)} file(s); restore aborted to protect user work.`,
        409,
        conflicts,
      );
    }

    const restored: string[] = [];
    const skipped: string[] = [];
    const now = Date.now();

    for (const entry of targets) {
      const canonical = guard.resolve(entry.relPath);
      if (!entry.beforeExists) {
        if (existsSync(canonical)) {
          unlinkSync(canonical);
          removeEmptyParents(canonical, input.cwd);
        }
        this.#store.recordTrackedHash(input.sessionId, entry.relPath, null, now);
        restored.push(entry.relPath);
        continue;
      }
      if (entry.beforeSha256 === null) {
        skipped.push(entry.relPath);
        continue;
      }
      const blob = this.#store.readBlob(entry.beforeSha256);
      if (blob === null) {
        throw new CheckpointError('CHECKPOINT_BLOB_MISSING', `Snapshot blob missing for ${entry.relPath}.`, 500);
      }
      writeAtomic(canonical, blob, entry.beforeMode);
      this.#store.recordTrackedHash(input.sessionId, entry.relPath, entry.beforeSha256, now);
      restored.push(entry.relPath);
    }

    // Collect non-recoverable ops from this stage and any later stages in the session
    const nonRecoverableWarning: NonRecoverableOpEntry[] = [];
    for (const s of stageIdx >= 0 ? allStages.slice(stageIdx) : [stage]) {
      nonRecoverableWarning.push(...this.#store.listNonRecoverableOps(s.checkpointId));
    }

    return {
      checkpointId: stage.checkpointId,
      scope: input.scope,
      restored,
      skipped,
      nonRecoverableWarning,
    };
  }

  close(): void {
    this.#store.close();
  }
}
