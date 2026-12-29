import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import type BetterSqlite3 from 'better-sqlite3';
import { RuntimeError } from '@helmharness/runtime';
import { windowsPrivateDatabase } from '../private-path.ts';

const require = createRequire(import.meta.url);
/** better-sqlite3 is CommonJS. createRequire keeps the ESM/verbatim-module build honest. */
const Database = require('better-sqlite3') as typeof import('better-sqlite3');

export type DatabaseHandle = BetterSqlite3.Database;

/** Current file is the second-generation runtime database; schema revision is tracked separately. */
export const HARNESS_DATABASE_FILE = 'harness-v2.sqlite';
export const INSTANCE_LOCK_FILE = 'instance-lock.sqlite';
export const SCHEMA_VERSION = 2;

const LINEAGE_SQL = `
CREATE TABLE session_lineage (
  session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
  source_session_id TEXT NOT NULL REFERENCES sessions(session_id),
  source_message_count INTEGER NOT NULL CHECK (source_message_count >= 0),
  source_last_seq INTEGER NOT NULL CHECK (source_last_seq >= 0),
  created_at INTEGER NOT NULL
) STRICT;
`;

const SCHEMA_SQL = `
CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  cwd TEXT NOT NULL,
  title TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  latest_checkpoint_id TEXT
) STRICT;

CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'awaiting_approval', 'completed', 'failed', 'cancelled', 'interrupted')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  error_json TEXT,
  finish_reason TEXT CHECK (finish_reason IS NULL OR finish_reason IN ('stop', 'tool_calls', 'length', 'content_filter', 'unknown')),
  UNIQUE (session_id, request_id)
) STRICT;

CREATE UNIQUE INDEX runs_one_active_per_session
  ON runs (session_id)
  WHERE status IN ('running', 'awaiting_approval');

CREATE TABLE events (
  event_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  run_id TEXT,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  UNIQUE (session_id, seq)
) STRICT;

CREATE INDEX events_run_id ON events (run_id);

CREATE TABLE messages (
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  payload_json TEXT NOT NULL,
  event_id TEXT NOT NULL,
  PRIMARY KEY (session_id, position)
) STRICT;

CREATE INDEX messages_event_id ON messages (event_id);

CREATE TABLE checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  cut_index INTEGER NOT NULL,
  covered_messages INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  estimated_tokens_before INTEGER NOT NULL,
  estimated_tokens_after INTEGER NOT NULL
) STRICT;

CREATE TABLE approvals (
  approval_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  input_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  decision TEXT CHECK (decision IS NULL OR decision IN ('approved', 'denied', 'cancelled')),
  resolved_at INTEGER,
  reason TEXT,
  UNIQUE (run_id, tool_call_id)
) STRICT;

CREATE INDEX approvals_pending ON approvals (session_id, decision);
`;

export function createDatabaseHandle(filePath: string, options: { readonly timeout?: number } = {}): DatabaseHandle {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  return new Database(filePath, options);
}

function readSchemaVersion(db: DatabaseHandle): number {
  const version: unknown = db.pragma('user_version', { simple: true });
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    throw new RuntimeError('STORE_FAILURE', 'Could not read the SQLite schema version.');
  }
  return version;
}

function tableNames(db: DatabaseHandle): string[] {
  const rows: unknown = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all();
  if (!Array.isArray(rows)) return [];
  const names: string[] = [];
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue;
    const name = Reflect.get(row, 'name');
    if (typeof name === 'string') names.push(name);
  }
  return names;
}

/** Reject aliases before SQLite can follow them or change their permissions. */
export function assertDatabaseFiles(filePath: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const file = lstatSync(filePath + suffix, { bigint: true, throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1n)) {
      throw new RuntimeError('STORE_FAILURE', 'Database files must be regular files with a single link.');
    }
  }
}

/** Call after the first schema read has opened the WAL and shared memory,
 * before migrations or the first user-controlled write. */
export function protectDatabaseFiles(filePath: string): void {
  assertDatabaseFiles(filePath);
  if (process.platform === 'win32') {
    windowsPrivateDatabase(resolve(filePath));
  } else {
    for (const suffix of ['', '-wal', '-shm']) chmodSync(filePath + suffix, 0o600);
  }
}

/** Auxiliary stores with additive, unversioned schemas. Keep versioned
 * migrations under their respective store's control. */
export function openAuxiliaryDatabase(filePath: string, tables: readonly string[], schema: string): DatabaseHandle {
  assertDatabaseFiles(filePath);
  const db = createDatabaseHandle(filePath);
  try {
    if (readSchemaVersion(db) !== 0 || tableNames(db).some(name => !tables.includes(name))) {
      throw new RuntimeError('STORE_FAILURE', 'Unrecognized auxiliary database.');
    }
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    readSchemaVersion(db); // Read again after switching to WAL to open both auxiliary files.
    protectDatabaseFiles(filePath);
    db.transaction(() => db.exec(schema))();
    return db;
  } catch (error) {
    try { db.close(); } catch { /* Preserve the initialization error. */ }
    throw error;
  }
}

function migrate(db: DatabaseHandle, filePath: string): void {
  const version = readSchemaVersion(db);
  if (version !== 0 && version !== 1 && version !== SCHEMA_VERSION) {
    throw new RuntimeError('STORE_FAILURE', 'Unsupported SQLite schema version ' + String(version) + '.');
  }
  const tables = tableNames(db);
  if (version === 0 ? tables.length > 0 : !['sessions', 'events', 'messages'].every(name => tables.includes(name))) {
    throw new RuntimeError('STORE_FAILURE', 'Existing database has an unknown schema; refusing to overwrite it.');
  }
  protectDatabaseFiles(filePath);
  if (version === SCHEMA_VERSION) return;
  if (version === 1) {
    db.transaction(() => {
      db.exec(LINEAGE_SQL);
      db.pragma('user_version = ' + String(SCHEMA_VERSION));
    })();
    return;
  }
  db.transaction(() => {
    db.exec(SCHEMA_SQL);
    db.exec(LINEAGE_SQL);
    db.pragma('user_version = ' + String(SCHEMA_VERSION));
  })();
}

/**
 * WAL permits concurrent readers. NORMAL preserves transaction boundaries
 * on process failure, but a power loss can still lose recent commits.
 */
export function openDatabase(filePath: string): DatabaseHandle {
  assertDatabaseFiles(filePath);
  const db = createDatabaseHandle(filePath);
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    migrate(db, filePath);
    // Composite index eliminates full-table delta scans on observability & startup recovery.
    db.exec('CREATE INDEX IF NOT EXISTS idx_events_session_type ON events (session_id, type, seq);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_lineage_children ON session_lineage (source_session_id, session_id);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_events_session_run ON events (session_id, run_id, seq);');
    db.exec("CREATE INDEX IF NOT EXISTS idx_events_steering ON events (session_id, seq) WHERE type = 'steering.queued';");
    // Additive host metadata, separate from the v2 runtime projections.
    // A pending row is committed in the very transaction deleting a session.
    db.exec('CREATE TABLE IF NOT EXISTS pending_session_cleanup (session_id TEXT PRIMARY KEY) STRICT;');
    // Manual requests have no run. Bind each key before dispatch and link a
    // terminal journal event in the same transaction as its projection.
    db.exec(`CREATE TABLE IF NOT EXISTS manual_compaction_requests (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      compaction_id TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      terminal_event_id TEXT REFERENCES events(event_id),
      PRIMARY KEY (session_id, request_id)
    ) STRICT;`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS pending_manual_compaction
      ON manual_compaction_requests(session_id) WHERE terminal_event_id IS NULL;`);
    // Replaying a rewind targets the source, but its run belongs to the new
    // branch. Keep a tombstone until the source itself is deleted.
    db.exec(`CREATE TABLE IF NOT EXISTS rewind_receipts (
      source_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      branch_id TEXT UNIQUE REFERENCES sessions(session_id) ON DELETE SET NULL,
      admitted INTEGER NOT NULL DEFAULT 0 CHECK (admitted IN (0, 1)),
      PRIMARY KEY (source_session_id, request_id)
    ) STRICT;`);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve the original open/migration error.
    }
    throw error;
  }
}
