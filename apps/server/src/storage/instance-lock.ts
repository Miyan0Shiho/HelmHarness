import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { INSTANCE_LOCK_FILE, createDatabaseHandle } from './database.ts';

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
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lockFile = join(dataDir, INSTANCE_LOCK_FILE);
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
