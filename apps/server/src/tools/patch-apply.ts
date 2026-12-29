import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { ToolInputError } from '@helmharness/runtime';
import { hostGit, stopWindowsProcessTree } from '../execution/host-process.ts';
import type { PathGuard } from './path-guard.ts';
import { readFileSnapshot, type FileSnapshot } from './file-snapshot.ts';

export type PatchOperation = 'update' | 'add' | 'delete';

export interface PatchPlan {
  /** Workspace-relative path exactly as written in the patch header. */
  readonly rel: string;
  readonly operation: PatchOperation;
  /** Canonical absolute path after PathGuard resolution. */
  readonly canonical: string;
  /** Digest of the pre-approval content, or null for a file the patch creates. */
  readonly digest: string | null;
  readonly mode: number | null;
  readonly size: number;
  readonly emptyOnly?: true;
}

type PatchTarget = Pick<PatchPlan, 'rel' | 'operation' | 'emptyOnly'>;

interface HeaderSide {
  readonly rel: string | null;
}

function invalid(message: string): never {
  throw new ToolInputError('Patch rejected: ' + message, ['patch']);
}

function parseHeaderPath(header: string, expectedPrefix: 'a' | 'b'): HeaderSide {
  let value = header;
  const tab = value.indexOf('\t');
  if (tab >= 0) value = value.slice(0, tab);
  value = value.trimEnd();
  if (value === '/dev/null') return { rel: null };
  if (value.startsWith('"')) invalid('quoted paths are not supported.');
  const prefix = expectedPrefix + '/';
  if (!value.startsWith(prefix)) invalid('file headers must use the standard ' + prefix + ' prefix.');
  const rel = value.slice(prefix.length);
  if (rel.length === 0) invalid('empty file path.');
  if (rel.includes('\0')) invalid('NUL byte in a path.');
  if (isAbsolute(rel)) invalid('absolute paths are not supported.');
  const segments = rel.split(/[\\/]/u);
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    invalid('path segments must be plain names: ' + rel);
  }
  if (segments.some(segment => segment.toLowerCase() === '.git')) invalid('Git metadata is not a patch target.');
  return { rel };
}

function errnoCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : null;
}

function assertNotSymlink(absolute: string, rel: string): void {
  try {
    if (lstatSync(absolute).isSymbolicLink()) invalid('symbolic link targets are not supported: ' + rel);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return;
    throw error;
  }
}

function planOne(
  guard: PathGuard,
  rel: string,
  operation: PatchOperation,
  maxFileBytes: number,
): PatchPlan {
  const canonical = guard.resolve(rel);
  const absolute = join(guard.workspace, rel);
  assertNotSymlink(absolute, rel);
  let exists = false;
  try {
    const info = lstatSync(absolute);
    exists = true;
    if (!info.isFile()) invalid('target is not a regular file: ' + rel);
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') throw error;
  }
  if (operation === 'add' && exists) invalid('cannot add a file that already exists: ' + rel);
  if (operation === 'delete' && !exists) invalid('cannot delete a missing file: ' + rel);
  if (operation === 'update' && !exists) invalid('cannot update a missing file: ' + rel);
  if (!exists) {
    return { rel, operation, canonical, digest: null, mode: null, size: 0 };
  }
  let snapshot: FileSnapshot;
  try {
    snapshot = readFileSnapshot(canonical, maxFileBytes);
  } catch (error) {
    invalid('cannot read ' + rel + ': ' + (error instanceof Error ? error.message : String(error)));
  }
  if (snapshot.content.includes(0)) invalid('binary file: ' + rel);
  return { rel, operation, canonical, digest: snapshot.digest, mode: snapshot.mode, size: snapshot.size };
}

/** Parse the standard unified-diff file headers and snapshot every target. */
export function planPatch(
  patch: string,
  guard: PathGuard,
  maxFileBytes: number,
): PatchPlan[] {
  const keys = new Set<string>();
  return patchTargets(patch).map(({ rel, operation, emptyOnly }) => {
    const plan = planOne(guard, rel, operation, maxFileBytes);
    if (emptyOnly && plan.size !== 0) invalid('header-only deletion requires an empty file: ' + rel);
    const key = process.platform === 'win32' || process.platform === 'darwin' ? plan.canonical.toLowerCase() : plan.canonical;
    if (keys.has(key)) invalid('the patch repeats an existing file target: ' + rel);
    keys.add(key);
    return emptyOnly ? { ...plan, emptyOnly } : plan;
  });
}

/** Keep hunk accounting shared with checkpoint fallback for non-local tools. */
export function patchTargets(patch: string): PatchTarget[] {
  if (patch.length === 0) invalid('empty patch.');
  if (patch.includes('\0')) invalid('NUL byte in patch text.');
  const lines = patch.split(/\r?\n/u);
  const plans = new Map<string, PatchTarget>();
  let oldLeft = 0;
  let newLeft = 0;
  let inHunk = false;
  let gitHeader: string | null = null;
  let emptyOperation: 'add' | 'delete' | null = null;

  function add(target: PatchTarget): void {
    if (plans.has(target.rel)) invalid('the patch touches the same path twice: ' + target.rel);
    plans.set(target.rel, target);
  }

  // Git writes no ---/+++ pair for empty additions or deletions. An
  // unaccounted section could otherwise be applied only to the staged copy.
  function finishHeader(): void {
    if (gitHeader === null) return;
    // The two unquoted paths must be identical after their prefixes, so
    // their separator is unambiguous even when the name contains spaces.
    const paths = gitHeader.slice('diff --git '.length);
    const middle = (paths.length - 1) / 2;
    if (!emptyOperation || paths[middle] !== ' ' || paths.includes('\t') || paths !== paths.trimEnd()) {
      invalid('missing file headers or ambiguous empty-file path.');
    }
    const { rel } = parseHeaderPath(paths.slice(0, middle), 'a');
    if (rel === null || paths.slice(middle + 1) !== 'b/' + rel) invalid('unsupported empty-file rename.');
    add({ rel, operation: emptyOperation, emptyOnly: true });
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.startsWith('\\')) continue;
    if (inHunk) {
      if (line.startsWith('\\')) continue;
      if (line.startsWith('@@')) {
        invalid('nested hunk header without a completed hunk.');
      }
      const marker = line.length === 0 ? ' ' : line[0];
      if (marker === ' ' || marker === '-') oldLeft -= 1;
      if (marker === ' ' || marker === '+') newLeft -= 1;
      if (marker !== ' ' && marker !== '-' && marker !== '+') {
        invalid('unexpected line inside a hunk: ' + line.slice(0, 40));
      }
      if (oldLeft < 0 || newLeft < 0) invalid('hunk contains more lines than its header declares.');
      if (oldLeft === 0 && newLeft === 0) inHunk = false;
      continue;
    }

    if (line.startsWith('diff --git ')) {
      finishHeader();
      gitHeader = line;
      emptyOperation = null;
      continue;
    }
    if (line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) {
      invalid('binary patches are not supported.');
    }
    if (/^(?:rename|copy) (?:from|to) /u.test(line)) invalid('rename and copy patches are not supported.');
    if (/^(?:old mode|new mode|new file mode|deleted file mode) /u.test(line)) {
      const mode = /^(?:old mode|new mode|new file mode|deleted file mode) (\d{6})$/u.exec(line);
      if (mode !== null && (mode[1] === '120000' || mode[1] === '160000')) {
        invalid('symlink and submodule modes are not supported.');
      }
      if (/^(?:old|new) mode /u.test(line)) invalid('changing file permissions via patch is not supported.');
      if (gitHeader !== null) {
        if (emptyOperation !== null) invalid('the patch declares multiple operations on one file.');
        emptyOperation = line.startsWith('new file mode ') ? 'add' : 'delete';
      }
      continue;
    }
    if (line.startsWith('@@')) {
      if (gitHeader !== null) invalid('a nonempty Git section must have --- and +++ headers.');
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
      if (match === null) invalid('malformed hunk header: ' + line);
      oldLeft = match[2] === undefined ? 1 : Number(match[2]);
      newLeft = match[4] === undefined ? 1 : Number(match[4]);
      inHunk = oldLeft > 0 || newLeft > 0;
      continue;
    }
    if (line.startsWith('--- ')) {
      gitHeader = null;
      const next = lines[index + 1];
      if (next === undefined || !next.startsWith('+++ ')) invalid('a --- header must be followed by a +++ header.');
      const oldSide = parseHeaderPath(line.slice(4), 'a');
      const newSide = parseHeaderPath(next.slice(4), 'b');
      index += 1;
      let operation: PatchOperation;
      let rel: string;
      if (oldSide.rel === null && newSide.rel === null) invalid('a patch cannot create and delete the same path.');
      if (oldSide.rel === null) {
        operation = 'add';
        rel = newSide.rel as string;
      } else if (newSide.rel === null) {
        operation = 'delete';
        rel = oldSide.rel;
      } else {
        if (oldSide.rel !== newSide.rel) invalid('renaming through different ---/+++ paths is not supported.');
        operation = 'update';
        rel = oldSide.rel;
      }
      add({ rel, operation });
      continue;
    }
    if (line.startsWith('index ') || line === '') continue;
    if (line.startsWith('+++ ')) invalid('a +++ header was not preceded by a --- header.');
    invalid('unrecognised patch line: ' + line.slice(0, 80));
  }

  if (inHunk) invalid('the patch ends inside a hunk.');
  finishHeader();
  if (plans.size === 0) invalid('the patch does not contain any file changes.');
  return [...plans.values()];
}

export interface GitApplyResult {
  readonly ok: boolean;
  /** The caller cancelled the run; the process was killed and awaited. */
  readonly aborted: boolean;
  readonly output: string;
}

/**
 * Run the mature git-apply engine. `--check` performs validation only and is
 * safe before approval. The patch file lives in the OS temp directory, never
 * in the workspace; provider credentials are stripped by the caller.
 *
 * Cancellation kills the git process group with SIGKILL and waits for its
 * close event (a short fallback only guards an unresponsive child). A
 * cancelled actual apply may have reached the filesystem, so callers must not
 * report it as a rollback.
 */
export async function runGitApply(options: {
  readonly patch: string;
  readonly workspace: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly gitPath: string;
  readonly checkOnly: boolean;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly tempDir: string | null;
}): Promise<GitApplyResult> {
  if (options.signal.aborted) return { ok: false, aborted: true, output: 'Cancelled before git started.' };
  const root = options.tempDir === null ? tmpdir() : options.tempDir;
  if (options.tempDir !== null) mkdirSync(options.tempDir, { recursive: true, mode: 0o700 });
  const directory = mkdtempSync(join(root, 'helmharness-patch-'));
  const patchFile = join(directory, 'change.diff');
  try {
    writeFileSync(patchFile, options.patch, { mode: 0o600 });
    if (options.signal.aborted) return { ok: false, aborted: true, output: 'Cancelled before git started.' };
    const args = ['apply', '--whitespace=nowarn'];
    // Git for Windows commonly enables autocrlf globally. Do not rewrite
    // unrelated LF bytes during an approved patch. Explicit CRLF is retained.
    if (process.platform === 'win32' && options.gitPath === hostGit) {
      args.unshift('-c', 'core.autocrlf=false');
    }
    if (options.checkOnly) args.push('--check');
    args.push(patchFile);
    return await new Promise<GitApplyResult>(resolvePromise => {
      let settled = false;
      let aborted = false;
      let timedOut = false;
      let output = '';
      let timer: NodeJS.Timeout | null = null;
      let killFallback: NodeJS.Timeout | null = null;
      let settle: (result: GitApplyResult) => void = () => undefined;
      const clearAll = () => {
        if (timer !== null) clearTimeout(timer);
        if (killFallback !== null) clearTimeout(killFallback);
        options.signal.removeEventListener('abort', onAbort);
      };
      const finish = (result: GitApplyResult) => {
        if (settled) return;
        settled = true;
        clearAll();
        resolvePromise(result);
      };
      settle = finish;
      const terminate = (reason: 'abort' | 'timeout') => {
        if (settled || aborted || timedOut) return;
        if (reason === 'abort') aborted = true;
        else timedOut = true;
        try {
          if (process.platform === 'win32') stopWindowsProcessTree(child);
          else if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // The process group is already gone.
          }
        }
        killFallback = setTimeout(() => {
          finish({
            ok: false,
            aborted,
            output: aborted
              ? 'git apply was cancelled; process exit was not observed.'
              : 'git apply timed out after ' + options.timeoutMs + ' ms.',
          });
        }, 10_000);
        killFallback.unref();
      };
      const onAbort = () => terminate('abort');
      const environment: NodeJS.ProcessEnv = { ...options.environment, GIT_TERMINAL_PROMPT: '0' };
      delete environment.GIT_DIR;
      delete environment.GIT_WORK_TREE;
      delete environment.GIT_INDEX_FILE;
      delete environment.GIT_PREFIX;
      const child = spawn(options.gitPath, args, {
        cwd: options.workspace,
        env: environment,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const collect = (chunk: string) => {
        if (output.length < 65_536) output += chunk;
      };
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      child.on('error', error => {
        finish({ ok: false, aborted, output: 'Failed to start git: ' + error.message });
      });
      child.on('close', code => {
        if (aborted) {
          finish({ ok: false, aborted: true, output: (output + '\ngit apply was cancelled.').trim() });
          return;
        }
        if (timedOut) {
          finish({ ok: false, aborted: false, output: 'git apply timed out after ' + options.timeoutMs + ' ms.' });
          return;
        }
        finish({ ok: code === 0, aborted: false, output: output.trim() });
      });
      timer = setTimeout(() => terminate('timeout'), options.timeoutMs);
      timer.unref();
      options.signal.addEventListener('abort', onAbort, { once: true });
      if (options.signal.aborted) onAbort();
    });
  } finally {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // A leftover temp directory is harmless; never mask the patch result.
    }
  }
}

export function describePatchPlan(plans: readonly PatchPlan[]): string {
  const parts = plans.map(plan => {
    const verb = plan.operation === 'add' ? 'added' : plan.operation === 'delete' ? 'deleted' : 'updated';
    return verb + ' ' + plan.rel;
  });
  return parts.join(', ');
}
