import { chmodSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

export const stepExpression = "CASE WHEN json_valid(payload) THEN json_extract(payload,'$.step') END";
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK (id = 1), secret BLOB NOT NULL);
  INSERT OR IGNORE INTO identity VALUES (1, randomblob(32));
  CREATE TABLE IF NOT EXISTS sessions (
    trace TEXT PRIMARY KEY, owner TEXT, inherited INTEGER NOT NULL, legacy INTEGER NOT NULL,
    interrupted INTEGER NOT NULL DEFAULT 0, dropped INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0,
    capped INTEGER NOT NULL DEFAULT 0, journal INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
    expired INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0, ended_at INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS observations (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, trace TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
    run TEXT, attempt TEXT, purpose TEXT, kind TEXT NOT NULL, at INTEGER NOT NULL, journal INTEGER,
    payload TEXT NOT NULL, meter TEXT, refs TEXT, bytes INTEGER NOT NULL,
    FOREIGN KEY(trace) REFERENCES sessions(trace) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_trace_seq ON observations(trace, seq);
  CREATE INDEX IF NOT EXISTS idx_trace_run ON observations(trace, run, seq);
  CREATE INDEX IF NOT EXISTS idx_trace_step ON observations(trace, run, ${stepExpression}, seq);
  CREATE INDEX IF NOT EXISTS idx_trace_time ON observations(at);
  CREATE INDEX IF NOT EXISTS idx_trace_meter ON observations(trace, seq) WHERE meter IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_trace_run_meter ON observations(trace, run, seq) WHERE meter IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_trace_journal ON observations(trace,journal)
    WHERE journal IS NOT NULL AND kind = 'journal.link';
  CREATE TABLE IF NOT EXISTS evidence (
    trace TEXT NOT NULL, version TEXT NOT NULL, expires INTEGER NOT NULL, body TEXT NOT NULL,
    last_seq INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY (trace, version),
    FOREIGN KEY(trace) REFERENCES sessions(trace) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_evidence_expiry ON evidence(expires);
  CREATE TABLE IF NOT EXISTS capacity (id INTEGER PRIMARY KEY CHECK(id = 1), bytes INTEGER NOT NULL);
  INSERT OR IGNORE INTO capacity VALUES(1,0);
  CREATE TRIGGER IF NOT EXISTS observations_insert AFTER INSERT ON observations BEGIN
    UPDATE sessions SET bytes = bytes + new.bytes, last_seq = new.seq,
      ended_at = new.at, journal = MAX(journal, IFNULL(new.journal,0)) WHERE trace = new.trace;
    UPDATE capacity SET bytes = bytes + new.bytes;
  END;
  CREATE TRIGGER IF NOT EXISTS observations_delete AFTER DELETE ON observations BEGIN
    UPDATE sessions SET bytes = bytes - old.bytes, removed = removed + 1 WHERE trace = old.trace;
    UPDATE capacity SET bytes = bytes - old.bytes;
  END;
  CREATE TRIGGER IF NOT EXISTS evidence_insert AFTER INSERT ON evidence BEGIN
    UPDATE sessions SET bytes = bytes + new.bytes WHERE trace = new.trace;
    UPDATE capacity SET bytes = bytes + new.bytes;
  END;
  CREATE TRIGGER IF NOT EXISTS evidence_delete AFTER DELETE ON evidence BEGIN
    UPDATE sessions SET bytes = bytes - old.bytes, expired = expired + 1 WHERE trace = old.trace;
    UPDATE capacity SET bytes = bytes - old.bytes;
  END;
  PRAGMA user_version=1;
`;

export type TraceDatabase = Database.Database;

export function openTraceDatabase(dataDir: string, disabled: boolean): TraceDatabase | undefined {
  const path = join(dataDir, 'diagnostics.sqlite');
  if (disabled && !existsSync(path)) return;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new Database(path, { timeout: 20 });
  try {
    try { chmodSync(path, 0o600); } catch { /* Non-POSIX filesystem. */ }
    const version = db.pragma('user_version', { simple: true });
    if (version !== 0 && version !== 1) throw new Error('Unsupported diagnostic schema');
    db.pragma('foreign_keys=ON');
    db.pragma('trusted_schema=OFF');
    db.pragma('journal_mode=WAL');
    db.pragma('synchronous=NORMAL');
    db.pragma('secure_delete=ON');
    db.pragma('wal_autocheckpoint=256');
    db.pragma('journal_size_limit=4194304');
    db.transaction(() => db.exec(SCHEMA))();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export interface TraceSession {
  trace: string;
  owner: string | null;
  inherited: number;
  legacy: number;
  dropped: number;
  removed: number;
  capped: number;
  expired: number;
  interrupted: number;
  journal: number;
  bytes: number;
  last_seq: number;
  ended_at: number;
}

export interface TraceRetention {
  /** Limits apply to serialized event and evidence bytes, not SQLite page or WAL overhead. */
  readonly perSession: number;
  readonly total: number;
  readonly metadataDays: number;
  readonly detailDays: number;
}

export const day = 86_400_000;

export function expire(db: TraceDatabase, now: number, retention: TraceRetention): void {
  db.prepare('DELETE FROM evidence WHERE expires<=?').run(now);
  db.prepare('DELETE FROM observations WHERE at<?').run(now - retention.metadataDays * day);
  db.prepare('DELETE FROM sessions WHERE owner IS NULL AND bytes=0 AND ended_at<?')
    .run(now - 2 * retention.metadataDays * day);
}

/** Keep the most recent tail. Removal counts survive eviction. An old content
 * reference disappears once its last retained event was evicted. */
export function enforceCapacity(db: TraceDatabase, trace: string, retention: TraceRetention): void {
  const sessionSize = db.prepare<[string], { bytes: number }>('SELECT bytes FROM sessions WHERE trace=?');
  const globalSize = db.prepare<[], { bytes: number }>('SELECT bytes FROM capacity WHERE id=1');
  for (;;) {
    const own = (sessionSize.get(trace)?.bytes ?? 0) > retention.perSession;
    if (!own && (globalSize.get()?.bytes ?? 0) <= retention.total) break;
    const oldest = own ? { trace } : db.prepare<[], { trace: string }>(
      'SELECT trace FROM observations ORDER BY seq LIMIT 1').get();
    if (!oldest) break;
    const row = db.prepare<[string], { seq: number }>(
      'SELECT seq FROM observations WHERE trace=? ORDER BY seq LIMIT 1').get(oldest.trace);
    if (!row) {
      db.prepare('DELETE FROM evidence WHERE trace=?').run(oldest.trace);
      break;
    }
    db.prepare('UPDATE sessions SET capped=1 WHERE trace=?').run(oldest.trace);
    db.prepare('DELETE FROM evidence WHERE trace=? AND last_seq<=?').run(oldest.trace, row.seq);
    db.prepare('DELETE FROM observations WHERE seq=?').run(row.seq);
  }
}
