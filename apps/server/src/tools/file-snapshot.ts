import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';
import { writeAtomicFile } from '../atomic-file.ts';

const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;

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
    const expected = lstatSync(absolute, { bigint: true });
    if (!expected.isFile()) throw new Error('Not a regular file.');
    descriptor = openSync(absolute, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const info = fstatSync(descriptor, { bigint: true });
    if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino) throw new FileChangedError();
    if (info.size > maxBytes) throw new Error('File is larger than ' + maxBytes + ' bytes.');
    const size = Number(info.size);
    // Reading by descriptor to EOF could follow an unbounded concurrent append.
    const content = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const count = readSync(descriptor, content, offset, size - offset, offset);
      if (count === 0) throw new FileChangedError();
      offset += count;
    }
    const after = fstatSync(descriptor, { bigint: true });
    if (after.size !== info.size || after.mtimeNs !== info.mtimeNs || after.ctimeNs !== info.ctimeNs) {
      throw new FileChangedError();
    }
    return { content, digest: digestBuffer(content), mode: Number(info.mode & 0o777n), size };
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
  expectedBytes: number,
): void {
  writeAtomicFile(absolute, content, {
    preserveMode: mode,
    validateCurrent() {
      let current: FileSnapshot;
      try {
        current = readFileSnapshot(absolute, expectedBytes);
      } catch (error) {
        throw new FileChangedError(
          'File changed or disappeared between preparation and execution: ' +
            (error instanceof Error ? error.message : String(error)),
        );
      }
      if (current.digest !== expectedDigest || current.mode !== mode) {
        throw new FileChangedError('File content or mode changed between preparation and execution.');
      }
    },
  });
}
