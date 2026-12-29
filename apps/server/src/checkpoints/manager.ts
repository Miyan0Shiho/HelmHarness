import { observe, type DiagnosticPort } from '@helmharness/runtime';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, rmdirSync, statSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { PathGuard } from '../tools/path-guard.ts';
import { checkpointNames, publishedName, type SnapshotName } from './names.ts';
import type { FileTarget } from '../tools/workspace-mutation.ts';
import { readFileSnapshot } from '../tools/file-snapshot.ts';
import { ShadowGitStore, type ShadowTree } from './shadow-git.ts';
import { CheckpointStore } from './store.ts';
import { restoreFiles, type RestoreTarget } from './restore.ts';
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
  '恢复只覆盖检查点中已记录的文件改动。数据库、网络请求、远程服务等外部副作用无法撤销。';

export interface PreEditSnapshot extends SnapshotName {
  readonly exists: boolean;
  readonly sha256: string | null;
  readonly mode: number | null;
  readonly data: Buffer | null;
  readonly missingParents?: readonly string[];
}

interface PendingFile {
  readonly entry: FileCheckpointEntry;
  readonly parents: readonly string[];
  readonly bytes: number | null;
  readonly observed: Buffer | null;
}

function hashBuffer(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** A checkpoint records a file name, never a grant to follow a later alias. */
function checkpointPath(guard: PathGuard, relPath: string): string {
  const canonical = guard.resolve(relPath);
  if (guard.relativePath(canonical) !== relPath || (existsSync(canonical) && !lstatSync(canonical).isFile())) {
    throw new CheckpointError('CHECKPOINT_CONFLICT', 'Checkpoint path has changed identity or file type.', 409);
  }
  return canonical;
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

function missingParents(guard: PathGuard, file: string, present: (dir: string) => boolean): string[] {
  const result: string[] = [];
  for (let dir = dirname(file); guard.contains(dir) && guard.relativePath(dir) !== '.'; dir = dirname(dir)) {
    if (present(dir)) break;
    result.push(dir);
  }
  return result;
}

function directoryIdentity(path: string): string | null {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n) return null;
  // Some POSIX filesystems expose a changing ctime as birthtime.
  return [stat.dev, stat.ino, process.platform === 'win32' ? stat.birthtimeNs : 0n].join('/');
}

interface RestoreInput {
  readonly sessionId: string;
  readonly cwd: string;
  readonly checkpointId: string;
  readonly scope: 'file' | 'stage';
  readonly path?: string;
  readonly force?: boolean;
  readonly expectedFiles?: readonly Pick<FileCheckpointView, 'relPath' | 'currentSha256'>[];
}

export interface CheckpointManagementApi {
  listCheckpoints(sessionId: string, cwd: string): StageCheckpointView[];
  restore(input: RestoreInput): RestoreResult;
  deleteSession(sessionId: string): void;
}

function previewChanged(): never {
  throw new CheckpointError(
    'CHECKPOINT_FILES_CHANGED', '受影响的文件范围或内容已变化，请重新查看并确认恢复范围。', 409,
  );
}

export class CheckpointManager implements CheckpointManagementApi {
  readonly #store: CheckpointStore;
  readonly #diagnostics: DiagnosticPort | undefined;
  readonly #shadow: ShadowGitStore;
  readonly #protectedPaths: readonly string[];
  // Cleanup is optional. Never infer ownership from an empty directory or
  // from a historical file-only checkpoint after the service has restarted.
  readonly #createdParents = new Map<string, { sessionId: string; checkpointId: string; identity: string }>();

  constructor(options: { readonly dataDir: string; readonly protectedPaths?: readonly string[]; readonly diagnostics?: DiagnosticPort }) {
    this.#diagnostics = options.diagnostics;
    this.#store = new CheckpointStore(options.dataDir);
    this.#shadow = new ShadowGitStore(options.dataDir, options.protectedPaths);
    this.#protectedPaths = [resolve(options.dataDir), ...(options.protectedPaths ?? [])];
  }

  captureEvidence(
    context: { readonly sessionId: string; readonly runId: string; readonly toolCallId: string },
    tool: string, stage: 'before' | 'checkpoint_error' | 'uncaptured', snapshots: readonly PreEditSnapshot[],
    shadow: ShadowTree | null,
  ): void {
    observe(this.#diagnostics, { sessionId: context.sessionId, runId: context.runId }, 'tool.effect', e => ({
      stage, call: e.ref(context.toolCallId), tool: e.tool(tool), shadow: shadow ? e.ref(shadow.sha) : null,
      targets: snapshots.map(snap => ({
        path: e.text('path', snap.relPath.replaceAll('\\', '/')), exists: snap.exists,
        version: snap.sha256 ? e.ref(snap.sha256) : null, bytes: snap.data?.length ?? null,
      })),
    }));
  }

  #pendingFile(entry: FileCheckpointEntry, data: Buffer | null, parents: readonly string[] = []): PendingFile {
    return {
      entry, parents, bytes: data?.length ?? null,
      observed: this.#diagnostics && data && data.length <= 262144 && !looksBinary(data) ? data : null,
    };
  }

  reserveCapture(scope: Pick<NonRecoverableOpEntry, 'sessionId' | 'runId' | 'toolCallId' | 'toolName'>): NonRecoverableOpEntry {
    return this.#store.reserveCapture({
      ...scope, opId: randomUUID(), at: Date.now(),
      summary: '文件检查点未完成。工具可能正在执行、已中断或记录失败。文件变更尚未确认，请核对工作区，不要直接重试。',
    });
  }

  #commitFiles(
    changes: readonly PendingFile[], source: 'shadow' | 'direct', reservation?: NonRecoverableOpEntry, summary?: string,
  ): void {
    this.#store.upsertFileEntries(changes.map(change => change.entry), reservation, summary);
    // Never advertise a partial transaction to traces or directory cleanup.
    for (const { entry, parents, bytes, observed } of changes) {
      if (parents.length) this.#observeParents(entry, parents);
      observe(this.#diagnostics, { sessionId: entry.sessionId, runId: entry.runId }, 'tool.effect', e => ({
        stage: 'changed', source, call: e.ref(entry.toolCallId), tool: e.tool(entry.toolName),
        checkpoint: e.ref(entry.checkpointId), entry: e.ref(entry.entryId),
        path: e.text('path', entry.relPath.replaceAll('\\', '/')),
        beforeExists: entry.beforeExists, afterExists: entry.afterExists,
        beforeVersion: entry.beforeSha256 ? e.ref(entry.beforeSha256) : null,
        afterVersion: entry.afterSha256 ? e.ref(entry.afterSha256) : null, bytes,
        ...(observed ? { observed: e.text('artifact', observed.toString('utf8')) } : {}),
      }));
    }
    if (reservation && summary) this.#observeWarning(reservation);
  }

  captureShadowBefore(sessionId: string, cwd: string): ShadowTree | null {
    return this.#shadow.captureTree(sessionId, cwd);
  }

  recordShadowAfter(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly runId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly beforeTree: ShadowTree | null;
    readonly reservation?: NonRecoverableOpEntry;
    readonly external?: string | null;
  }): boolean {
    const finish = (complete: boolean, files: readonly PendingFile[] = []) => {
      const warning = complete ? '' : '工作区影子快照不完整。恢复前请单独核对未记录的改动。';
      this.#commitFiles(files, 'shadow', input.reservation, (input.external ?? '') + warning);
      return complete;
    };
    const before = input.beforeTree;
    if (!before) return finish(false);
    const unavailable = (issue: 'after_tree_unavailable' | 'diff_unavailable' | 'before_blob_unavailable' | 'after_blob_unavailable' | 'unsafe_path' | 'already_present', path?: string) => {
      observe(this.#diagnostics, { sessionId: input.sessionId, runId: input.runId }, 'tool.effect', e => ({
        stage: 'checkpoint_error', source: 'shadow', issue, call: e.ref(input.toolCallId),
        tool: e.tool(input.toolName), shadow: e.ref(before.sha),
        ...(path === undefined ? {} : { path: e.text('path', path) }),
      }));
      return false;
    };
    const afterTree = this.#shadow.captureTree(input.sessionId, input.cwd);
    if (afterTree === null) return finish(unavailable('after_tree_unavailable'));
    let complete = true;
    for (const path of afterTree.links) {
      if (!before.links.has(path)) complete = unavailable('unsafe_path', path);
    }
    for (const path of before.links) {
      if (!afterTree.links.has(path)) complete = unavailable('unsafe_path', path);
    }
    if (afterTree.sha === before.sha) return finish(complete);
    const changes = this.#shadow.diffTrees(input.sessionId, input.cwd, before.sha, afterTree.sha);
    if (changes === null) return finish(unavailable('diff_unavailable'));
    if (changes.length === 0) return finish(complete);

    const guard = this.#guard(input.cwd);
    const now = Date.now();
    const stage = input.reservation ?? this.#store.ensureStage({
      checkpointId: randomUUID(),
      sessionId: input.sessionId,
      runId: input.runId,
      now,
    });

    const pending: PendingFile[] = [];
    for (const change of changes) {
      // Removing a gitignore rule can make a pre-existing file look new.
      if (change.status === 'A' && before.mayHaveExisted(change.path)) {
        complete = unavailable('already_present', change.path);
        continue;
      }
      if (change.status === 'unsupported') {
        complete = unavailable('unsafe_path', change.path);
        continue;
      }
      let canonical: string;
      try {
        canonical = checkpointPath(guard, change.path);
      } catch {
        complete = unavailable('unsafe_path', change.path);
        continue;
      }
      const relPath = guard.relativePath(canonical);
      const beforeData = change.status === 'A'
        ? null
        : this.#shadow.readBlobAtTree(input.sessionId, input.cwd, before.sha, change.path);
      // Only Git's explicit addition status authorizes deletion on restore.
      // A missing or oversized blob must never turn a modification into an add.
      if (change.status !== 'A' && beforeData === null) {
        complete = unavailable('before_blob_unavailable', relPath);
        continue;
      }
      const beforeExists = beforeData !== null;
      const beforeSha256 = beforeData === null ? null : this.#store.saveBlob(beforeData);

      const afterExists = change.status !== 'D';
      const after = afterExists ? this.#shadow.readAfterFile(input.sessionId, input.cwd, afterTree, change, canonical) : null;
      if (afterExists && !after) {
        complete = unavailable('after_blob_unavailable', relPath);
        continue;
      }
      const afterData = after?.data ?? null;
      const afterSha256 = afterData === null ? null : this.#store.saveBlob(afterData);
      if (beforeExists === afterExists && beforeSha256 === afterSha256) continue;

      const existingEntry = this.#store.getFileEntry(stage.checkpointId, relPath);
      const effectiveBeforeData = existingEntry !== null && existingEntry.afterSha256 === beforeSha256
        ? (existingEntry.beforeSha256 === null ? null : this.#store.readBlob(existingEntry.beforeSha256))
        : beforeData;

      const entry: FileCheckpointEntry = {
        entryId: existingEntry?.entryId ?? randomUUID(),
        checkpointId: stage.checkpointId,
        sessionId: input.sessionId,
        runId: input.runId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        relPath,
        beforeExists,
        beforeSha256,
        beforeMode: beforeExists ? after?.mode ?? null : null,
        afterExists,
        afterSha256,
        diffPreview: buildDiffPreview(relPath, effectiveBeforeData, afterData),
        updatedAt: now,
      };
      pending.push(this.#pendingFile(entry, afterData, !beforeExists && afterExists
        ? missingParents(guard, canonical, dir => before.mayHaveExisted(guard.relativePath(dir))) : []));
    }
    return finish(complete, pending);
  }

  deleteSession(sessionId: string): void {
    this.#store.deleteSession(sessionId);
    this.#shadow.deleteSession(sessionId);
    for (const [path, proof] of this.#createdParents) {
      if (proof.sessionId === sessionId) this.#createdParents.delete(path);
    }
  }

  #observeParents(entry: FileCheckpointEntry, parents: readonly string[]) {
    for (const path of parents) {
      try {
        const identity = directoryIdentity(path);
        if (identity === null) break;
        this.#createdParents.set(path, { sessionId: entry.sessionId, checkpointId: entry.checkpointId, identity });
      } catch { break; }
    }
  }

  #removeEmptyParents(file: string, guard: PathGuard, checkpoints: ReadonlySet<string>) {
    for (let dir = dirname(file); guard.contains(dir) && guard.relativePath(dir) !== '.'; dir = dirname(dir)) {
      const proof = this.#createdParents.get(dir);
      if (!proof || !checkpoints.has(proof.checkpointId)) break;
      try {
        if (guard.resolve(dir) !== dir || directoryIdentity(dir) !== proof.identity) {
          this.#createdParents.delete(dir);
          break;
        }
        rmdirSync(dir); // Non-recursive. Concurrent additions keep the directory intact.
        this.#createdParents.delete(dir);
      } catch { break; }
    }
  }

  #guard(cwd: string): PathGuard {
    return new PathGuard(cwd, this.#protectedPaths);
  }

  captureBefore(input: {
    readonly cwd: string;
    readonly sessionId?: string;
    readonly paths: readonly string[];
    readonly targets?: readonly FileTarget[];
  }): PreEditSnapshot[] {
    const guard = this.#guard(input.cwd);
    const seen = new Set<string>();
    const snapshots: PreEditSnapshot[] = [];
    const identify = checkpointNames(guard, process.platform === 'win32' && input.sessionId
      ? this.#store.sessionPaths(input.sessionId) : []);

    for (const [index, raw] of input.paths.entries()) {
      const target = input.targets?.[index];
      let name: SnapshotName;
      try {
        name = identify(guard.resolve(raw));
      } catch {
        if (target) throw new CheckpointError('CHECKPOINT_CONFLICT', 'File path changed after preparation.', 409);
        continue;
      }
      const { canonicalPath: canonical, relPath } = name;
      if (target) {
        // Snapshot only the version authorized for replacement. A save after
        // approval may belong to the user, even if it uses the same path.
        if (canonical !== target.canonical || seen.has(relPath)) {
          throw new CheckpointError('CHECKPOINT_CONFLICT', 'File path changed or repeated after preparation.', 409);
        }
      }
      if (seen.has(relPath)) continue;
      seen.add(relPath);

      let file;
      try {
        const info = lstatSync(canonical, { throwIfNoEntry: false });
        if (info && target && (target.digest === null || !info.isFile())) throw new Error('Unexpected target.');
        file = info?.isFile() ? readFileSnapshot(canonical, target?.size ?? Number.MAX_SAFE_INTEGER) : null;
      } catch (error) {
        if (!target) throw error;
        throw new CheckpointError('CHECKPOINT_CONFLICT', 'File changed or became unreadable after preparation.', 409);
      }
      if (target && ((file?.digest ?? null) !== target.digest || (file?.mode ?? null) !== target.mode)) {
        throw new CheckpointError('CHECKPOINT_CONFLICT', 'File changed after preparation. Re-read it before retrying.', 409);
      }
      if (file) {
        const sha256 = this.#store.saveBlob(file.content);
        snapshots.push({ ...name, exists: true, sha256, mode: file.mode, data: file.content });
      } else {
        snapshots.push({
          ...name, exists: false, sha256: null, mode: null, data: null,
          missingParents: missingParents(guard, resolve(guard.workspace, relPath), existsSync),
        });
      }
    }
    return snapshots;
  }

  /** Return the exact name used here only for a single confirmed publication.
   * Looking it up again after commit could resolve a different directory entry. */
  recordAfter(input: {
    readonly sessionId: string;
    readonly cwd?: string;
    readonly runId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly snapshots: readonly PreEditSnapshot[];
    readonly published?: ReadonlyMap<string, Buffer | null>;
    readonly reservation?: NonRecoverableOpEntry;
  }): string | undefined {
    if (input.snapshots.length === 0 || input.published?.size === 0) {
      this.#commitFiles([], 'direct', input.reservation);
      return;
    }
    const now = Date.now();
    const stage = input.reservation ?? this.#store.ensureStage({
      checkpointId: randomUUID(),
      sessionId: input.sessionId,
      runId: input.runId,
      now,
    });

    const guard = input.cwd && !input.published ? this.#guard(input.cwd) : null;
    const pending: PendingFile[] = [];
    let publishedPath: string | undefined;
    for (const original of input.snapshots) {
      if (input.published && !input.published.has(original.canonicalPath)) continue;
      const snap = publishedName(original);
      if (guard && guard.resolve(original.requestedName ?? original.relPath) !== original.canonicalPath) {
        throw new CheckpointError('CHECKPOINT_CONFLICT', 'Path changed while the tool was running.', 409);
      }
      let afterData: Buffer | null = null;
      // The disk can already contain an unrelated save by the time execute()
      // resolves. Track precisely the bytes published by local file tools.
      if (input.published) afterData = input.published.get(snap.canonicalPath) ?? null;
      else if (existsSync(snap.canonicalPath) && statSync(snap.canonicalPath).isFile()) {
        afterData = readFileSync(snap.canonicalPath);
      }
      const afterExists = afterData !== null;
      if (input.snapshots.length === 1 && input.published?.size === 1 && afterExists) publishedPath = snap.relPath;
      const afterSha256 = afterData === null ? null : this.#store.saveBlob(afterData);
      // Skip if file neither existed nor changed
      if (snap.exists === afterExists && snap.sha256 === afterSha256) {
        observe(this.#diagnostics, { sessionId: input.sessionId, runId: input.runId }, 'tool.effect', e => ({
          stage: 'unchanged', call: e.ref(input.toolCallId), tool: e.tool(input.toolName),
          path: e.text('path', snap.relPath.replaceAll('\\', '/')), exists: afterExists,
          version: afterSha256 ? e.ref(afterSha256) : null,
        }));
        continue;
      }

      const existingEntry = this.#store.getFileEntry(stage.checkpointId, snap.relPath);
      const effectiveBeforeData = existingEntry !== null && existingEntry.afterSha256 === snap.sha256
        ? (existingEntry.beforeSha256 === null ? null : this.#store.readBlob(existingEntry.beforeSha256))
        : snap.data;

      const entry: FileCheckpointEntry = {
        entryId: existingEntry?.entryId ?? randomUUID(),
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
      };
      pending.push(this.#pendingFile(entry, afterData, afterExists ? snap.missingParents : []));
    }
    this.#commitFiles(pending, 'direct', input.reservation);
    return publishedPath;
  }

  recordNonRecoverable(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly summary: string;
    readonly captureFailed?: boolean;
  }): void {
    const now = Date.now();
    const stage = this.#store.ensureStage({
      checkpointId: randomUUID(),
      sessionId: input.sessionId,
      runId: input.runId,
      now,
    });
    const opId = randomUUID();
    const warning = {
      opId,
      checkpointId: stage.checkpointId,
      sessionId: input.sessionId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      summary: input.summary,
      at: now,
    };
    this.#store.recordNonRecoverableOp(warning, input.captureFailed);
    this.#observeWarning(warning);
  }

  #observeWarning(input: NonRecoverableOpEntry): void {
    observe(this.#diagnostics, { sessionId: input.sessionId, runId: input.runId }, 'tool.effect', e => ({
      stage: 'not_recoverable', operation: e.ref(input.opId), checkpoint: e.ref(input.checkpointId),
      call: e.ref(input.toolCallId), tool: e.tool(input.toolName), externalEffect: 'unknown',
    }));
  }

  #restoreTarget(guard: PathGuard, entry: FileCheckpointEntry): string {
    const canonical = checkpointPath(guard, entry.relPath);
    const parent = dirname(canonical);
    const proof = this.#createdParents.get(parent);
    if (proof?.checkpointId === entry.checkpointId && existsSync(parent)
      && directoryIdentity(parent) !== proof.identity) {
      throw new CheckpointError('CHECKPOINT_CONFLICT', 'Checkpoint parent was replaced.', 409);
    }
    return canonical;
  }

  #inspectDisk(
    guard: PathGuard,
    entry: FileCheckpointEntry,
    hashes?: Map<string, string | null>,
  ): { readonly exists: boolean; readonly sha256: string | null; readonly unsafe?: true } {
    try {
      // The parent proof can differ between checkpoints. Always validate
      // identity for this entry before consulting the per-listing byte cache.
      const canonical = this.#restoreTarget(guard, entry);
      let sha256 = hashes?.get(canonical);
      if (sha256 === undefined) {
        sha256 = existsSync(canonical) ? hashBuffer(readFileSync(canonical)) : null;
        hashes?.set(canonical, sha256);
      }
      return { exists: sha256 !== null, sha256 };
    } catch {
      return { exists: false, sha256: null, unsafe: true };
    }
  }

  /** Do not read any checkpoint blobs or other workspace files for a single source check. */
  hasFileChanges(file: string, inWorkspace: (id: string, root: string) => boolean): boolean {
    return this.#store.hasFileChanges(file, inWorkspace);
  }

  listCheckpoints(sessionId: string, cwd: string): StageCheckpointView[] {
    const guard = this.#guard(cwd);
    const stages = this.#store.listStages(sessionId);
    const protectedEntries = this.#store.entriesBeforeExternalSave(sessionId);
    const hashes = new Map<string, string | null>();
    const tracking = new Map<string, ReturnType<CheckpointStore['latestTrackedHash']>>();
    return stages.map(stage => {
      const entries = this.#store.listFileEntries(stage.checkpointId);
      const files: FileCheckpointView[] = entries.map(entry => {
        const disk = this.#inspectDisk(guard, entry, hashes);
        let latest = tracking.get(entry.relPath);
        if (!latest) {
          latest = this.#store.latestTrackedHash(sessionId, entry.relPath);
          tracking.set(entry.relPath, latest);
        }
        const externallyModified = disk.unsafe || protectedEntries.has(entry.entryId)
          || disk.sha256 !== (latest.found ? latest.sha256 : entry.afterSha256);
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

  restore(input: RestoreInput): RestoreResult {
    const guard = this.#guard(input.cwd);
    const stage = this.#store.getStage(input.sessionId, input.checkpointId);
    if (stage === null) {
      throw new CheckpointError('CHECKPOINT_NOT_FOUND', 'Checkpoint does not exist in this session.', 404);
    }
    if (input.scope === 'stage' && this.#store.hasCaptureFailureSince(input.sessionId, input.checkpointId)) {
      throw new CheckpointError('CHECKPOINT_INCOMPLETE',
        '本次恢复范围包含检查点未完成或记录失败的文件操作。请先核对工作区，只恢复已记录的单个文件。', 409);
    }
    const allStages = this.#store.listStages(input.sessionId);
    const stageIdx = allStages.findIndex(s => s.checkpointId === stage.checkpointId);

    const targets: FileCheckpointEntry[] = input.scope === 'file'
      ? (() => {
          if (!input.path) throw new CheckpointError('INVALID_INPUT', 'Single-file restore requires path.', 400);
          const allFiles = this.#store.listFileEntries(stage.checkpointId);
          const requestedPath = input.path.replaceAll(sep, '/');
          const matched = allFiles.find(f => f.relPath === requestedPath);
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

    // Force overrides a previously reviewed external edit, never a change
    // since that review. Callers without a preview keep the legacy contract.
    const reviewed = input.expectedFiles === undefined ? null :
      new Map(input.expectedFiles.map(file => [file.relPath, file.currentSha256]));
    if (reviewed && (reviewed.size !== input.expectedFiles?.length || reviewed.size !== targets.length)) {
      previewChanged();
    }

    const conflicts: RestoreConflict[] = [];
    const protectedEntries = this.#store.entriesBeforeExternalSave(input.sessionId);
    const batch: RestoreTarget[] = [];
    for (const entry of targets) {
      const disk = this.#inspectDisk(guard, entry);
      if (reviewed && (disk.unsafe || reviewed.get(entry.relPath) !== disk.sha256)) previewChanged();
      const latest = this.#store.latestTrackedHash(input.sessionId, entry.relPath);
      const expected = latest.found ? latest.sha256 : entry.afterSha256;
      batch.push({ entry, current: disk.sha256, resolve: () => this.#restoreTarget(guard, entry) });
      const crossesSave = protectedEntries.has(entry.entryId);
      if (disk.unsafe || (!input.force && disk.sha256 !== expected) || (crossesSave && (!input.force || !reviewed))) {
        conflicts.push({
          relPath: entry.relPath,
          expectedSha256: expected,
          actualSha256: disk.sha256,
          reason: disk.unsafe
            ? 'Path changed identity, type or accessibility. Force cannot redirect a restore.'
            : crossesSave
              ? 'Restore crosses a saved user edit. Review the latest preview before forcing this restore.'
              : 'File was modified externally since the last checkpoint; refusing to silently overwrite user edits.',
        });
      }
    }

    if (conflicts.length > 0) {
      observe(this.#diagnostics, { sessionId: input.sessionId }, 'tool.effect', e => ({
        stage: 'restore_conflict', checkpoint: e.ref(stage.checkpointId), scope: input.scope,
        conflicts: conflicts.map(c => ({
          path: e.text('path', c.relPath.replaceAll('\\', '/')),
          expected: c.expectedSha256 ? e.ref(c.expectedSha256) : null,
          actual: c.actualSha256 ? e.ref(c.actualSha256) : null,
        })),
      }));
      throw new CheckpointError(
        'CHECKPOINT_CONFLICT',
        `External modifications detected on ${String(conflicts.length)} file(s); restore aborted to protect user work.`,
        409,
        conflicts,
      );
    }

    const recordRestore = (entry: FileCheckpointEntry) => {
      observe(this.#diagnostics, { sessionId: input.sessionId }, 'tool.effect', e => ({
        stage: 'restore_applied', scope: input.scope, force: input.force ?? false,
        checkpoint: e.ref(stage.checkpointId), entry: e.ref(entry.entryId),
        path: e.text('path', entry.relPath.replaceAll('\\', '/')), exists: entry.beforeExists,
        version: entry.beforeSha256 ? e.ref(entry.beforeSha256) : null, externalEffect: 'unknown',
      }));
    };
    // Collect non-recoverable ops from this stage and any later stages in the session
    const nonRecoverableWarning: NonRecoverableOpEntry[] = [];
    for (const s of stageIdx >= 0 ? allStages.slice(stageIdx) : [stage]) {
      nonRecoverableWarning.push(...this.#store.listNonRecoverableOps(s.checkpointId));
    }

    const checkpoints = new Set(targets.map(entry => entry.checkpointId));
    restoreFiles(this.#store, batch);
    for (const { entry, current } of batch) {
      if (!entry.beforeExists && current !== null) {
        this.#removeEmptyParents(resolve(guard.workspace, entry.relPath), guard, checkpoints);
      }
      recordRestore(entry);
    }
    return {
      checkpointId: stage.checkpointId,
      scope: input.scope,
      restored: targets.map(entry => entry.relPath),
      skipped: [],
      nonRecoverableWarning,
    };
  }

  close(): void {
    this.#createdParents.clear();
    this.#store.close();
  }
}
