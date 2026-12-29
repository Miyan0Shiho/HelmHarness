import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, renameSync,
  unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { windowsStagedFile } from './private-path.ts';

export class FileChangedDuringWriteError extends Error {}

function sameFile(expected: BigIntStats, actual: BigIntStats | undefined): boolean {
  return actual !== undefined && actual.isFile() && actual.nlink === 1n
    && actual.dev === expected.dev && actual.ino === expected.ino;
}

/** Publish one complete file under a same-directory rename. Configuration
 * and new workspace files are private. Only workspace replacements preserve
 * the existing mode/DACL. A failed exclusive create never unlinks a stranger. */
export function writeAtomicFile(
  target: string,
  contents: string | Buffer | ((fd: number) => void),
  options: { preserveMode?: number; validateCurrent?: () => void; createOnly?: boolean } = {},
): void {
  const path = resolve(target);
  const directory = dirname(path);
  const parent = lstatSync(directory, { bigint: true });
  const temporary = join(directory, '.helmharness-' + randomUUID() + '.tmp');
  const changed = new Error('Temporary file changed while writing.');
  const expected = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (options.createOnly && expected) throw new FileChangedDuringWriteError('File changed after preparation.');
  if (!parent.isDirectory() || (expected && !expected.isFile())) throw new Error('Invalid file or directory.');
  if (options.preserveMode !== undefined && !options.createOnly && !expected) throw new FileChangedDuringWriteError('File disappeared while writing.');
  let owned: BigIntStats | undefined;
  let fd: number | undefined;
  try {
    if (process.platform === 'win32') {
      owned = windowsStagedFile(temporary, options.createOnly || options.preserveMode === undefined ? undefined : path);
      // Do not truncate by path. Check the actual handle before writing.
      fd = openSync(temporary, constants.O_WRONLY);
      if (!sameFile(owned, fstatSync(fd, { bigint: true }))) throw changed;
    } else {
      fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      owned = fstatSync(fd, { bigint: true });
    }
    if (typeof contents === 'function') contents(fd);
    else writeFileSync(fd, contents);
    if (process.platform !== 'win32' && options.preserveMode !== undefined) {
      fchmodSync(fd, options.preserveMode & 0o777);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    options.validateCurrent?.();
    const currentParent = lstatSync(directory, { bigint: true });
    if (parent.dev !== currentParent.dev || parent.ino !== currentParent.ino ||
        !sameFile(owned, lstatSync(temporary, { bigint: true }))) throw changed;
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (current?.dev !== expected?.dev || current?.ino !== expected?.ino ||
        current?.ctimeNs !== expected?.ctimeNs || current?.mtimeNs !== expected?.mtimeNs) {
      throw new FileChangedDuringWriteError('Target file changed while writing.');
    }
    if (options.createOnly) {
      // An ordinary rename could replace a concurrent creation even after
      // the final stat. Linking publishes the entire file or fails with EEXIST.
      linkSync(temporary, path);
      try { unlinkSync(temporary); } catch { /* The complete file has already been published. */ }
    } else {
      renameSync(temporary, path);
    }
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* Preserve the first error. */ }
    }
    try {
      if (owned && sameFile(owned, lstatSync(temporary, { bigint: true, throwIfNoEntry: false }))) unlinkSync(temporary);
    } catch { /* Preserve the first error. */ }
    throw error;
  }
}
