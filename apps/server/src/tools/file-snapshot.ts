import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

const { O_RDONLY, O_NOFOLLOW, O_WRONLY, O_CREAT, O_EXCL } = constants;

/** A file changed between approval and execution. */
export class FileChangedError extends Error {
  constructor(message = 'File changed between preparation and execution.') {
    super(message);
    this.name = 'FileChangedError';
  }
}

export interface FileSnapshot {
  readonly content: Buffer;
  readonly digest: string;
  readonly mode: number;
  readonly size: number;
}

export function digestBuffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Read one regular file without following a final-component symlink. The
 * returned digest is the concurrency token used by edit.
 */
export function readFileSnapshot(absolute: string, maxBytes: number): FileSnapshot {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(absolute, O_RDONLY | O_NOFOLLOW);
    const info = fstatSync(descriptor);
    if (!info.isFile()) throw new Error('Not a regular file.');
    if (info.size > maxBytes) throw new Error('File is larger than ' + maxBytes + ' bytes.');
    const content = readFileSync(descriptor);
    return { content, digest: digestBuffer(content), mode: info.mode & 0o777, size: info.size };
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the read result or error.
      }
    }
  }
}

/**
 * Replace a file with an atomic same-directory rename. Before the rename the
 * current target is read again: if it no longer matches expectedDigest the
 * temporary file is discarded and FileChangedError is raised. The window
 * between that check and rename is as small as the filesystem permits; Node
 * has no compare-and-swap rename.
 */
export function writeFileAtomicChecked(
  absolute: string,
  content: Buffer,
  mode: number,
  expectedDigest: string,
): void {
  const directory = dirname(absolute);
  const temporary = join(directory, '.' + basename(absolute) + '.' + randomUUID().slice(0, 8) + '.tmp');
  let descriptor: number | null = null;
  try {
    descriptor = openSync(temporary, O_WRONLY | O_CREAT | O_EXCL, 0o600);
    fchmodSync(descriptor, mode & 0o777);
    writeSync(descriptor, content);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;

    let current: string;
    try {
      current = readFileSnapshot(absolute, Number.MAX_SAFE_INTEGER).digest;
    } catch (error) {
      throw new FileChangedError(
        'File changed or disappeared between preparation and execution: ' +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    if (current !== expectedDigest) {
      throw new FileChangedError('File content changed between preparation and execution.');
    }
    renameSync(temporary, absolute);
  } catch (error) {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the write error.
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      // The temp file may never have been created.
    }
    throw error;
  }
}
