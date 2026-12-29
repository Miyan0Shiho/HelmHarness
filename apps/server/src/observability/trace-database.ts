import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { assertDatabaseFiles, protectDatabaseFiles } from '../storage/database.ts';

export const stepExpression = "CASE WHEN json_valid(payload) THEN json_extract(payload,'$.step') END";
export const attributionFilter = `run IS NOT NULL AND
  (kind='context.budget' OR (kind='tool.decision' AND journal IS NOT NULL)
   OR (purpose='summary' AND kind IN ('journal.link','context.compaction')))`;

// Cover counts and filter rows in the ordered indexes without duplicating
// payloads. Existing v1 databases keep their original indexes, including the
// two partial meter indexes, without a rebuild on open.
const rangeFields = `bytes, kind='hook.finished', refs IS NOT NULL, meter IS NOT NULL, (${attributionFilter})`;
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
  CREATE TABLE IF NOT EXISTS packed_observations (
    seq INTEGER PRIMARY KEY REFERENCES observations(seq) ON DELETE CASCADE, expanded INTEGER NOT NULL, body BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_trace_seq ON observations(trace, seq, ${rangeFields});
  CREATE INDEX IF NOT EXISTS idx_trace_run ON observations(trace, run, seq, ${rangeFields});
  CREATE INDEX IF NOT EXISTS idx_trace_step ON observations(trace, run, ${stepExpression}, seq);
  CREATE INDEX IF NOT EXISTS idx_trace_time ON observations(at);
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
  assertDatabaseFiles(path);
  const db = new Database(path, { timeout: 20 });
  try {
    const version = db.pragma('user_version', { simple: true });
    if (version !== 0 && version !== 1) throw new Error('Unsupported diagnostic schema');
    // Many tiny transactions touch multiple index pages. Smaller pages reduce
    // WAL traffic on a new database. Never rebuild or vacuum an existing file.
    if (version === 0 && db.pragma('page_count', { simple: true }) === 0) db.pragma('page_size=2048');
    db.pragma('foreign_keys=ON');
    db.pragma('trusted_schema=OFF');
    db.pragma('journal_mode=WAL');
    db.pragma('synchronous=NORMAL');
    db.pragma('secure_delete=ON');
    const pageBytes = Number(db.pragma('page_size', { simple: true }));
    // Keep the automatic checkpoint threshold close to 4 MiB on both layouts.
    db.pragma('wal_autocheckpoint=' + Math.max(1, Math.floor(4194304 / pageBytes)));
    db.pragma('journal_size_limit=4194304');
    db.pragma('user_version', { simple: true });
    protectDatabaseFiles(path);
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
  /** Limits apply to stored event (including packed bodies) and evidence bytes, not SQLite page or WAL overhead. */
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

/** Reuse the hot statements. A statement, like the transaction using it,
 * belongs to exactly one connection. Do not cache any of its input data. */
export function prepareWrites(db: TraceDatabase) {
  let eviction: ReturnType<typeof prepareEviction> | undefined;
  return {
    touch: db.prepare(`INSERT INTO sessions(trace,owner,inherited,legacy,dropped)
      VALUES(?,?,?,?,?) ON CONFLICT(trace) DO UPDATE SET
        interrupted=MAX(interrupted, CASE WHEN owner IS NOT NULL AND owner<>excluded.owner THEN 1 ELSE 0 END),
        owner=excluded.owner,dropped=dropped+excluded.dropped
      WHERE owner IS NOT excluded.owner OR excluded.dropped<>0`),
    append: db.prepare(`INSERT OR IGNORE INTO observations
      (trace,id,run,attempt,purpose,kind,at,journal,payload,meter,refs,bytes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`),
    packed: db.prepare('INSERT INTO packed_observations(seq, expanded, body) VALUES(?,?,?)'),
    detail: db.prepare(`INSERT INTO evidence(trace,version,expires,body,last_seq,bytes)
      VALUES(?,?,?,?,?,?) ON CONFLICT(trace,version) DO UPDATE SET last_seq=excluded.last_seq`),
    // Keep this read inside every write transaction. The two fixed columns
    // need no per-row mapping from SQLite's column names to JS properties.
    size: db.prepare<[string], [own: number, total: number]>(
      'SELECT sessions.bytes AS own, capacity.bytes AS total FROM sessions, capacity WHERE trace=? AND capacity.id=1').raw(),
    eviction: () => eviction ??= prepareEviction(db),
  };
}

// Use the writer's own connection and keep cold eviction work out of normal
// startup. A large manifest can displace hundreds of older events at once.
function prepareEviction(db: TraceDatabase) {
  return {
    global: db.prepare<[], [string, number]>('SELECT trace, seq FROM observations ORDER BY seq LIMIT 1').raw(),
    own: db.prepare<[string], number>('SELECT seq FROM observations WHERE trace=? ORDER BY seq LIMIT 1').pluck(),
    prefix: db.prepare<[string], [number, number]>(
      'SELECT seq, bytes FROM observations WHERE trace=? ORDER BY seq LIMIT 64').raw(),
    hasEvidence: db.prepare<[string], number>('SELECT 1 FROM evidence WHERE trace=? LIMIT 1').pluck(),
    mark: db.prepare('UPDATE sessions SET capped=1 WHERE trace=? AND capped=0'),
    details: db.prepare('DELETE FROM evidence WHERE trace=? AND last_seq<=?'),
    single: db.prepare('DELETE FROM observations WHERE seq=?'),
    range: db.prepare('DELETE FROM observations WHERE trace=? AND seq<=?'),
  };
}

/** Keep the most recent tail. Removal counts survive eviction. An old content
 * reference disappears once its last retained event was evicted. */
export function enforceCapacity(db: TraceDatabase, writer: ReturnType<typeof prepareWrites>, trace: string, retention: TraceRetention): void {
  for (;;) {
    const size = writer.size.get(trace);
    if (!size) throw new Error('Diagnostic accounting unavailable');
    const [sessionBytes, totalBytes] = size;
    const own = sessionBytes > retention.perSession;
    if (!own && totalBytes <= retention.total) break;
    const evict = writer.eviction();
    // Only combine deletions when the exact byte cost is in the ordered
    // session index. Shared evidence can disappear on its last reference.
    // Global eviction must preserve the order across interleaved sessions.
    if (own && sessionBytes - retention.perSession >= 8192 && !evict.hasEvidence.get(trace)) {
      const prefix = evict.prefix.all(trace);
      let remaining = sessionBytes;
      let through: number | undefined;
      for (const [seq, bytes] of prefix) {
        through = seq;
        remaining -= bytes;
        if (remaining <= retention.perSession) break;
      }
      if (through === undefined) break;
      evict.mark.run(trace);
      evict.range.run(trace, through);
      continue;
    }
    const oldest = own ? [trace, evict.own.get(trace)] as const : evict.global.get();
    if (!oldest) break;
    const [target, seq] = oldest;
    if (seq === undefined) {
      db.prepare('DELETE FROM evidence WHERE trace=?').run(target);
      break;
    }
    evict.mark.run(target);
    evict.details.run(target, seq);
    evict.single.run(seq);
  }
}
