import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, readdirSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readFileSnapshot } from '../tools/file-snapshot.ts';
import { contentFile, sameFile, type StoredFilePaths } from './content.ts';
import type { FilesStore, ManagedDirectory } from './store.ts';
import { FileProcessingError, type SessionArtifactRecord } from './types.ts';

interface Candidate {
  readonly kind: ManagedDirectory['kind'];
  readonly id: string;
  readonly expected: Set<string>;
}

function changed(): never {
  throw new FileProcessingError('PATH_FORBIDDEN', 'Session file cleanup refused an unexpected location or entry.', 403);
}

function checkIdentity(path: string, before: BigIntStats): void {
  const after = lstatSync(path, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino ||
      (before.isDirectory() ? !after.isDirectory() : !after.isFile() || after.nlink !== 1n)) changed();
}

/** Keep one temporary name for the original inode until SQLite commits.
 * A rollback must never overwrite a new file at the old name. */
export function deleteSessionFile(
  store: FilesStore, paths: StoredFilePaths, sessionId: string, fileId: string, maxBytes: number,
): boolean {
  const backup: { restore?: () => void; release?: (committed: boolean) => void } = {};
  let deleted: boolean;
  try {
    deleted = store.deleteFile(sessionId, fileId, file => {
      if (file.source === 'workspace_ref') return;
      let path: string;
      let before: BigIntStats;
      try {
        path = paths.upload(file);
        before = contentFile(path, maxBytes);
      } catch (error) {
        if (error instanceof FileProcessingError && error.code === 'FILE_NOT_FOUND') return;
        throw error;
      }
      if (Number(before.size) !== file.sizeBytes || readFileSnapshot(path, maxBytes).digest !== file.sha256 ||
          !sameFile(before, contentFile(paths.upload(file)))) {
        throw new FileProcessingError('FILE_CHANGED', 'Attachment changed since upload. Check it before deleting.', 409);
      }
      const name = '.helm-delete-' + randomUUID();
      const copy = join(dirname(path), name);
      try { linkSync(path, copy); }
      catch {
        throw new FileProcessingError('FILE_DELETE_UNAVAILABLE',
          'Attachment retained. Check hard link support and directory permissions before retrying.', 500);
      }
      // Creating a hard link changes ctime and link count, but not the bytes,
      // mode or identity. Only touch the two names we actually verified.
      const verify = (target: string, links: bigint) => {
        const stat = lstatSync(target, { bigint: true });
        if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== links ||
            stat.size !== before.size || stat.mtimeNs !== before.mtimeNs || stat.mode !== before.mode) changed();
      };
      backup.release = committed => {
        try {
          const original = paths.upload(file);
          if (!committed) verify(original, 2n);
          verify(copy, committed ? 1n : 2n);
          unlinkSync(copy);
        } catch {
          throw new FileProcessingError('FILE_DELETE_CLEANUP_INCOMPLETE',
            committed ? 'Attachment record deleted. Inspect the remaining backup.' :
              'Attachment record retained. Inspect the backup before retrying.', 500, { backupName: name, committed });
        }
      };
      verify(copy, 2n);
      verify(paths.upload(file), 2n);
      unlinkSync(path);
      backup.restore = () => {
        try {
          const original = paths.upload(file);
          verify(copy, 1n);
          linkSync(copy, original);
        } catch {
          throw new FileProcessingError('FILE_DELETE_ROLLBACK_FAILED',
            'Attachment record retained. Inspect the original location and backup before retrying.', 500, { backupName: name });
        }
      };
    });
  } catch (error) {
    backup.restore?.();
    backup.release?.(false);
    throw error;
  }
  backup.release?.(true);
  return deleted;
}

/** A failed publication has no artifact record for later cleanup. Only
 * discard renderer-reported files in its own managed preview directory. */
export function discardUnregisteredPreview(paths: StoredFilePaths, cwd: string, record: SessionArtifactRecord): void {
  const parts: (number | 'pdf')[] = record.previewPages.map((_, index) => index + 1);
  if (record.previewPdfPath && record.previewPdfPath !== record.filePath) parts.push('pdf');
  for (const part of parts) {
    const path = paths.artifact(cwd, record, part);
    const before = contentFile(path);
    checkIdentity(paths.artifact(cwd, record, part), before);
    unlinkSync(path);
  }
}

/** Never recursively remove a path supplied by a caller or read from the
 * database. Managed directories are flat and every leaf must be accounted
 * for by a session-owned record. Workspace sources are never candidates. */
export function deleteSessionFiles(store: FilesStore, paths: StoredFilePaths, sessionId: string): void {
  store.deleteSession(sessionId, (files, artifacts, directories) => {
    const candidates = new Map<string, Candidate>();
    const add = (kind: Candidate['kind'], id: string): Set<string> => {
      const key = kind + ':' + id;
      const entry = candidates.get(key) ?? { kind, id, expected: new Set<string>() };
      candidates.set(key, entry);
      return entry.expected;
    };
    for (const dir of directories) add(dir.kind, dir.entryId);
    for (const file of files) {
      if (file.source === 'workspace_ref') continue;
      if (basename(file.storedPath) !== file.fileId + '-' + file.originalName) changed();
      add('upload', sessionId).add(file.storedPath);
    }
    for (const artifact of artifacts) {
      const pdf = artifact.previewPdfPath;
      if (pdf && pdf !== artifact.filePath) add('preview', artifact.artifactId).add(pdf);
      for (const page of artifact.previewPages) add('preview', artifact.artifactId).add(page);
    }

    // Validate all directories before changing any. A partial failure leaves
    // metadata available for retry. Already absent entries are harmless.
    const actions: Array<() => void> = [];
    for (const { kind, id, expected } of candidates.values()) {
      let directory: string;
      try {
        directory = paths.managed(kind, id, sessionId);
      } catch (error) {
        if (error instanceof FileProcessingError && error.code === 'FILE_NOT_FOUND') continue;
        throw error;
      }
      const snapshot = lstatSync(directory, { bigint: true });
      if (!snapshot.isDirectory()) changed();
      for (const path of expected) if (dirname(path) !== directory) changed();
      const verify = (): void => checkIdentity(paths.managed(kind, id, sessionId), snapshot);
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        if (!expected.has(path)) changed();
        const file = contentFile(path);
        actions.push(() => {
          verify();
          checkIdentity(path, file);
          unlinkSync(path);
        });
      }
      actions.push(() => {
        verify();
        rmdirSync(directory);
      });
    }
    for (const action of actions) action();
  });
}
