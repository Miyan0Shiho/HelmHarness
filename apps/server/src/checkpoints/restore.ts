import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, linkSync, lstatSync,
  mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { windowsPrivateLeaf, windowsStagedFile } from '../private-path.ts';
import type { CheckpointStore } from './store.ts';
import { CheckpointError, type FileCheckpointEntry } from './types.ts';

export interface RestoreTarget {
  readonly entry: FileCheckpointEntry;
  /** The disk state actually authorized during preflight, including when force was set. */
  readonly current: string | null;
  readonly resolve: () => string;
}

interface Prepared extends RestoreTarget {
  readonly path: string;
  readonly dir: string;
  readonly backup: string;
  readonly replacement: string;
  readonly windowsSource?: BigIntStats;
  preserve: boolean;
}

function restoreDirectory(parent: string): string {
  if (process.platform !== 'win32') return mkdtempSync(join(parent, '.helm-restore-'));
  // Fallback copies of the live file must not inherit a shared directory's access.
  const dir = join(parent, '.helm-restore-' + randomUUID());
  windowsPrivateLeaf(dir, 'directory');
  return dir;
}

function sameFile(stat: BigIntStats | undefined, expected: BigIntStats): boolean {
  return !!stat && stat.isFile() && stat.dev === expected.dev && stat.ino === expected.ino;
}

function writeWindowsReplacement(file: Prepared, bytes: Buffer): void {
  // Windows chmod controls the read-only bit only. Copy an existing destination's
  // DACL before writing, or create a private file if the original is absent.
  // The DACL helper requires siblings. Move the empty leaf inside the private
  // staging directory before writing any snapshot bytes.
  const sibling = file.dir + '.tmp';
  const owned = windowsStagedFile(sibling, file.windowsSource ? file.path : undefined);
  try {
    renameSync(sibling, file.replacement);
  } catch (error) {
    if (sameFile(lstatSync(sibling, { bigint: true, throwIfNoEntry: false }), owned)) unlinkSync(sibling);
    throw error;
  }
  const fd = openSync(file.replacement, constants.O_WRONLY);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!sameFile(stat, owned) || stat.nlink !== 1n || stat.size !== 0n) {
      throw new CheckpointError('CHECKPOINT_CONFLICT', 'Restore staging file changed.', 409);
    }
    writeFileSync(fd, bytes);
  } finally { closeSync(fd); }
}

function checkDisk(file: Pick<Prepared, 'resolve' | 'path' | 'entry'>, expected: string | null): void {
  if (file.resolve() !== file.path
    || (existsSync(file.path) ? createHash('sha256').update(readFileSync(file.path)).digest('hex') : null) !== expected) {
    throw new CheckpointError('CHECKPOINT_CONFLICT', 'File changed during restore: ' + file.entry.relPath, 409);
  }
}

function prepareBytes(store: CheckpointStore, file: Prepared): void {
  const { beforeExists, beforeSha256, beforeMode, relPath } = file.entry;
  if (beforeExists !== (beforeSha256 !== null)) {
    throw new CheckpointError('CHECKPOINT_BLOB_INVALID', 'Inconsistent snapshot reference for ' + relPath, 500);
  }
  if (beforeSha256 === null) {
    // Undoing this removal would need an exclusive create. Probe on the
    // destination filesystem before moving any user files out of the way.
    writeFileSync(file.replacement, '', { flag: 'wx', mode: 0o600 });
    linkSync(file.replacement, file.backup);
    unlinkSync(file.backup);
    unlinkSync(file.replacement);
    return;
  }
  const bytes = store.readBlob(beforeSha256);
  if (bytes === null) {
    throw new CheckpointError('CHECKPOINT_BLOB_MISSING', 'Snapshot blob missing for ' + relPath, 500);
  }
  if (process.platform === 'win32') writeWindowsReplacement(file, bytes);
  else writeFileSync(file.replacement, bytes, { flag: 'wx', mode: 0o600 });
  if (beforeMode !== null) chmodSync(file.replacement, beforeMode & 0o777);
}

/** A rename can overwrite a creation after checkDisk. Link the complete
 * staged file exclusively and let the normal cleanup remove its private name. */
function publishMissing(file: Prepared, source: string): void {
  try { linkSync(source, file.path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' && !existsSync(file.path)) throw error;
    throw new CheckpointError('CHECKPOINT_CONFLICT', 'File created during restore: ' + file.entry.relPath, 409);
  }
}

function apply(file: Prepared): void {
  checkDisk(file, file.current);
  if (file.windowsSource) {
    const current = lstatSync(file.path, { bigint: true });
    if (!sameFile(current, file.windowsSource) || current.ctimeNs !== file.windowsSource.ctimeNs) {
      throw new CheckpointError('CHECKPOINT_CONFLICT', 'File metadata changed during restore: ' + file.entry.relPath, 409);
    }
  }
  if (!file.entry.beforeExists) {
    if (file.current !== null) renameSync(file.path, file.backup);
    return;
  }
  if (file.current === null) return publishMissing(file, file.replacement);
  // Retain the original inode where possible, without first removing the live name.
  try { linkSync(file.path, file.backup); }
  catch { copyFileSync(file.path, file.backup, constants.COPYFILE_EXCL); }
  renameSync(file.replacement, file.path);
}

function undo(file: Prepared): void {
  checkDisk(file, file.entry.beforeSha256);
  if (file.current !== null && !file.entry.beforeExists) publishMissing(file, file.backup);
  else if (file.current !== null) renameSync(file.backup, file.path);
  else if (file.entry.beforeExists) unlinkSync(file.path);
}

/**
 * Stage verified replacements on each destination filesystem, then publish
 * with a single tracking transaction. Filesystem renames and SQLite cannot
 * share a crash-atomic commit. Compensate synchronous failures in reverse
 * order, keeping undo bytes if another writer has since changed a target.
 */
export function restoreFiles(store: CheckpointStore, targets: readonly RestoreTarget[]): void {
  const prepared: Prepared[] = [];
  const applied: Prepared[] = [];
  const absent: Array<Pick<Prepared, 'resolve' | 'path' | 'entry'>> = [];
  const parents = new Map<string, bigint>();
  try {
    for (const target of targets) {
      const path = target.resolve();
      // A second restore of an already removed addition must not recreate its parents.
      if (target.current === null && !target.entry.beforeExists && target.entry.beforeSha256 === null) {
        absent.push({ ...target, path });
        continue;
      }
      const parent = dirname(path);
      const created = mkdirSync(parent, { recursive: true, mode: 0o700 });
      if (created) {
        for (let dir = parent; ; dir = dirname(dir)) {
          parents.set(dir, lstatSync(dir, { bigint: true }).ino);
          if (dir === created || dir === dirname(dir)) break;
        }
      }
      const source = process.platform === 'win32' && target.current !== null && target.entry.beforeExists
        ? { windowsSource: lstatSync(path, { bigint: true }) } : {};
      const dir = restoreDirectory(parent);
      const file = { ...target, path, dir, ...source, backup: join(dir, 'original'), replacement: join(dir, 'new'), preserve: false };
      prepared.push(file);
      prepareBytes(store, file);
    }
    store.trackRestore(() => {
      const now = Date.now();
      // Even no-op removals will publish a tracking row. Do not record
      // success if a user recreated one of those paths during preparation.
      for (const file of absent) checkDisk(file, null);
      for (const file of prepared) {
        apply(file);
        applied.push(file);
      }
      for (const { entry } of targets) {
        const { sessionId, relPath, beforeSha256 } = entry;
        store.recordTrackedHash(sessionId, relPath, beforeSha256, now);
      }
    });
  } catch (error) {
    const incomplete: string[] = [];
    for (const file of applied.reverse()) {
      try { undo(file); }
      catch {
        file.preserve = true;
        incomplete.push(file.entry.relPath + ' (' + basename(file.dir) + ')');
      }
    }
    if (incomplete.length) {
      throw new CheckpointError('CHECKPOINT_ROLLBACK_FAILED',
        'Restore rollback incomplete. Inspect before retrying: ' + incomplete.join(', '), 500);
    }
    throw error;
  } finally {
    for (const file of prepared) {
      if (file.preserve) continue;
      try {
        if (file.resolve() !== file.path || !lstatSync(file.dir).isDirectory()) continue;
        for (const path of [file.backup, file.replacement]) if (existsSync(path)) unlinkSync(path);
        rmdirSync(file.dir);
      } catch { /* Do not turn committed data into an apparent failed request. */ }
    }
    for (const [dir, ino] of parents) {
      try {
        if (ino !== 0n && lstatSync(dir, { bigint: true }).ino === ino) rmdirSync(dir);
      } catch { /* Successful restores and concurrent additions keep the directory nonempty. */ }
    }
  }
}
