import { lstatSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { windowsPrivateLeaf } from '../private-path.ts';
import { INSTANCE_LOCK_FILE, assertDatabaseFiles, createDatabaseHandle } from './database.ts';

export class InstanceLockedError extends Error {
  readonly code = 'INSTANCE_LOCKED';

  constructor(dataDir: string) {
    super('Another HelmHarness process already owns ' + dataDir + '.');
    this.name = 'InstanceLockedError';
  }
}

export interface InstanceOwnership {
  readonly dataDir: string;
  readonly lockFile: string;
  release(): void;
}

function sqliteCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : null;
}

/** New service-owned directories protect all subsequently inherited files.
 * A caller may also supply an existing directory. Never change its ACL. */
function ensureDataDirectory(dataDir: string): void {
  if (process.platform !== 'win32') {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    return;
  }
  const path = resolve(dataDir);
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory()) throw new Error('Service data path must be a real directory.');
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  try {
    windowsPrivateLeaf(path, 'directory');
  } catch (error) {
    // A second process may have created this exact leaf between checks.
    // Accept only a verified private directory, then let SQLite arbitrate.
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw error;
    windowsPrivateLeaf(path, 'directory', 'verify');
  }
}

/**
 * Take exclusive ownership of a data directory before recovery runs.
 *
 * A dedicated lock database in rollback-journal mode plus an open
 * `BEGIN EXCLUSIVE` gives SQLite's own OS file lock ownership semantics: a
 * second instance gets SQLITE_BUSY immediately, and a killed process releases
 * the lock through the operating system. There is no PID file to inspect or
 * delete, so two contenders cannot both decide a lock is stale.
 */
export function acquireInstanceLock(dataDir: string): InstanceOwnership {
  ensureDataDirectory(dataDir);
  const lockFile = join(dataDir, INSTANCE_LOCK_FILE);
  assertDatabaseFiles(lockFile);
  // timeout: 0 keeps a second contender immediate instead of waiting on SQLite's default busy handler.
  const db = createDatabaseHandle(lockFile, { timeout: 0 });
  try {
    db.pragma('journal_mode = DELETE');
    db.pragma('busy_timeout = 0');
    db.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve the acquisition error.
    }
    const code = sqliteCode(error);
    if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') throw new InstanceLockedError(dataDir);
    throw error;
  }
  let released = false;
  return {
    dataDir,
    lockFile,
    release() {
      if (released) return;
      released = true;
      try {
        db.exec('ROLLBACK');
      } catch {
        // A crashed/shutdown process lets SQLite release the lock on close.
      }
      try {
        db.close();
      } catch {
        // Closing an already-closed handle is harmless for this owner.
      }
    },
  };
}
