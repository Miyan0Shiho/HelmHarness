import { createHash } from 'node:crypto';
import {
  closeSync, constants, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync,
  writeSync, type BigIntStats,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { windowsPrivateLeaf } from '../private-path.ts';
import { assertWindowsPath, PathGuard } from '../tools/path-guard.ts';
import type { FilesStore, ManagedDirectory } from './store.ts';
import { FileProcessingError, type SessionArtifactRecord, type SessionFileRecord } from './types.ts';

export type ArtifactContent = 'download' | 'pdf' | number;
export interface OpenContent { readonly size: number; readonly stream: Readable }

function forbidden(): never {
  throw new FileProcessingError('PATH_FORBIDDEN', 'The file location is no longer permitted for this session.', 403);
}

function missing(): never {
  throw new FileProcessingError('FILE_NOT_FOUND', 'The requested file no longer exists.', 404);
}

function safeName(name: string): void {
  if (!name || name === '.' || name === '..' || /[\\/:\0]/u.test(name)) forbidden();
  if (process.platform === 'win32') {
    try { assertWindowsPath(name); } catch { forbidden(); }
  }
}

export function contentFile(path: string, limit = Number.MAX_SAFE_INTEGER): BigIntStats {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file) missing();
  if (!file.isFile() || file.nlink !== 1n) forbidden();
  if (file.size > limit) {
    throw new FileProcessingError('FILE_TOO_LARGE', 'The file exceeds the ' + String(limit) + ' byte limit.', 413);
  }
  return file;
}

export function sameFile(before: BigIntStats | undefined, after: BigIntStats | undefined): boolean {
  if (!before || !after) return before === after;
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs && before.mode === after.mode;
}

function openReadHandle(resolvePath: () => string, limit?: number) {
  const path = resolvePath();
  const before = contentFile(path, limit);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd, { bigint: true });
    if (!file.isFile() || file.nlink !== 1n || file.dev !== before.dev || file.ino !== before.ino ||
        file.size !== before.size || resolvePath() !== path) forbidden();
    const after = contentFile(path, limit);
    if (file.dev !== after.dev || file.ino !== after.ino) forbidden();
    return { fd, file, path, size: Number(file.size) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Open and authorize the actual handle before returning it to Fastify.
 * A path-only stream would resolve the target later, after authorization. */
export function openContent(resolvePath: () => string, limit?: number): OpenContent {
  const { fd, size, path } = openReadHandle(resolvePath, limit);
  let streamOwnsFile = false;
  try {
    if (size === 0) return { size, stream: Readable.from([]) };
    const stream = createReadStream(path, { fd, autoClose: true, end: size - 1 });
    streamOwnsFile = true;
    return { size, stream };
  } finally {
    if (!streamOwnsFile) closeSync(fd);
  }
}

/** A fingerprint is useful only if it still describes the authorized name
 * after the descriptor has been consumed. A same-size rename is a change. */
export async function contentVersion(resolvePath: () => string) {
  const path = resolvePath();
  const file = contentFile(path);
  const opened = openContent(resolvePath);
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of opened.stream) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  if (bytes !== opened.size || resolvePath() !== path || !sameFile(file, contentFile(path))) {
    throw new FileProcessingError('FILE_CHANGED', 'Document changed while reading.', 409);
  }
  return { file, bytes, sha256: hash.digest('hex') };
}

/** Copy only bytes from the authorized descriptor. A checkpoint may keep
 * those exact bytes, independent of any later save to the destination. */
export function copyContent(resolvePath: () => string, destination: number, staged: BigIntStats, receipt?: Buffer): void {
  const { file, fd, size } = openReadHandle(resolvePath);
  try {
    if (!sameFile(staged, file) || (receipt && receipt.length !== size)) forbidden();
    const data = receipt ?? Buffer.allocUnsafe(64 * 1024);
    let remaining = size;
    while (remaining > 0) {
      const offset = receipt ? size - remaining : 0;
      const count = readSync(fd, data, offset, Math.min(64 * 1024, remaining), null);
      if (count === 0) forbidden();
      let start = 0;
      while (start < count) {
        const written = writeSync(destination, data, offset + start, count - start);
        if (written === 0) throw new Error('Could not publish document output.');
        start += written;
      }
      remaining -= count;
    }
    const after = contentFile(resolvePath());
    if (!sameFile(file, after)) forbidden();
  } finally { closeSync(fd); }
}

/** Persisted absolute paths describe what was registered. Each use must
 * resolve the matching object under the current session's allowed roots. */
export class StoredFilePaths {
  readonly #dataDir: string;
  readonly #canonicalDataDir: string;
  readonly #protectedPaths: readonly string[];
  readonly #store: FilesStore;

  constructor(dataDir: string, protectedPaths: readonly string[], store: FilesStore) {
    this.#dataDir = dataDir;
    this.#canonicalDataDir = realpathSync(dataDir);
    this.#protectedPaths = protectedPaths;
    this.#store = store;
  }

  directory(parts: readonly string[], mode: 'existing' | 'create' | 'private' | 'exclusive' = 'existing'): string {
    let path = this.#dataDir;
    let canonical = this.#canonicalDataDir;
    if (realpathSync(path) !== canonical) forbidden();
    for (const [index, part] of parts.entries()) {
      safeName(part);
      path = join(path, part);
      canonical = join(canonical, part);
      const leaf = index + 1 === parts.length;
      const before = lstatSync(path, { throwIfNoEntry: false });
      if (leaf && mode === 'exclusive' && before) forbidden();
      if (mode !== 'existing' && !before) {
        if (leaf && (mode === 'private' || mode === 'exclusive') && process.platform === 'win32') {
          windowsPrivateLeaf(path, 'directory');
        } else {
          mkdirSync(path, { mode: 0o700 });
        }
      }
      const entry = before ?? lstatSync(path, { throwIfNoEntry: false });
      if (!entry) missing();
      if (!entry.isDirectory() || realpathSync(path) !== canonical) forbidden();
    }
    return path;
  }

  reference(cwd: string, path: string, relative: string | null): string {
    if (!relative) forbidden();
    try {
      const guard = new PathGuard(cwd, this.#protectedPaths);
      const current = guard.resolve(relative);
      if (current !== path || guard.relativePath(current) !== relative) forbidden();
      return current;
    } catch {
      return forbidden();
    }
  }

  /** Bind new directories to their session by physical identity. Existing
   * pre-migration records keep working and are only cleaned by exact name. */
  managed(kind: ManagedDirectory['kind'], entryId: string, sessionId: string, create = false): string {
    if (kind === 'upload' && entryId !== sessionId) forbidden();
    const parts = kind === 'upload' ? ['uploads', entryId] : ['artifacts', 'files', entryId];
    const path = this.directory(parts, create ? 'private' : 'existing');
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory()) forbidden();
    const dev = String(stat.dev);
    const ino = String(stat.ino);
    const owner = this.#store.getDirectory(kind, entryId);
    if (owner) {
      if (owner.sessionId !== sessionId || owner.dev !== dev || owner.ino !== ino) forbidden();
    } else if (create) {
      this.#store.rememberDirectory({ kind, entryId, sessionId, dev, ino });
    }
    return path;
  }

  upload(record: SessionFileRecord): string {
    const name = record.fileId + '-' + record.originalName;
    safeName(name);
    const expected = join(this.managed('upload', record.sessionId, record.sessionId), name);
    if (expected !== record.storedPath) forbidden();
    return expected;
  }

  file(cwd: string, record: SessionFileRecord): string {
    return record.source === 'workspace_ref'
      ? this.reference(cwd, record.storedPath, record.workspaceRelPath)
      : this.upload(record);
  }

  artifact(cwd: string, record: SessionArtifactRecord, part: ArtifactContent): string {
    if (part === 'download' || (part === 'pdf' && record.previewPdfPath === record.filePath)) {
      return this.reference(cwd, record.filePath, record.workspaceRelPath);
    }
    const path = part === 'pdf' ? record.previewPdfPath : record.previewPages[part - 1];
    if (!path) missing();
    safeName(basename(path));
    if (dirname(path) !== this.managed('preview', record.artifactId, record.sessionId)) forbidden();
    return path;
  }
}
