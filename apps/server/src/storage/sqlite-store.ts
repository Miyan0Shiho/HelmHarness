import { randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import type {
  ApprovalRequest,
  CompactionCheckpoint,
  CompactionOutcome,
  FinishReason,
  HistoryMessage,
  ReserveCompactionInput,
  ReserveCompactionResult,
  ReserveRunInput,
  ReserveRunResult,
  RunOutcome,
  RunRecord,
  RunStatus,
  RuntimeEvent,
  SessionSnapshot,
  SerializedError,
  Store,
  StoredRuntimeEvent,
} from '@helmharness/runtime';
import { RuntimeError, isTerminalStatus } from '@helmharness/runtime';
import { HARNESS_DATABASE_FILE, openDatabase, type DatabaseHandle } from './database.ts';
import { readForkHistory } from './fork-history.ts';
import { prepareJournal } from './journal-statements.ts';
import { acquireInstanceLock, type InstanceOwnership } from './instance-lock.ts';
import {
  ApprovalDecisionSchema,
  FinishReasonSchema,
  RunStatusSchema,
  storedEvent,
  canonicalJson,
  invalidInput,
  parseCheckpoint,
  parseHistoryMessage,
  parseJsonValue,
  parseRuntimeEvent,
  parseSerializedError,
} from './schemas.ts';

export interface SessionRecord {
  readonly sessionId: string;
  readonly cwd: string;
  readonly title: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A journal reference only. Never copy provider diagnostics or upstream text into the session view. */
export interface ProviderWarning {
  readonly seq: number;
  readonly runId: string | null;
  readonly compactionId: string | null;
  readonly reason?: 'cancelled' | 'interrupted';
}

export interface CreateSessionInput {
  readonly sessionId?: string;
  readonly cwd: string;
  readonly title?: string | null;
  readonly at?: number;
}

export interface ForkSessionInput {
  readonly sourceSessionId: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly title?: string;
  /** Exclusive absolute message boundary; omission copies all complete history. */
  readonly messageCount?: number;
}

export interface SessionLineage {
  readonly sourceSessionId: string;
  readonly sourceMessageCount: number;
  readonly sourceLastSeq: number;
  readonly createdAt: number;
}

export interface ListSessionsOptions {
  readonly limit?: number;
  readonly offset?: number;
  readonly query?: string;
}

export interface ListEventsOptions {
  readonly runId?: string;
  readonly sessionId: string;
  readonly afterSeq?: number;
  readonly limit?: number;
  readonly excludeTypes?: readonly string[];
}

export interface RecoveryReport {
  readonly interruptedRuns: readonly string[];
  readonly closedToolCalls: readonly string[];
  readonly expiredApprovals: readonly string[];
}

export interface SqliteStoreOptions {
  readonly filePath: string;
  readonly now?: () => number;
}

interface SessionRow {
  session_id: string;
  cwd: string;
  title: string | null;
  created_at: number;
  updated_at: number;
  latest_checkpoint_id: string | null;
}

interface RunRow {
  run_id: string;
  session_id: string;
  request_id: string;
  status: string;
  created_at: number;
  updated_at: number;
  error_json: string | null;
  finish_reason: string | null;
}

interface EventRow {
  event_id: string;
  session_id: string;
  run_id: string | null;
  seq: number;
  type: string;
  at: number;
  payload_json: string;
}

interface MessageRow {
  payload_json: string;
}

function storedMessage(row: MessageRow): HistoryMessage {
  let value: unknown;
  try { value = JSON.parse(row.payload_json); }
  catch { throw new RuntimeError('STORE_FAILURE', 'Stored history message is not valid JSON.'); }
  return parseHistoryMessage(value);
}

interface CheckpointRow {
  checkpoint_id: string;
  session_id: string;
  summary: string;
  cut_index: number;
  covered_messages: number;
  created_at: number;
  estimated_tokens_before: number;
  estimated_tokens_after: number;
}

interface ApprovalRow {
  approval_id: string;
  run_id: string;
  session_id: string;
  tool_call_id: string;
  tool_name: string;
  input_json: string;
  created_at: number;
  decision: string | null;
  resolved_at: number | null;
  reason: string | null;
}

const IdSchema = z.string().min(1).max(256);
const CreateSessionSchema = z.object({
  sessionId: IdSchema.optional(),
  cwd: z.string().min(1).max(4096).refine(value => isAbsolute(value), 'cwd must be an absolute path.'),
  title: z.string().max(200).nullable().optional(),
  at: z.number().int().nonnegative().optional(),
}).strict();
const ListSessionsSchema = z.object({
  limit: z.number().int().min(1).max(1000).default(200),
  offset: z.number().int().min(0).default(0),
  query: z.string().max(200).optional(),
}).strict();
const ForkSessionSchema = z.object({
  sourceSessionId: IdSchema,
  sessionId: IdSchema.optional(),
  cwd: z.string().min(1).max(4096).refine(isAbsolute, 'cwd must be absolute.').optional(),
  title: z.string().max(200).optional(),
  messageCount: z.number().int().nonnegative().optional(),
}).strict();
const ReserveRunSchema = z.object({
  runId: IdSchema,
  sessionId: IdSchema,
  requestId: IdSchema,
  at: z.number().int().nonnegative(),
}).strict();
const ReserveCompactionSchema = ReserveRunSchema.omit({ runId: true }).extend({ compactionId: IdSchema });
const ListEventsSchema = z.object({
  runId: IdSchema.optional(),
  sessionId: IdSchema,
  afterSeq: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(10_000).default(1000),
  excludeTypes: z.array(z.string().min(1).max(64)).max(16).optional(),
}).strict();

function parseInput<T>(schema: z.ZodType<T>, what: string, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalidInput(what, parsed.error);
  return parsed.data;
}

function sessionRecord(row: SessionRow): SessionRecord {
  return {
    sessionId: row.session_id,
    cwd: row.cwd,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function storedRun(row: RunRow): RunRecord {
  const status = RunStatusSchema.safeParse(row.status);
  if (!status.success) throw new RuntimeError('STORE_FAILURE', 'Stored run status failed runtime validation.');
  let error: SerializedError | null = null;
  if (row.error_json !== null) {
    let value: unknown;
    try {
      value = JSON.parse(row.error_json);
    } catch {
      throw new RuntimeError('STORE_FAILURE', 'Stored run error text is not valid JSON.');
    }
    error = parseSerializedError(value);
  }
  return {
    runId: row.run_id,
    sessionId: row.session_id,
    requestId: row.request_id,
    status: status.data,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    error,
    finishReason: storedFinishReason(row),
  };
}

function storedFinishReason(row: RunRow): FinishReason | null {
  if (row.finish_reason === null) return null;
  const parsed = FinishReasonSchema.safeParse(row.finish_reason);
  if (!parsed.success) throw new RuntimeError('STORE_FAILURE', 'Stored finish reason failed runtime validation.');
  return parsed.data;
}

function sqliteCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : null;
}

function storeFailure(error: unknown): RuntimeError {
  if (error instanceof RuntimeError) return error;
  // This message can become a durable run event. Never forward driver text,
  // SQL, paths or trigger output. Use only the primary SQLite result code.
  let hint: string;
  switch (sqliteCode(error)?.split('_', 2).join('_')) {
    case 'SQLITE_FULL':
      hint = '本地存储空间不足，请检查可用磁盘空间。';
      break;
    case 'SQLITE_BUSY':
    case 'SQLITE_LOCKED':
      hint = '本地数据库正忙，请检查是否有其他进程占用。';
      break;
    case 'SQLITE_READONLY':
    case 'SQLITE_PERM':
    case 'SQLITE_AUTH':
      hint = '本地数据库访问受限，请检查数据目录和文件的读写权限。';
      break;
    case 'SQLITE_CORRUPT':
    case 'SQLITE_NOTADB':
      hint = '本地数据库可能损坏，请保留原文件并检查备份。';
      break;
    case 'SQLITE_IOERR':
    case 'SQLITE_CANTOPEN':
      hint = '本地数据库读写异常，请检查磁盘及数据目录是否可用。';
      break;
    default:
      hint = '本地存储操作失败，请检查磁盘空间和数据目录权限。';
  }
  return new RuntimeError('STORE_FAILURE', hint + '操作结果尚未确认，请先核对会话记录和实际改动。');
}

function compactionOutcome(sessionId: string, compactionId: string, eventId: string, row?: EventRow): CompactionOutcome {
  const invalid = () => new RuntimeError('STORE_FAILURE', 'Invalid manual compaction receipt.');
  if (!row || row.session_id !== sessionId || row.run_id !== null || row.event_id !== eventId) throw invalid();
  const event = storedEvent(row.payload_json);
  if (event.sessionId !== sessionId || event.runId !== null || event.id !== eventId || event.type !== row.type
    || !('compactionId' in event) || event.compactionId !== compactionId) throw invalid();
  switch (event.type) {
    case 'compaction.completed':
      if (event.checkpoint.sessionId !== sessionId) throw invalid();
      return { status: 'compacted', compactionId, sessionId, checkpoint: event.checkpoint };
    case 'compaction.skipped': return { status: 'skipped', compactionId, sessionId, reason: event.reason };
    case 'compaction.failed': return { status: 'failed', compactionId, sessionId, error: event.error };
    case 'compaction.cancelled': return { status: 'cancelled', compactionId, sessionId };
    default: throw invalid();
  }
}

/**
 * SQLite implementation of the Runtime `Store` port plus the session/read
 * conveniences the HTTP layer needs. Every write runs in one synchronous
 * transaction, so a resolved call has already committed and a thrown call has
 * left no partial projection behind.
 */
export class SqliteStore implements Store {
  readonly #db: DatabaseHandle;
  readonly #journal: ReturnType<typeof prepareJournal>;
  readonly #now: () => number;
  readonly #filePath: string;
  readonly #recovered: string[] = [];
  #closed = false;

  private constructor(db: DatabaseHandle, now: () => number, filePath: string) {
    this.#db = db;
    this.#journal = prepareJournal(db);
    this.#now = now;
    this.#filePath = filePath;
  }

  static open(options: SqliteStoreOptions): SqliteStore {
    const db = openDatabase(options.filePath);
    try { return new SqliteStore(db, options.now ?? Date.now, options.filePath); }
    catch (error) {
      db.close();
      throw storeFailure(error);
    }
  }

  get filePath(): string {
    return this.#filePath;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #assertOpen(): void {
    if (this.#closed) throw new RuntimeError('STORE_FAILURE', 'The SQLite store is closed.');
  }

  #transaction<T>(work: () => T): T {
    this.#assertOpen();
    try {
      this.#db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      throw storeFailure(error);
    }
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // The transaction may already have been rolled back by SQLite.
      }
      throw error;
    }
  }

  #readTransaction<T>(work: () => T): T {
    this.#assertOpen();
    this.#db.exec('BEGIN');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // Preserve the read error.
      }
      throw error;
    }
  }

  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    this.#assertOpen();
    const parsed = parseInput(CreateSessionSchema, 'createSession', input);
    const sessionId = parsed.sessionId ?? 'ses_' + randomUUID();
    this.#assertNotPendingCleanup(sessionId);
    const cwd = resolve(parsed.cwd);
    const title = parsed.title === undefined || parsed.title === null || parsed.title.trim() === ''
      ? null
      : parsed.title.trim();
    const at = parsed.at ?? this.#now();
    try {
      this.#db.prepare(
        'INSERT INTO sessions (session_id, cwd, title, created_at, updated_at, latest_checkpoint_id) VALUES (?, ?, ?, ?, ?, NULL)',
      ).run(sessionId, cwd, title, at, at);
    } catch (error) {
      if (sqliteCode(error) === 'SQLITE_CONSTRAINT_PRIMARYKEY' || sqliteCode(error) === 'SQLITE_CONSTRAINT') {
        throw new RuntimeError('INVALID_INPUT', 'Session id already exists.');
      }
      throw storeFailure(error);
    }
    const row = this.#db.prepare<[string], SessionRow>(
      'SELECT session_id, cwd, title, created_at, updated_at, latest_checkpoint_id FROM sessions WHERE session_id = ?',
    ).get(sessionId);
    if (row === undefined) throw new RuntimeError('STORE_FAILURE', 'Created session could not be read back.');
    return sessionRecord(row);
  }

  async getSession(sessionId: string): Promise<SessionRecord | null> {
    const id = parseInput(IdSchema, 'getSession', sessionId);
    this.#assertOpen();
    const row = this.#sessionRow(id);
    return row === undefined ? null : sessionRecord(row);
  }

  async renameSession(sessionId: string, title: string): Promise<SessionRecord | null> {
    const id = parseInput(IdSchema, 'renameSession', sessionId);
    const trimmed = title.trim();
    if (trimmed.length === 0 || trimmed.length > 200) {
      throw new RuntimeError('INVALID_INPUT', 'Session title must be between 1 and 200 characters.');
    }
    return this.#transaction(() => {
      const existing = this.#db.prepare<[string], SessionRow>(
        'SELECT session_id, cwd, title, created_at, updated_at, latest_checkpoint_id FROM sessions WHERE session_id = ?',
      ).get(id);
      if (existing === undefined) return null;
      const at = this.#now();
      this.#db.prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE session_id = ?').run(trimmed, at, id);
      const updated = this.#db.prepare<[string], SessionRow>(
        'SELECT session_id, cwd, title, created_at, updated_at, latest_checkpoint_id FROM sessions WHERE session_id = ?',
      ).get(id);
      if (updated === undefined) throw new RuntimeError('STORE_FAILURE', 'Renamed session could not be read back.');
      return sessionRecord(updated);
    });
  }

  #assertNotPendingCleanup(id: string): void {
    if (this.#db.prepare('SELECT 1 FROM pending_session_cleanup WHERE session_id = ?').get(id)) {
      throw new RuntimeError('SESSION_BUSY', 'This session identifier still has pending cleanup.');
    }
  }

  pendingSessionCleanups(): string[] {
    this.#assertOpen();
    return this.#db.prepare<[], { session_id: string }>(
      'SELECT session_id FROM pending_session_cleanup WHERE session_id NOT IN (SELECT session_id FROM sessions)',
    ).all().map(row => row.session_id);
  }

  finishSessionCleanup(sessionId: string): void {
    this.#assertOpen();
    this.#db.prepare('DELETE FROM pending_session_cleanup WHERE session_id = ?').run(sessionId);
  }

  async deleteSession(sessionId: string, options: { queueCleanup?: boolean } = {}): Promise<boolean> {
    const id = parseInput(IdSchema, 'deleteSession', sessionId);
    return this.#transaction(() => {
      const existing = this.#db.prepare<[string], { session_id: string }>(
        'SELECT session_id FROM sessions WHERE session_id = ?',
      ).get(id);
      if (existing === undefined) return false;
      const active = this.#db.prepare<[string], { count: number }>(
        "SELECT COUNT(*) AS count FROM runs WHERE session_id = ? AND status IN ('running', 'awaiting_approval')",
      ).get(id);
      if ((active?.count ?? 0) > 0) {
        throw new RuntimeError('SESSION_BUSY', 'Stop the active run before deleting this session.');
      }
      // Remove child lineage pointers referencing this session as source so FK delete succeeds cleanly.
      this.#db.prepare('DELETE FROM session_lineage WHERE source_session_id = ?').run(id);
      const result = this.#db.prepare('DELETE FROM sessions WHERE session_id = ?').run(id);
      if (options.queueCleanup && result.changes > 0) {
        this.#db.prepare('INSERT INTO pending_session_cleanup (session_id) VALUES (?)').run(id);
      }
      return result.changes > 0;
    });
  }

  async getSessionLineage(sessionId: string): Promise<SessionLineage | null> {
    this.#assertOpen();
    const id = parseInput(IdSchema, 'getSessionLineage', sessionId);
    const row = this.#db.prepare<[string], {
      source_session_id: string; source_message_count: number; source_last_seq: number; created_at: number;
    }>('SELECT source_session_id, source_message_count, source_last_seq, created_at FROM session_lineage WHERE session_id = ?').get(id);
    return row === undefined ? null : {
      sourceSessionId: row.source_session_id, sourceMessageCount: row.source_message_count,
      sourceLastSeq: row.source_last_seq, createdAt: row.created_at,
    };
  }

  /** Walk the session_lineage DAG to return the full branch tree containing `sessionId`. */
  async listSessionBranches(sessionId: string): Promise<Array<{
    readonly sessionId: string;
    readonly title: string | null;
    readonly cwd: string;
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly parentSessionId: string | null;
    readonly forkMessageCount: number | null;
    readonly messageCount: number;
    readonly isCurrent: boolean;
  }>> {
    this.#assertOpen();
    const id = parseInput(IdSchema, 'listSessionBranches', sessionId);
    // Traverse parent and child links in one SQLite snapshot. UNION (not
    // UNION ALL) visits each ID once, including when an old lineage cycles.
    // The indexes on both link directions bound the work to this family.
    const rows = this.#db.prepare<[string], {
      sessionId: string; title: string | null; cwd: string; createdAt: number; updatedAt: number;
      parentSessionId: string | null; forkMessageCount: number | null; messageCount: number;
    }>(`
      WITH RECURSIVE family(id) AS (
        SELECT session_id FROM sessions WHERE session_id = ?
        UNION
        SELECT l.source_session_id FROM session_lineage l
        JOIN family f ON f.id = l.session_id
        JOIN sessions p ON p.session_id = l.source_session_id
        UNION
        SELECT l.session_id FROM session_lineage l
        JOIN family f ON f.id = l.source_session_id
        JOIN sessions c ON c.session_id = l.session_id
      )
      SELECT s.session_id AS sessionId, s.title, s.cwd,
             s.created_at AS createdAt, s.updated_at AS updatedAt,
             l.source_session_id AS parentSessionId, l.source_message_count AS forkMessageCount,
             (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.session_id) AS messageCount
      FROM family f
      JOIN sessions s ON s.session_id = f.id
      LEFT JOIN session_lineage l ON l.session_id = s.session_id
      ORDER BY s.created_at, s.rowid
    `).all(id);
    if (!rows.length) throw new RuntimeError('INVALID_INPUT', 'Unknown session.');
    return rows.map(row => ({ ...row, isCurrent: row.sessionId === id }));
  }

  /** Copy a closed snapshot atomically. Historical events cannot restart effects or carry pending approvals. */
  async forkSession(input: ForkSessionInput): Promise<SessionRecord> {
    return this.forkSessionSync(input);
  }

  /** A rewind is a two-stage operation. An unfinished second stage is never
   * retried implicitly, even if another prompt later reused the same id. */
  rewindReceipt(sourceSessionId: string, requestId: string) {
    const source = parseInput(IdSchema, 'rewind.sourceSessionId', sourceSessionId);
    const request = parseInput(IdSchema, 'rewind.requestId', requestId);
    return this.#readTransaction(() => {
      const receipt = this.#db.prepare<[string, string], {
        request_hash: string; branch_id: string | null; admitted: number;
      }>(`SELECT request_hash, branch_id, admitted FROM rewind_receipts
          WHERE source_session_id = ? AND request_id = ?`).get(source, request);
      if (!receipt) return null;
      const branch = receipt.branch_id !== null ? this.#sessionRow(receipt.branch_id) : undefined;
      const run = branch && receipt.admitted === 1
        ? this.#db.prepare<[string, string], RunRow>(
          'SELECT * FROM runs WHERE session_id = ? AND request_id = ?',
        ).get(branch.session_id, request)
        : undefined;
      return {
        requestHash: receipt.request_hash, admitted: receipt.admitted === 1,
        session: branch ? sessionRecord(branch) : null, run: run ? storedRun(run) : null,
      };
    });
  }

  /** This acknowledges admission only. The current run status stays in runs. */
  acknowledgeRewind(sourceSessionId: string, requestId: string, branchId: string): void {
    this.#assertOpen();
    const result = this.#db.prepare(`UPDATE rewind_receipts SET admitted = 1
      WHERE source_session_id = ? AND request_id = ? AND branch_id = ? AND admitted = 0`)
      .run(sourceSessionId, requestId, branchId);
    if (result.changes !== 1) throw new RuntimeError('STORE_FAILURE', 'Could not acknowledge the rewind.');
  }

  /** Synchronous so a host can prepare related local effects before publishing the new session. */
  forkSessionSync(input: ForkSessionInput, rewind?: { readonly requestId: string; readonly requestHash: string }): SessionRecord {
    const parsed = parseInput(ForkSessionSchema, 'forkSession', input);
    return this.#transaction(() => {
      const source = this.#db.prepare<[string], SessionRow>('SELECT * FROM sessions WHERE session_id = ?').get(parsed.sourceSessionId);
      if (source === undefined) throw new RuntimeError('INVALID_INPUT', 'Unknown source session.');
      if (this.#db.prepare<[string], { count: number }>(
        "SELECT COUNT(*) AS count FROM runs WHERE session_id = ? AND status IN ('running', 'awaiting_approval')",
      ).get(parsed.sourceSessionId)?.count !== 0) {
        throw new RuntimeError('SESSION_BUSY', 'Pause or finish the source run before forking.');
      }
      const selected = readForkHistory(this.#db, source.session_id, parsed.messageCount);
      const count = selected.length;
      const at = this.#now();
      const id = parsed.sessionId ?? 'ses_' + randomUUID();
      this.#assertNotPendingCleanup(id);
      const cwd = resolve(parsed.cwd ?? source.cwd);
      const title = parsed.title === undefined ? source.title : parsed.title.trim() || null;
      this.#db.prepare(
        'INSERT INTO sessions (session_id, cwd, title, created_at, updated_at, latest_checkpoint_id) VALUES (?, ?, ?, ?, ?, NULL)',
      ).run(id, cwd, title, at, at);
      const last = this.#db.prepare<[string], { seq: number }>(
        'SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE session_id = ?',
      ).get(parsed.sourceSessionId)?.seq ?? 0;
      this.#db.prepare('INSERT INTO session_lineage VALUES (?, ?, ?, ?, ?)').run(id, source.session_id, count, last, at);
      if (rewind) {
        this.#db.prepare(`INSERT INTO rewind_receipts (source_session_id, request_id, request_hash, branch_id)
          VALUES (?, ?, ?, ?)`).run(source.session_id, rewind.requestId, rewind.requestHash, id);
      }

      const resultAt = this.#db.prepare<[number, string, string], RunRow & { partial: number }>(
        `SELECT r.*, EXISTS(
           SELECT 1 FROM events e WHERE e.session_id = r.session_id AND e.run_id = r.run_id
             AND e.seq > ? AND e.type IN ('message.user','message.assistant','tool.finished')
         ) AS partial FROM runs r WHERE r.session_id = ? AND r.run_id = ?`,
      );
      let previousRun: { id: string; sourceId: string | null; through: number } | null = null;
      const finishRun = (): void => {
        if (!previousRun) return;
        let terminal: RunRecord | null = null;
        if (previousRun.sourceId !== null) {
          const row = resultAt.get(previousRun.through, source.session_id, previousRun.sourceId);
          if (!row) throw new RuntimeError('STORE_FAILURE', 'Fork message has no matching source run.');
          if (!row.partial) {
            const run = storedRun(row);
            if (isTerminalStatus(run.status)) terminal = run;
          }
        }
        this.#appendValidated({
          type: 'run.status', id: 'evt_' + randomUUID(), sessionId: id, runId: previousRun.id, at,
          status: terminal?.status ?? 'interrupted', reason: 'fork_history_snapshot',
          error: terminal?.error ?? null, finishReason: terminal?.finishReason ?? null,
        });
      };
      for (const { event, start, seq } of selected) {
        if (previousRun === null || previousRun.sourceId !== event.runId) {
          finishRun();
          const runId = 'run_' + randomUUID();
          this.#db.prepare(
            "INSERT INTO runs (run_id, session_id, request_id, status, created_at, updated_at, error_json, finish_reason) VALUES (?, ?, ?, 'running', ?, ?, NULL, NULL)",
          ).run(runId, id, 'fork_' + randomUUID(), at, at);
          previousRun = { id: runId, sourceId: event.runId, through: seq };
          this.#appendValidated({ type: 'run.status', id: 'evt_' + randomUUID(), sessionId: id, runId, at,
            status: 'running', reason: 'fork_history_snapshot', error: null, finishReason: null });
        }
        previousRun.through = seq;
        const base = { id: 'evt_' + randomUUID(), sessionId: id, runId: previousRun.id, at: event.at };
        if (event.type === 'message.user') {
          this.#appendValidated({ ...event, ...base, requestId: 'fork_' + randomUUID() });
        } else if (event.type === 'message.assistant') {
          this.#appendValidated({ ...event, ...base });
        } else {
          if (start) this.#appendValidated({ ...start, ...base, id: 'evt_' + randomUUID(), at: start.at, approvalId: null });
          this.#appendValidated({ ...event, ...base });
        }
      }
      finishRun();
      if (source.latest_checkpoint_id !== null) {
        const checkpoint = this.#loadCheckpoint(source.latest_checkpoint_id, source.session_id);
        if (checkpoint.cutIndex <= count) this.#appendValidated({
          type: 'compaction.completed', id: 'evt_' + randomUUID(), sessionId: id, runId: null, at,
          compactionId: 'cmp_' + randomUUID(), checkpoint: { ...checkpoint, sessionId: id, checkpointId: 'checkpoint_' + randomUUID() },
        });
      }
      return { sessionId: id, cwd, title, createdAt: at, updatedAt: at };
    });
  }

  /** Automatic checkout removal must account for all live workspaces. */
  sessionWorkspaces(): string[] {
    this.#assertOpen();
    return this.#db.prepare<[], { cwd: string }>('SELECT DISTINCT cwd FROM sessions').all().map(row => row.cwd);
  }

  /** No transcript, title or branch data leaves the store for a custody check. */
  sessionUsesWorkspace(sessionId: string, cwd: string): boolean {
    this.#assertOpen();
    const row = this.#db.prepare<[string], { cwd: string }>(
      'SELECT cwd FROM sessions WHERE session_id = ?',
    ).get(sessionId);
    if (!row) return false;
    return process.platform === 'win32' || process.platform === 'darwin'
      ? row.cwd.toLowerCase() === cwd.toLowerCase() : row.cwd === cwd;
  }

  async listSessions(options: ListSessionsOptions = {}): Promise<SessionRecord[]> {
    const parsed = parseInput(ListSessionsSchema, 'listSessions', options);
    this.#assertOpen();
    const q = parsed.query?.trim();
    if (q) {
      const pattern = `%${q.replace(/[%_\\]/g, ch => `\\${ch}`)}%`;
      const rows = this.#db.prepare<[string, string, number, number], SessionRow>(
        `SELECT session_id, cwd, title, created_at, updated_at, latest_checkpoint_id
         FROM sessions
         WHERE COALESCE(title, '') LIKE ? ESCAPE '\\' OR cwd LIKE ? ESCAPE '\\'
         ORDER BY updated_at DESC, created_at DESC, session_id ASC
         LIMIT ? OFFSET ?`,
      ).all(pattern, pattern, parsed.limit, parsed.offset);
      return rows.map(sessionRecord);
    }
    const rows = this.#db.prepare<[number, number], SessionRow>(
      'SELECT session_id, cwd, title, created_at, updated_at, latest_checkpoint_id FROM sessions ORDER BY updated_at DESC, created_at DESC, session_id ASC LIMIT ? OFFSET ?',
    ).all(parsed.limit, parsed.offset);
    return rows.map(sessionRecord);
  }

  async loadSession(sessionId: string): Promise<SessionSnapshot> {
    const id = parseInput(IdSchema, 'loadSession', sessionId);
    return this.#readTransaction(() => {
      const session = this.#sessionRow(id);
      if (session === undefined) throw new RuntimeError('INVALID_INPUT', 'Unknown session.');
      const rows = this.#db.prepare<[string], MessageRow>(
        'SELECT payload_json FROM messages WHERE session_id = ? ORDER BY position ASC',
      ).all(id);
      return this.#snapshot(session, rows);
    });
  }

  /** One read snapshot for the HTTP cursor, messages, run links and pending decisions.
   * Runtime reads above avoid the journal join and never receive UI metadata. */
  sessionProjection(sessionId: string) {
    const id = parseInput(IdSchema, 'sessionProjection', sessionId);
    return this.#readTransaction(() => {
      const session = this.#sessionRow(id);
      if (!session) return null;
      const rows = this.#db.prepare<[string], MessageRow & { run_id: string | null; event_seq: number | null }>(
        `SELECT m.payload_json, r.run_id, e.seq AS event_seq FROM messages m
         LEFT JOIN events e ON e.event_id = m.event_id AND e.session_id = m.session_id
         LEFT JOIN runs r ON r.run_id = e.run_id AND r.session_id = m.session_id
         WHERE m.session_id = ? ORDER BY m.position`,
      ).all(id);
      const snapshot = this.#snapshot(session, rows);
      // The existing journal join gives a lower bound on the active turn.
      // Missing legacy links cannot prove which deltas are still uncommitted.
      const after = rows.at(-1)?.event_seq;
      const partialAssistant = snapshot.activeRun && after !== null
        ? this.#assistantPrefix(id, snapshot.activeRun.runId, after ?? 0)
        : undefined;
      const providerWarning = snapshot.activeRun ? undefined : this.#providerWarning(id);
      return {
        session: sessionRecord(session),
        lastSeq: this.#lastEventSeq(id),
        snapshot,
        ...(partialAssistant ? { partialAssistant } : {}),
        ...(providerWarning ? { providerWarning } : {}),
        messageRunIds: rows.map(row => row.run_id),
        approvals: this.#pendingApprovals(id),
      };
    });
  }

  #providerWarning(sessionId: string): ProviderWarning | undefined {
    // Read with the projection cursor. A skip before compaction.started (no
    // history, hook refusal, etc.) did not replace an uncertain model call.
    const row = this.#db.prepare<[string], EventRow>(
      `SELECT * FROM events WHERE session_id = ? AND (
          type IN ('run.status', 'compaction.started', 'compaction.completed', 'compaction.failed', 'compaction.cancelled')
          OR (type = 'compaction.skipped' AND json_extract(payload_json, '$.reason') IN ('empty_summary', 'no_shrink'))
       ) ORDER BY seq DESC LIMIT 1`,
    ).get(sessionId);
    if (!row || row.type === 'compaction.completed' || row.type === 'compaction.skipped') return;
    const event = storedEvent(row.payload_json);
    if (event.sessionId !== sessionId || event.runId !== row.run_id || event.id !== row.event_id || event.type !== row.type) {
      throw new RuntimeError('STORE_FAILURE', 'Provider warning journal identity mismatch.');
    }
    if (event.type === 'run.status') {
      if (event.reason === 'fork_history_snapshot' || event.runId === null) return;
      const link = { seq: row.seq, runId: event.runId, compactionId: null };
      if (event.status === 'cancelled' || event.status === 'interrupted') return { ...link, reason: event.status };
      if (event.status === 'failed' && event.error?.details?.['providerOutcome'] === 'unknown') return link;
    } else if (event.type === 'compaction.failed' && event.error.details?.['providerOutcome'] === 'unknown') {
      const link = { seq: row.seq, runId: null, compactionId: event.compactionId };
      return event.error.code === 'interrupted' ? { ...link, reason: 'interrupted' } : link;
    } else if (event.type === 'compaction.cancelled' || event.type === 'compaction.started') {
      // An unfinished start is only exposed when the service has no live
      // compaction. A restart cannot prove that no request reached the model.
      return { seq: row.seq, runId: null, compactionId: event.compactionId,
        reason: event.type === 'compaction.cancelled' ? 'cancelled' : 'interrupted' };
    }
  }

  #assistantPrefix(sessionId: string, runId: string, afterSeq: number) {
    const content: string[] = [];
    const reasoning: string[] = [];
    const rows = this.#db.prepare<[string, string, number], { payload_json: string }>(
      `SELECT payload_json FROM events WHERE session_id = ? AND run_id = ?
       AND seq > ? AND type = 'assistant.delta' ORDER BY seq`,
    ).iterate(sessionId, runId, afterSeq);
    for (const row of rows) {
      const delta = storedEvent(row.payload_json);
      if (delta.type !== 'assistant.delta' || delta.sessionId !== sessionId || delta.runId !== runId) {
        throw new RuntimeError('STORE_FAILURE', 'Stored assistant stream has an invalid owner.');
      }
      (delta.channel === 'content' ? content : reasoning).push(delta.text);
    }
    if (!content.length && !reasoning.length) return undefined;
    return { runId, content: content.join(''), reasoning: reasoning.join('') };
  }

  #sessionRow(id: string): SessionRow | undefined {
    return this.#db.prepare<[string], SessionRow>(
      'SELECT session_id, cwd, title, created_at, updated_at, latest_checkpoint_id FROM sessions WHERE session_id = ?',
    ).get(id);
  }

  /** Active-run checks and restore cursors do not require decoding chat history. */
  sessionStatus(sessionId: string) {
    const id = parseInput(IdSchema, 'sessionStatus', sessionId);
    return this.#readTransaction(() => {
      const session = this.#sessionRow(id);
      if (!session) return null;
      return { session: sessionRecord(session), activeRun: this.#activeRun(id), lastSeq: this.#lastEventSeq(id) };
    });
  }

  #snapshot(session: SessionRow, rows: readonly MessageRow[]): SessionSnapshot {
    const messages = rows.map(storedMessage);
    const checkpoint = session.latest_checkpoint_id === null
      ? null : this.#loadCheckpoint(session.latest_checkpoint_id, session.session_id);
    return { sessionId: session.session_id, messages, checkpoint, activeRun: this.#activeRun(session.session_id) };
  }

  #activeRun(sessionId: string): RunRecord | null {
    const active = this.#db.prepare<[string], RunRow>(
      "SELECT run_id, session_id, request_id, status, created_at, updated_at, error_json, finish_reason FROM runs WHERE session_id = ? AND status IN ('running', 'awaiting_approval') ORDER BY created_at ASC, run_id ASC LIMIT 1",
    ).get(sessionId);
    return active === undefined ? null : storedRun(active);
  }

  /** Read only the first user event of matching runs. A later correction
   * can reuse a request ID and cannot establish the origin of that run. */
  *automationRequestIds(sessionId: string, prefix: string, label: string): Iterable<string> {
    this.#assertOpen();
    const rows = this.#db.prepare<[string, string, string], {
      request_id: string; run_id: string; event_id: string; payload_json: string;
    }>(`
      SELECT r.request_id, r.run_id, e.event_id, e.payload_json
      FROM runs r JOIN events e ON e.event_id = (
        SELECT u.event_id FROM events u INDEXED BY events_run_id
        WHERE u.run_id = r.run_id AND u.session_id = r.session_id AND u.type = 'message.user'
        ORDER BY u.seq LIMIT 1
      )
      WHERE r.session_id = ? AND r.request_id >= ? AND r.request_id < ?
    `).iterate(sessionId, prefix, prefix + '\uffff');
    for (const row of rows) {
      const first = storedEvent(row.payload_json);
      if (first.type !== 'message.user' || first.id !== row.event_id ||
          first.sessionId !== sessionId || first.runId !== row.run_id) {
        throw new RuntimeError('STORE_FAILURE', 'Automation journal identity mismatch.');
      }
      if (first.requestId === row.request_id && first.message.origin?.kind === 'automation' &&
          first.message.origin.label === label) yield row.request_id;
    }
  }

  async reserveRun(input: ReserveRunInput): Promise<ReserveRunResult> {
    const parsed = parseInput(ReserveRunSchema, 'reserveRun', input);
    try {
      return this.#transaction(() => {
        const existing = this.#db.prepare<[string, string], RunRow>(
          'SELECT run_id, session_id, request_id, status, created_at, updated_at, error_json, finish_reason FROM runs WHERE session_id = ? AND request_id = ?',
        ).get(parsed.sessionId, parsed.requestId);
        if (existing !== undefined) return { kind: 'existing', run: storedRun(existing) };
        const session = this.#db.prepare<[string], { session_id: string }>(
          'SELECT session_id FROM sessions WHERE session_id = ?',
        ).get(parsed.sessionId);
        if (session === undefined) throw new RuntimeError('INVALID_INPUT', 'Unknown session.');
        const active = this.#db.prepare<[string], RunRow>(
          "SELECT run_id, session_id, request_id, status, created_at, updated_at, error_json, finish_reason FROM runs WHERE session_id = ? AND status IN ('running', 'awaiting_approval') ORDER BY created_at ASC, run_id ASC LIMIT 1",
        ).get(parsed.sessionId);
        if (active !== undefined) return { kind: 'busy', activeRun: storedRun(active) };
        this.#db.prepare(
          'INSERT INTO runs (run_id, session_id, request_id, status, created_at, updated_at, error_json, finish_reason) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)',
        ).run(parsed.runId, parsed.sessionId, parsed.requestId, 'running', parsed.at, parsed.at);
        const created = this.#db.prepare<[string], RunRow>(
          'SELECT run_id, session_id, request_id, status, created_at, updated_at, error_json, finish_reason FROM runs WHERE run_id = ?',
        ).get(parsed.runId);
        if (created === undefined) throw new RuntimeError('STORE_FAILURE', 'Reserved run could not be read back.');
        return { kind: 'created', run: storedRun(created) };
      });
    } catch (error) {
      if (sqliteCode(error) === 'SQLITE_CONSTRAINT' || sqliteCode(error) === 'SQLITE_CONSTRAINT_UNIQUE') {
        const existing = this.#db.prepare<[string, string], RunRow>(
          'SELECT run_id, session_id, request_id, status, created_at, updated_at, error_json, finish_reason FROM runs WHERE session_id = ? AND request_id = ?',
        ).get(parsed.sessionId, parsed.requestId);
        if (existing !== undefined) return { kind: 'existing', run: storedRun(existing) };
        const active = this.#db.prepare<[string], RunRow>(
          "SELECT run_id, session_id, request_id, status, created_at, updated_at, error_json, finish_reason FROM runs WHERE session_id = ? AND status IN ('running', 'awaiting_approval') ORDER BY created_at ASC, run_id ASC LIMIT 1",
        ).get(parsed.sessionId);
        if (active !== undefined) return { kind: 'busy', activeRun: storedRun(active) };
      }
      throw storeFailure(error);
    }
  }

  /** A replay can be acknowledged even while a different operation is active
   * or when credentials for creating a new runtime are no longer available. */
  manualCompactionId(sessionId: string, requestId: string): string | null {
    this.#assertOpen();
    return this.#db.prepare<[string, string], { compaction_id: string }>(
      'SELECT compaction_id FROM manual_compaction_requests WHERE session_id = ? AND request_id = ?',
    ).get(sessionId, requestId)?.compaction_id ?? null;
  }

  async reserveCompaction(input: ReserveCompactionInput): Promise<ReserveCompactionResult> {
    const { sessionId, requestId, compactionId, at } = parseInput(ReserveCompactionSchema, 'reserveCompaction', input);
    try {
      return this.#transaction(() => {
        const prior = this.#db.prepare<[string, string], { compaction_id: string; terminal_event_id: string | null }>(
          'SELECT compaction_id, terminal_event_id FROM manual_compaction_requests WHERE session_id = ? AND request_id = ?',
        ).get(sessionId, requestId);
        if (prior) {
          if (!prior.terminal_event_id) return { kind: 'busy', compactionId: prior.compaction_id };
          const row = this.#db.prepare<[string], EventRow>('SELECT * FROM events WHERE event_id = ?').get(prior.terminal_event_id);
          return { kind: 'existing', outcome: compactionOutcome(sessionId, prior.compaction_id, prior.terminal_event_id, row) };
        }
        if (this.#activeRun(sessionId)) {
          throw new RuntimeError('COMPACTION_BUSY', 'Session became busy before compaction was reserved.');
        }
        const pending = this.#db.prepare<[string], { compaction_id: string }>(
          'SELECT compaction_id FROM manual_compaction_requests WHERE session_id = ? AND terminal_event_id IS NULL',
        ).get(sessionId);
        if (pending) return { kind: 'busy', compactionId: pending.compaction_id };
        this.#db.prepare(
          'INSERT INTO manual_compaction_requests (session_id, request_id, compaction_id, created_at) VALUES (?, ?, ?, ?)',
        ).run(sessionId, requestId, compactionId, at);
        return { kind: 'created' };
      });
    } catch (error) {
      throw storeFailure(error);
    }
  }

  async appendEvent(event: RuntimeEvent): Promise<StoredRuntimeEvent> {
    const parsed = parseRuntimeEvent(event);
    try {
      return this.#transaction(() => this.#appendValidated(parsed));
    } catch (error) {
      throw storeFailure(error);
    }
  }

  #appendValidated(event: RuntimeEvent): StoredRuntimeEvent {
    const payload = canonicalJson(event);
    const existing = this.#journal.event.get(event.id);
    if (existing !== undefined) {
      if (existing.session_id !== event.sessionId || existing.payload_json !== payload) {
        throw new RuntimeError('STORE_FAILURE', 'Duplicate event id with different content.');
      }
      return { event, seq: existing.seq };
    }
    const cursor = this.#journal.cursor.get(event.sessionId);
    if (!cursor) throw new RuntimeError('INVALID_INPUT', 'Unknown session for runtime event.');
    const seq = cursor.next_seq;
    this.#journal.insert.run(event.id, event.sessionId, event.runId, seq, event.type, event.at, payload);
    this.#project(event);
    return { event, seq };
  }

  #project(event: RuntimeEvent): void {
    this.#journal.touchSession.run(event.at, event.sessionId);
    const run = event.runId === null ? undefined : this.#journal.run.get(event.runId);
    if (event.runId !== null) {
      if (!run) throw new RuntimeError('INVALID_INPUT', 'Unknown run for runtime event.');
      if (run.session_id !== event.sessionId) {
        throw new RuntimeError('STORE_FAILURE', 'Runtime event session does not match the stored run.');
      }
    }
    if ('compactionId' in event) {
      // Legacy, automatic and fork snapshots have no manual reservation.
      const manual = this.#journal.manualCompaction.get(event.compactionId);
      if (manual) {
        if (manual.session_id !== event.sessionId || event.runId !== null || manual.terminal_event_id !== null
          || (event.type === 'compaction.started' && event.trigger !== 'manual')) {
          throw new RuntimeError('STORE_FAILURE', 'Manual compaction is already settled or has a different owner.');
        }
        if (event.type !== 'compaction.started') this.#journal.settleCompaction.run(event.id, event.compactionId);
      }
    }
    switch (event.type) {
      case 'run.status':
        if (!run || event.runId === null) throw new RuntimeError('INVALID_INPUT', 'Run status events require a run id.');
        this.#applyRunStatus(event, event.runId, run.status);
        return;
      case 'message.user':
        this.#appendMessage(event.sessionId, event.message, event.id);
        this.#journal.setTitle.run(
          [...((event.message.origin?.label ?? event.message.content).trim().split(/\r?\n/u)[0] ?? '')].slice(0, 60).join(''),
          event.sessionId,
        );
        break;
      case 'message.assistant':
      case 'tool.finished':
        this.#appendMessage(event.sessionId, event.message, event.id);
        break;
      case 'approval.requested':
        this.#applyApprovalRequested(event);
        break;
      case 'approval.resolved':
        this.#applyApprovalResolved(event);
        break;
      case 'compaction.completed':
        this.#applyCheckpoint(event);
        break;
      default:
        break;
    }
    if (event.runId !== null) this.#journal.touchRun.run(event.at, event.runId);
  }

  #applyRunStatus(event: Extract<RuntimeEvent, { type: 'run.status' }>, runId: string, status: string): void {
    const current = RunStatusSchema.safeParse(status);
    if (!current.success) throw new RuntimeError('STORE_FAILURE', 'Stored run status failed runtime validation.');
    if (isTerminalStatus(current.data)) {
      if (current.data !== event.status) {
        throw new RuntimeError('STORE_FAILURE', 'A terminal run cannot be updated with a different status.');
      }
      // Terminal evidence is immutable; a repeated terminal event only refreshes liveness.
      this.#journal.touchRun.run(event.at, runId);
      return;
    }
    this.#journal.setStatus.run(
      event.status,
      event.at,
      event.error === null ? null : canonicalJson(event.error),
      event.finishReason,
      runId,
    );
  }

  #appendMessage(sessionId: string, message: HistoryMessage, eventId: string): void {
    this.#journal.appendMessage.run(sessionId, sessionId, message.role, canonicalJson(message), eventId);
  }

  #applyApprovalRequested(event: Extract<RuntimeEvent, { type: 'approval.requested' }>): void {
    const runId = event.runId;
    if (runId === null) throw new RuntimeError('INVALID_INPUT', 'Approval requests require a run id.');
    try {
      this.#db.prepare(
        'INSERT INTO approvals (approval_id, run_id, session_id, tool_call_id, tool_name, input_json, created_at, decision, resolved_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)',
      ).run(event.approvalId, runId, event.sessionId, event.toolCallId, event.toolName, canonicalJson(event.input), event.at);
    } catch (error) {
      if (sqliteCode(error) === 'SQLITE_CONSTRAINT' || sqliteCode(error) === 'SQLITE_CONSTRAINT_UNIQUE' || sqliteCode(error) === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
        throw new RuntimeError('STORE_FAILURE', 'Approval id or run/tool-call pair was already recorded.');
      }
      throw storeFailure(error);
    }
  }

  #applyApprovalResolved(event: Extract<RuntimeEvent, { type: 'approval.resolved' }>): void {
    const row = this.#db.prepare<[string], ApprovalRow>(
      'SELECT approval_id, run_id, session_id, tool_call_id, tool_name, input_json, created_at, decision, resolved_at, reason FROM approvals WHERE approval_id = ?',
    ).get(event.approvalId);
    if (row === undefined) throw new RuntimeError('INVALID_INPUT', 'Unknown approval for resolution.');
    if (row.session_id !== event.sessionId || row.run_id !== event.runId) {
      throw new RuntimeError('STORE_FAILURE', 'Approval resolution does not match the stored approval run or session.');
    }
    if (row.decision !== null) {
      const prior = ApprovalDecisionSchema.safeParse(row.decision);
      if (!prior.success) throw new RuntimeError('STORE_FAILURE', 'Stored approval decision failed runtime validation.');
      if (prior.data !== event.decision) {
        throw new RuntimeError('STORE_FAILURE', 'Approval is already resolved with a different decision.');
      }
    }
    this.#db.prepare(
      'UPDATE approvals SET decision = ?, resolved_at = MAX(COALESCE(resolved_at, 0), ?), reason = ? WHERE approval_id = ?',
    ).run(event.decision, event.at, event.reason, event.approvalId);
  }

  #applyCheckpoint(event: Extract<RuntimeEvent, { type: 'compaction.completed' }>): void {
    const checkpoint = event.checkpoint;
    if (checkpoint.sessionId !== event.sessionId) {
      throw new RuntimeError('INVALID_INPUT', 'Checkpoint session does not match the event session.');
    }
    const countRow = this.#db.prepare<[string], { message_count: number }>(
      'SELECT COUNT(*) AS message_count FROM messages WHERE session_id = ?',
    ).get(event.sessionId);
    const messageCount = countRow?.message_count ?? 0;
    if (checkpoint.cutIndex > messageCount) {
      throw new RuntimeError('INVALID_INPUT', 'Checkpoint cut index exceeds durable history.');
    }
    const session = this.#db.prepare<[string], SessionRow>(
      'SELECT session_id, cwd, title, created_at, updated_at, latest_checkpoint_id FROM sessions WHERE session_id = ?',
    ).get(event.sessionId);
    if (session === undefined) throw new RuntimeError('INVALID_INPUT', 'Unknown session for checkpoint.');
    if (session.latest_checkpoint_id !== null) {
      const previous = this.#loadCheckpoint(session.latest_checkpoint_id, session.session_id);
      if (checkpoint.cutIndex < previous.cutIndex) {
        throw new RuntimeError('STORE_FAILURE', 'Checkpoint cut index would move backwards.');
      }
    }
    try {
      this.#db.prepare(
        'INSERT INTO checkpoints (checkpoint_id, session_id, summary, cut_index, covered_messages, created_at, estimated_tokens_before, estimated_tokens_after) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        checkpoint.checkpointId,
        checkpoint.sessionId,
        checkpoint.summary,
        checkpoint.cutIndex,
        checkpoint.coveredMessages,
        checkpoint.createdAt,
        checkpoint.estimatedTokensBefore,
        checkpoint.estimatedTokensAfter,
      );
    } catch (error) {
      if (sqliteCode(error) === 'SQLITE_CONSTRAINT' || sqliteCode(error) === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
        throw new RuntimeError('STORE_FAILURE', 'Checkpoint id was already recorded.');
      }
      throw storeFailure(error);
    }
    this.#db.prepare(
      'UPDATE sessions SET latest_checkpoint_id = ? WHERE session_id = ?',
    ).run(checkpoint.checkpointId, event.sessionId);
  }

  #loadCheckpoint(checkpointId: string, sessionId: string): CompactionCheckpoint {
    const row = this.#db.prepare<[string, string], CheckpointRow>(
      'SELECT checkpoint_id, session_id, summary, cut_index, covered_messages, created_at, estimated_tokens_before, estimated_tokens_after FROM checkpoints WHERE checkpoint_id = ? AND session_id = ?',
    ).get(checkpointId, sessionId);
    if (row === undefined) throw new RuntimeError('STORE_FAILURE', 'Session references a missing checkpoint.');
    return parseCheckpoint({
      checkpointId: row.checkpoint_id,
      sessionId: row.session_id,
      summary: row.summary,
      cutIndex: row.cut_index,
      coveredMessages: row.covered_messages,
      createdAt: row.created_at,
      estimatedTokensBefore: row.estimated_tokens_before,
      estimatedTokensAfter: row.estimated_tokens_after,
    });
  }

  /** A run reservation survives a crash before the initial message. Check the
   * first user event and its durable projection, never a later correction with
   * the same request ID. No transcript or prompt bytes leave the database. */
  messageReceipt(sessionId: string, requestId: string) {
    this.#assertOpen();
    const row = this.#db.prepare<[string, string], { run_id: string; recorded: number | null }>(`
      SELECT r.run_id, m.event_id IS NOT NULL AND json_extract(e.payload_json, '$.requestId') = r.request_id AS recorded
      FROM runs r LEFT JOIN events e ON e.event_id = (
        SELECT u.event_id FROM events u INDEXED BY events_run_id
        WHERE u.run_id = r.run_id AND u.session_id = r.session_id AND u.type = 'message.user'
        ORDER BY u.seq LIMIT 1
      )
      LEFT JOIN messages m ON m.event_id = e.event_id AND m.session_id = r.session_id AND m.role = 'user'
      WHERE r.session_id = ? AND r.request_id = ?
    `).get(parseInput(IdSchema, 'message.sessionId', sessionId), parseInput(IdSchema, 'message.requestId', requestId));
    return row ? { runId: row.run_id, recorded: row.recorded === 1 } : null;
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const id = parseInput(IdSchema, 'getRun', runId);
    this.#assertOpen();
    const row = this.#db.prepare<[string], RunRow>(
      'SELECT run_id, session_id, request_id, status, created_at, updated_at, error_json, finish_reason FROM runs WHERE run_id = ?',
    ).get(id);
    return row === undefined ? null : storedRun(row);
  }

  async getRunOutcome(runId: string): Promise<RunOutcome | null> {
    const id = parseInput(IdSchema, 'getRunOutcome', runId);
    this.#assertOpen();
    const row = this.#db.prepare<[string], RunRow>(
      'SELECT run_id, session_id, request_id, status, created_at, updated_at, error_json, finish_reason FROM runs WHERE run_id = ?',
    ).get(id);
    if (row === undefined) return null;
    const run = storedRun(row);
    return {
      runId: run.runId,
      sessionId: run.sessionId,
      status: run.status,
      error: run.error,
      finishReason: run.finishReason ?? null,
    };
  }

  /** One statement, three indexed lookups. Never deserialize old history for the diagnostic observer. */
  diagnosticAnchor(sessionId: string) {
    this.#assertOpen();
    return this.#db.prepare<[string, string, string], { cursor: number; position: number | null; checkpoint: string | null }>(`
      SELECT (SELECT COALESCE(MAX(seq),0) FROM events WHERE session_id=?) AS cursor,
             (SELECT MAX(position) FROM messages WHERE session_id=?) AS position,
             latest_checkpoint_id AS checkpoint FROM sessions WHERE session_id=?
    `).get(sessionId, sessionId, sessionId);
  }

  async lastEventSeq(sessionId: string): Promise<number> {
    const id = parseInput(IdSchema, 'lastEventSeq', sessionId);
    this.#assertOpen();
    return this.#lastEventSeq(id);
  }

  #lastEventSeq(id: string): number {
    const row = this.#db.prepare<[string], { seq: number }>(
      'SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE session_id = ?',
    ).get(id);
    if (row === undefined) throw new RuntimeError('STORE_FAILURE', 'Could not read session cursor.');
    return row.seq;
  }

  async listEvents(options: ListEventsOptions): Promise<StoredRuntimeEvent[]> {
    const parsed = parseInput(ListEventsSchema, 'listEvents', options);
    this.#assertOpen();
    const exclude = parsed.excludeTypes ?? [];
    const scope = parsed.runId === undefined ? '' : ' AND run_id = ?';
    const exclusions = exclude.length ? ' AND type NOT IN (' + exclude.map(() => '?').join(', ') + ')' : '';
    const rows = this.#db.prepare<unknown[], EventRow>(
      'SELECT event_id, session_id, run_id, seq, type, at, payload_json FROM events' +
      ' WHERE session_id = ? AND seq > ?' + scope + exclusions + ' ORDER BY seq ASC LIMIT ?',
    ).all(parsed.sessionId, parsed.afterSeq, ...(parsed.runId === undefined ? [] : [parsed.runId]), ...exclude, parsed.limit);
    return rows.map(row => ({ event: storedEvent(row.payload_json), seq: row.seq }));
  }

  /** Join only authenticated, same-session compaction references from the read-side index. */
  linkedCompactions(sessionId: string, links: ReadonlyMap<number, string>): StoredRuntimeEvent[] {
    this.#assertOpen();
    const result: StoredRuntimeEvent[] = [];
    if (!links.size) return result;
    const statement = this.#db.prepare<[string, number], EventRow>(
      "SELECT * FROM events WHERE session_id=? AND seq=? AND run_id IS NULL AND type LIKE 'compaction.%'");
    for (const [seq, expectedId] of links) {
      const row = statement.get(sessionId, seq);
      if (!row) continue;
      const event = storedEvent(row.payload_json);
      if ('compactionId' in event && event.compactionId === expectedId) result.push({ seq, event });
    }
    return result;
  }

  async listPendingApprovals(sessionId?: string): Promise<ApprovalRequest[]> {
    const id = sessionId === undefined ? null : parseInput(IdSchema, 'listPendingApprovals', sessionId);
    this.#assertOpen();
    return this.#pendingApprovals(id);
  }

  #pendingApprovals(id: string | null): ApprovalRequest[] {
    const rows = id === null
      ? this.#db.prepare<[], ApprovalRow>(
        'SELECT approval_id, run_id, session_id, tool_call_id, tool_name, input_json, created_at, decision, resolved_at, reason FROM approvals WHERE decision IS NULL ORDER BY created_at ASC, approval_id ASC',
      ).all()
      : this.#db.prepare<[string], ApprovalRow>(
        'SELECT approval_id, run_id, session_id, tool_call_id, tool_name, input_json, created_at, decision, resolved_at, reason FROM approvals WHERE decision IS NULL AND session_id = ? ORDER BY created_at ASC, approval_id ASC',
      ).all(id);
    return rows.map(row => ({
      approvalId: row.approval_id,
      runId: row.run_id,
      sessionId: row.session_id,
      toolCallId: row.tool_call_id,
      toolName: row.tool_name,
      input: parseJsonValue(row.input_json),
      createdAt: row.created_at,
    }));
  }

  /**
   * Startup recovery. Marks unfinished runs interrupted, closes assistant tool
   * calls that never received a result, and expires pending approvals. The work
   * is one transaction: a failure leaves the previous state untouched. Calling
   * it again is a no-op that returns empty lists.
   */
  async recover(): Promise<RecoveryReport> {
    try {
      const committed: string[] = [];
      const result = this.#transaction(() => this.#recoverInTransaction(committed));
      for (const id of committed) this.#recovered.push(id);
      return result;
    } catch (error) {
      throw storeFailure(error);
    }
  }

  /** Called by the composition root after recovery commits. Only references
   * to compensation records are buffered, never original stream content. */
  takeRecoveredEvents(read = true): StoredRuntimeEvent[] {
    const ids = this.#recovered.splice(0);
    if (!read || !ids.length) return [];
    const statement = this.#db.prepare<[string], EventRow>('SELECT * FROM events WHERE event_id = ?');
    return ids.flatMap(id => {
      const row = statement.get(id);
      return row ? [{ event: storedEvent(row.payload_json), seq: row.seq }] : [];
    });
  }

  #recoverInTransaction(committed: string[]): RecoveryReport {
    const interruptedRuns: string[] = [];
    const closedToolCalls: string[] = [];
    const expiredApprovals: string[] = [];
    // A crash can occur either side of provider dispatch. Preserve the key,
    // report uncertainty once and never infer that a missing result is free.
    const unfinishedCompactions = this.#db.prepare<[], { session_id: string; compaction_id: string; created_at: number }>(
      `SELECT session_id, compaction_id, created_at FROM manual_compaction_requests
       WHERE terminal_event_id IS NULL ORDER BY created_at, compaction_id`,
    ).all();
    for (const item of unfinishedCompactions) {
      const message = '上次手动压缩未取得终态，未自动重发。请先核对用量，再决定是否重新压缩。';
      committed.push(this.#appendValidated(parseRuntimeEvent({
        type: 'compaction.failed', id: 'evt_' + randomUUID(), at: Math.max(this.#now(), item.created_at),
        sessionId: item.session_id, runId: null, compactionId: item.compaction_id, reason: message,
        error: { code: 'interrupted', message, status: null, details: { providerOutcome: 'unknown' } },
      })).event.id);
    }
    const unfinished = this.#db.prepare<[], RunRow>(
      "SELECT run_id, session_id, request_id, status, created_at, updated_at, error_json, finish_reason FROM runs WHERE status IN ('running', 'awaiting_approval') ORDER BY created_at ASC, run_id ASC",
    ).all();
    for (const run of unfinished) {
      const closed = this.#closeIncompleteToolCalls(run, committed);
      closedToolCalls.push(...closed);
      const statusEvent: RuntimeEvent = {
        type: 'run.status',
        id: 'evt_' + randomUUID(),
        at: Math.max(this.#now(), run.updated_at),
        sessionId: run.session_id,
        runId: run.run_id,
        status: 'interrupted',
        reason: 'recovered_after_restart',
        error: {
          code: 'interrupted',
          message: 'Run was interrupted by a server restart.',
          status: null,
          details: null,
        },
        finishReason: null,
      };
      committed.push(this.#appendValidated(parseRuntimeEvent(statusEvent)).event.id);
      interruptedRuns.push(run.run_id);
    }
    const pending = this.#db.prepare<[], ApprovalRow>(
      'SELECT approval_id, run_id, session_id, tool_call_id, tool_name, input_json, created_at, decision, resolved_at, reason FROM approvals WHERE decision IS NULL ORDER BY created_at ASC, approval_id ASC',
    ).all();
    for (const approval of pending) {
      const resolved: RuntimeEvent = {
        type: 'approval.resolved',
        id: 'evt_' + randomUUID(),
        at: Math.max(this.#now(), approval.created_at),
        sessionId: approval.session_id,
        runId: approval.run_id,
        approvalId: approval.approval_id,
        decision: 'cancelled',
        reason: 'expired_after_restart',
      };
      committed.push(this.#appendValidated(parseRuntimeEvent(resolved)).event.id);
      expiredApprovals.push(approval.approval_id);
    }
    // Accepted steering survives a crash even when the active tool group never reached its safe boundary.
    // Recovery above has closed that group; applying these messages never starts a new execution.
    const steering = this.#db.prepare<[], EventRow>(
      "SELECT * FROM events WHERE type = 'steering.queued' ORDER BY session_id, seq",
    ).all();
    if (!steering.length) return { interruptedRuns, closedToolCalls, expiredApprovals };
    const candidates = this.#db.prepare<[string, string | null, number, string], EventRow>(
      `SELECT * FROM events WHERE session_id = ? AND run_id IS ? AND seq > ? AND type = 'message.user'
       AND json_extract(payload_json, '$.requestId') = ? ORDER BY seq`,
    );
    for (const row of steering) {
      const event = storedEvent(row.payload_json);
      if (event.type !== 'steering.queued' || event.sessionId !== row.session_id || event.runId !== row.run_id ||
          event.id !== row.event_id) throw new RuntimeError('STORE_FAILURE', 'Steering journal identity mismatch.');
      // A primary prompt and a correction may share a request ID. Even
      // when the correction was queued first, only its own body settles it.
      let applied = false;
      for (const candidate of candidates.iterate(event.sessionId, event.runId, row.seq, event.requestId)) {
        const later = storedEvent(candidate.payload_json);
        if (later.type !== 'message.user' || later.sessionId !== event.sessionId || later.runId !== event.runId ||
            later.id !== candidate.event_id) throw new RuntimeError('STORE_FAILURE', 'Steering application identity mismatch.');
        if (canonicalJson(later.message) === canonicalJson(event.message)) {
          applied = true;
          break;
        }
      }
      if (!applied) committed.push(this.#appendValidated({
        type: 'message.user', id: 'evt_' + randomUUID(), at: Math.max(this.#now(), event.at),
        sessionId: event.sessionId, runId: event.runId, requestId: event.requestId, message: event.message,
      }).event.id);
    }
    return { interruptedRuns, closedToolCalls, expiredApprovals };
  }

  #closeIncompleteToolCalls(run: RunRow, committed: string[]): string[] {
    // A rejected duplicate proposal can be persisted before its error
    // receipt. Only consume a preceding proposal from this very run.
    const rows = this.#db.prepare<[string, string], MessageRow>(
      `SELECT m.payload_json FROM events e JOIN messages m
         ON m.event_id = e.event_id AND m.session_id = e.session_id
       WHERE e.run_id = ? AND e.session_id = ? AND m.role IN ('assistant', 'tool')
       ORDER BY m.position ASC`,
    ).all(run.run_id, run.session_id);
    type Proposal = { toolCallId: string; toolName: string };
    const missing = new Set<Proposal>();
    const pending = new Map<string, Proposal[]>();
    for (const row of rows) {
      const message = storedMessage(row);
      if (message.role === 'assistant') {
        for (const call of message.toolCalls) {
          const proposal = { toolCallId: call.id, toolName: call.name };
          const queue = pending.get(call.id) ?? [];
          queue.push(proposal);
          pending.set(call.id, queue);
          missing.add(proposal);
        }
      } else if (message.role === 'tool') {
        const proposal = pending.get(message.toolCallId)?.shift();
        if (proposal) missing.delete(proposal);
      }
    }
    const closedIds: string[] = [];
    for (const call of missing) {
      const event: RuntimeEvent = {
        type: 'tool.finished',
        id: 'evt_' + randomUUID(),
        at: Math.max(this.#now(), run.updated_at),
        sessionId: run.session_id,
        runId: run.run_id,
        toolName: call.toolName,
        message: {
          role: 'tool',
          toolCallId: call.toolCallId,
          content: 'Tool result was not recorded before the server restarted. The call was closed without replaying it.',
          isError: true,
        },
      };
      committed.push(this.#appendValidated(parseRuntimeEvent(event)).event.id);
      closedIds.push(call.toolCallId);
    }
    return closedIds;
  }
}

export interface OpenHarnessStoreOptions {
  readonly dataDir: string;
  readonly fileName?: string;
  readonly now?: () => number;
}

export interface HarnessStoreHandle {
  readonly store: SqliteStore;
  readonly lock: InstanceOwnership;
  readonly filePath: string;
  close(): void;
}

/**
 * Production entry point: acquire instance ownership first, then open the new
 * database file and recover in-flight state. Only after recovery succeeds is a
 * handle returned to the HTTP layer.
 */
export async function openHarnessStore(options: OpenHarnessStoreOptions): Promise<HarnessStoreHandle> {
  const lock = acquireInstanceLock(options.dataDir);
  let store: SqliteStore | null = null;
  try {
    const filePath = join(options.dataDir, options.fileName ?? HARNESS_DATABASE_FILE);
    store = SqliteStore.open(options.now === undefined ? { filePath } : { filePath, now: options.now });
    await store.recover();
    const opened = store;
    let closed = false;
    return {
      store: opened,
      lock,
      filePath,
      close() {
        if (closed) return;
        closed = true;
        try {
          opened.close();
        } finally {
          lock.release();
        }
      },
    };
  } catch (error) {
    if (store !== null) {
      try {
        store.close();
      } catch {
        // Preserve the open/recovery error.
      }
    }
    lock.release();
    throw error;
  }
}
