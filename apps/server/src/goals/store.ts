import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { JsonValue } from '@helmharness/runtime';
import { assertDatabaseFiles, createDatabaseHandle, protectDatabaseFiles, type DatabaseHandle } from '../storage/database.ts';
import {
  DEFAULT_GOAL_MAX_ROUNDS,
  GOAL_STATUSES,
  GoalStoreError,
  MAX_GOAL_ROUNDS,
  type CreateGoalInput,
  type GoalEvidence,
  type GoalProgressEntry,
  type GoalRecord,
  type GoalStatus,
  type GoalUpdateAction,
  type RecordGoalRoundInput,
  type SetGoalBudgetInput,
  type UpdateGoalInput,
} from './types.ts';

export const GOALS_DATABASE_FILE = 'goals.sqlite';
export const GOAL_SCHEMA_VERSION = 3;
const MAX_PROGRESS_ENTRIES = 100;
const MAX_BLOCKERS = 50;
const MAX_EVIDENCE_ENTRIES = 100;

const SCHEMA_SQL = `
CREATE TABLE goals (
  goal_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  source_request TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'blocked', 'complete', 'cancelled')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  rounds_used INTEGER NOT NULL CHECK (rounds_used >= 0),
  max_rounds INTEGER NOT NULL CHECK (max_rounds >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  progress_json TEXT NOT NULL,
  blockers_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  completion_summary TEXT,
  blocked_reason TEXT,
  pending_request_id TEXT CHECK (pending_request_id IS NULL OR (status = 'active' AND rounds_used > 0))
) STRICT;

CREATE UNIQUE INDEX goals_one_open_per_session
  ON goals (session_id)
  WHERE status NOT IN ('complete', 'cancelled');

CREATE INDEX goals_session_created ON goals (session_id, created_at);
`;

export interface GoalStoreOptions {
  /** Application data directory. The main application owns the instance lock; the goal store never takes a second one. */
  readonly dataDir: string;
  /** Test/advanced override. Defaults to <dataDir>/goals.sqlite. */
  readonly filePath?: string;
  readonly now?: () => number;
  /** Read only during v1/v2 migration, while the service owns both stores. */
  readonly legacyRunJournal?: {
    automationRequestIds(sessionId: string, prefix: string, label: string): Iterable<string>;
  };
}

interface GoalRow {
  goal_id: string;
  session_id: string;
  objective: string;
  source_request: string;
  status: string;
  revision: number;
  rounds_used: number;
  max_rounds: number;
  created_at: number;
  updated_at: number;
  progress_json: string;
  blockers_json: string;
  evidence_json: string;
  completion_summary: string | null;
  blocked_reason: string | null;
  pending_request_id: string | null;
}

const Id = z.string().min(1).max(256);
const Objective = z.string().trim().min(1).max(4000);
const SourceRequest = z.string().trim().min(1).max(4000);
const MaxRounds = z.number().int().min(1).max(MAX_GOAL_ROUNDS);

const CreateInputSchema = z.object({
  goalId: Id.optional(),
  sessionId: Id,
  objective: Objective,
  sourceRequest: SourceRequest,
  maxRounds: MaxRounds.optional(),
  at: z.number().int().nonnegative().optional(),
}).strict();

const EvidenceInput = z.object({
  kind: z.string().trim().min(1).max(100),
  summary: z.string().trim().min(1).max(2000),
  details: z.string().max(8000).optional(),
}).strict();

const ActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('edit'), objective: Objective }).strict(),
  z.object({ kind: z.literal('progress'), note: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ kind: z.literal('blocked'), reason: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ kind: z.literal('pause') }).strict(),
  z.object({ kind: z.literal('resume') }).strict(),
  z.object({ kind: z.literal('cancel'), reason: z.string().trim().max(1000).optional() }).strict(),
  z.object({
    kind: z.literal('complete'),
    summary: z.string().trim().min(1).max(4000),
    evidence: z.array(EvidenceInput).max(20),
  }).strict(),
]);

const UpdateInputSchema = z.object({
  sessionId: Id,
  goalId: Id,
  expectedRevision: z.number().int().positive(),
  action: ActionSchema,
  at: z.number().int().nonnegative().optional(),
}).strict();

const RoundInputSchema = z.object({
  sessionId: Id,
  goalId: Id,
  expectedRevision: z.number().int().positive(),
  requestId: z.string().min(1).max(512).optional(),
  at: z.number().int().nonnegative().optional(),
}).strict();

const BudgetInputSchema = z.object({
  sessionId: Id,
  goalId: Id,
  expectedRevision: z.number().int().positive(),
  maxRounds: MaxRounds,
  at: z.number().int().nonnegative().optional(),
}).strict();

const StoredProgressSchema = z.array(z.object({ at: z.number().int().nonnegative(), note: z.string() }).strict());
const StoredEvidenceSchema = z.array(z.object({
  at: z.number().int().nonnegative(),
  kind: z.string(),
  summary: z.string(),
  details: z.string().nullable(),
}).strict());

function invalid(what: string, error: z.ZodError): GoalStoreError {
  const issues = error.issues.slice(0, 8).map(issue => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
  return new GoalStoreError('GOAL_INPUT_INVALID', 'Invalid ' + what + '.', { issues });
}

function parse<T>(schema: z.ZodType<T>, what: string, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalid(what, parsed.error);
  return parsed.data;
}

function parseProgress(text: string): readonly GoalProgressEntry[] {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new GoalStoreError('GOAL_STORE_FAILURE', 'Stored goal progress is not valid JSON.'); }
  const parsed = StoredProgressSchema.safeParse(value);
  if (!parsed.success) throw new GoalStoreError('GOAL_STORE_FAILURE', 'Stored goal progress failed validation.');
  return parsed.data;
}

function parseBlockers(text: string): readonly string[] {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new GoalStoreError('GOAL_STORE_FAILURE', 'Stored goal blockers are not valid JSON.'); }
  const parsed = z.array(z.string()).safeParse(value);
  if (!parsed.success) throw new GoalStoreError('GOAL_STORE_FAILURE', 'Stored goal blockers failed validation.');
  return parsed.data;
}

function parseEvidence(text: string): readonly GoalEvidence[] {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new GoalStoreError('GOAL_STORE_FAILURE', 'Stored goal evidence is not valid JSON.'); }
  const parsed = StoredEvidenceSchema.safeParse(value);
  if (!parsed.success) throw new GoalStoreError('GOAL_STORE_FAILURE', 'Stored goal evidence failed validation.');
  return parsed.data;
}

function goalStatus(value: string): GoalStatus {
  const status = GOAL_STATUSES.find(item => item === value);
  if (status === undefined) throw new GoalStoreError('GOAL_STORE_FAILURE', 'Stored goal status is unknown.');
  return status;
}

function goalRecord(row: GoalRow): GoalRecord {
  return {
    goalId: row.goal_id,
    sessionId: row.session_id,
    objective: row.objective,
    sourceRequest: row.source_request,
    status: goalStatus(row.status),
    revision: row.revision,
    roundsUsed: row.rounds_used,
    maxRounds: row.max_rounds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    progress: parseProgress(row.progress_json),
    blockers: parseBlockers(row.blockers_json),
    evidence: parseEvidence(row.evidence_json),
    completionSummary: row.completion_summary,
    blockedReason: row.blocked_reason,
  };
}

function limit<T>(values: readonly T[], maximum: number): readonly T[] {
  return values.length <= maximum ? values : values.slice(values.length - maximum);
}

function sqliteCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : null;
}

function tableCount(db: DatabaseHandle): number {
  const row: unknown = db
    .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .get();
  if (typeof row !== 'object' || row === null) return 0;
  const count = Reflect.get(row, 'count');
  return typeof count === 'number' ? count : 0;
}

function legacyRoundFloor(requests: Iterable<string>, prefix: string): number {
  // An old driver chose n after n-1 debits. A missing event cannot erase
  // that lower bound. A second run at n under another epoch is additional
  // work even if the journal has a gap between n and the highest ordinal.
  const seen = new Set<number>();
  let highest = 0;
  let repeated = 0;
  for (const request of requests) {
    if (!request.startsWith(prefix)) continue;
    const parts = /^([1-9]\d*):e[1-9]\d*$/u.exec(request.slice(prefix.length));
    if (!parts) continue;
    const ordinal = Number(parts[1]);
    if (ordinal > MAX_GOAL_ROUNDS) continue;
    if (seen.has(ordinal)) repeated += 1;
    seen.add(ordinal);
    highest = Math.max(highest, ordinal);
  }
  return highest + repeated;
}

function reconcileLegacyRounds(db: DatabaseHandle, options: GoalStoreOptions): void {
  const journal = options.legacyRunJournal;
  if (!journal) return;
  const batch = db.prepare<[string], Pick<GoalRow, 'goal_id' | 'session_id' | 'rounds_used'>>(
    'SELECT goal_id, session_id, rounds_used FROM goals WHERE goal_id > ? ORDER BY goal_id LIMIT 128');
  const read = db.prepare<[string], GoalRow>('SELECT * FROM goals WHERE goal_id = ?');
  const repair = db.prepare(`
    UPDATE goals SET rounds_used = ?, revision = revision + 1, updated_at = MAX(updated_at, ?),
      status = ?, blocked_reason = ?, blockers_json = ? WHERE goal_id = ?
  `);
  let cursor = '';
  for (;;) {
    const rows = batch.all(cursor);
    if (!rows.length) return;
    for (const row of rows) {
      cursor = row.goal_id;
      const prefix = 'goal:' + row.goal_id + ':r';
      const requests = journal.automationRequestIds(row.session_id, prefix, '继续目标');
      const minimum = legacyRoundFloor(requests, prefix);
      if (minimum <= row.rounds_used) continue;
      const goal = read.get(row.goal_id)!;
      const terminal = goal.status === 'complete' || goal.status === 'cancelled';
      const notice = 'Recovered at least ' + String(minimum) + ' autonomous rounds from the previous version. ' +
        'Check the runs, side effects and usage before resuming.';
      const result = repair.run(minimum, (options.now ?? Date.now)(), terminal ? goal.status : 'blocked',
        terminal ? goal.blocked_reason : goal.blocked_reason ?? notice,
        terminal ? goal.blockers_json : JSON.stringify(limit([...parseBlockers(goal.blockers_json), notice], MAX_BLOCKERS)),
        row.goal_id);
      if (result.changes !== 1) {
        throw new GoalStoreError('GOAL_STORE_FAILURE', 'The legacy round adjustment was not persisted.');
      }
    }
  }
}

function migrate(db: DatabaseHandle, filePath: string, options: GoalStoreOptions): void {
  const version: unknown = db.pragma('user_version', { simple: true });
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    throw new GoalStoreError('GOAL_STORE_FAILURE', 'Could not read the goal SQLite schema version.');
  }
  const supported = version === 0
    ? tableCount(db) === 0
    : (version === 1 || version === 2 || version === GOAL_SCHEMA_VERSION)
      && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'goals'").get() !== undefined;
  if (!supported) {
    throw new GoalStoreError('GOAL_STORE_FAILURE', 'Existing goals database has an unknown schema; refusing to overwrite it.');
  }
  protectDatabaseFiles(filePath);
  if (version === GOAL_SCHEMA_VERSION) return;
  if (version === 2) {
    db.transaction(() => {
      db.exec(`ALTER TABLE goals ADD COLUMN pending_request_id TEXT
        CHECK (pending_request_id IS NULL OR (status = 'active' AND rounds_used > 0))`);
      reconcileLegacyRounds(db, options);
      db.pragma('user_version = ' + String(GOAL_SCHEMA_VERSION));
    })();
    return;
  }
  if (version === 1) {
    // Rebuild v1 with the current terminal states and no pending reservation.
    db.transaction(() => {
      db.exec('ALTER TABLE goals RENAME TO goals_v1_backup;');
      db.exec('DROP INDEX IF EXISTS goals_one_open_per_session;');
      db.exec('DROP INDEX IF EXISTS goals_session_created;');
      db.exec(SCHEMA_SQL);
      db.exec(`
        INSERT INTO goals (
          goal_id, session_id, objective, source_request, status, revision,
          rounds_used, max_rounds, created_at, updated_at, progress_json,
          blockers_json, evidence_json, completion_summary, blocked_reason
        )
        SELECT
          goal_id, session_id, objective, source_request, status, revision,
          rounds_used, max_rounds, created_at, updated_at, progress_json,
          blockers_json, evidence_json, completion_summary, blocked_reason
        FROM goals_v1_backup;
      `);
      db.exec('DROP TABLE goals_v1_backup;');
      reconcileLegacyRounds(db, options);
      db.pragma('user_version = ' + String(GOAL_SCHEMA_VERSION));
    })();
    return;
  }
  db.transaction(() => {
    db.exec(SCHEMA_SQL);
    db.pragma('user_version = ' + String(GOAL_SCHEMA_VERSION));
  })();
}

/**
 * Independent SQLite persistence for persistent goals.
 *
 * It deliberately does not hold the application instance lock: the main
 * application already owns the data directory, and this store must be opened
 * inside that same ownership boundary. A second process cannot reach it
 * because the application lock fails first.
 */
export class GoalStore {
  readonly #db: DatabaseHandle;
  readonly #clock: () => number;
  readonly #listeners = new Set<(goal: GoalRecord) => void>();
  #closed = false;

  private constructor(db: DatabaseHandle, clock: () => number) {
    this.#db = db;
    this.#clock = clock;
  }

  static open(options: GoalStoreOptions): GoalStore {
    mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
    const filePath = options.filePath ?? join(options.dataDir, GOALS_DATABASE_FILE);
    let db: DatabaseHandle;
    try {
      assertDatabaseFiles(filePath);
      db = createDatabaseHandle(filePath);
    } catch (error) {
      throw new GoalStoreError('GOAL_STORE_FAILURE', 'Could not open the goals database: ' + messageOf(error));
    }
    try {
      db.pragma('busy_timeout = 5000');
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = FULL');
      db.pragma('foreign_keys = ON');
      migrate(db, filePath, options);
    } catch (error) {
      try { db.close(); } catch { /* Preserve the open/migration error. */ }
      if (error instanceof GoalStoreError) throw error;
      throw new GoalStoreError('GOAL_STORE_FAILURE', 'Could not initialize the goals database: ' + messageOf(error));
    }
    return new GoalStore(db, options.now ?? (() => Date.now()));
  }

  create(input: CreateGoalInput): GoalRecord {
    this.#ensureOpen();
    const parsed = parse(CreateInputSchema, 'create_goal input', input);
    const at = parsed.at ?? this.#clock();
    const goalId = parsed.goalId ?? randomUUID();
    const maxRounds = parsed.maxRounds ?? DEFAULT_GOAL_MAX_ROUNDS;
    const record = this.#db.transaction((): GoalRecord => {
      const open = this.#db
        .prepare("SELECT goal_id FROM goals WHERE session_id = ? AND status NOT IN ('complete', 'cancelled') LIMIT 1")
        .get(parsed.sessionId) as { goal_id?: unknown } | undefined;
      if (open !== undefined) {
        const existingGoalId = typeof open.goal_id === 'string' ? open.goal_id : null;
        throw new GoalStoreError(
          'GOAL_EXISTS',
          'This session already has an unfinished goal (active, paused or blocked). Use get_goal, then update_goal action=resume or action=complete before creating another.',
          existingGoalId === null ? {} : { existingGoalId },
        );
      }
      try {
        this.#db.prepare(`
          INSERT INTO goals (
            goal_id, session_id, objective, source_request, status, revision,
            rounds_used, max_rounds, created_at, updated_at, progress_json,
            blockers_json, evidence_json, completion_summary, blocked_reason
          ) VALUES (?, ?, ?, ?, 'active', 1, 0, ?, ?, ?, '[]', '[]', '[]', NULL, NULL)
        `).run(goalId, parsed.sessionId, parsed.objective, parsed.sourceRequest, maxRounds, at, at);
      } catch (error) {
        if (sqliteCode(error) === 'SQLITE_CONSTRAINT_UNIQUE') {
          throw new GoalStoreError('GOAL_EXISTS', 'This session already has an unfinished goal (active, paused or blocked). Resume or complete it before creating another.');
        }
        throw error;
      }
      return goalRecord(this.#readRow(parsed.sessionId, goalId));
    })();
    this.#emit(record);
    return record;
  }

  get(sessionId: string, goalId: string): GoalRecord | null {
    this.#ensureOpen();
    const row = this.#db
      .prepare('SELECT * FROM goals WHERE goal_id = ? AND session_id = ?')
      .get(goalId, sessionId) as GoalRow | undefined;
    return row === undefined ? null : goalRecord(row);
  }

  /** The current unfinished goal for a session, or null. */
  getOpen(sessionId: string): GoalRecord | null {
    this.#ensureOpen();
    const row = this.#db
      .prepare("SELECT * FROM goals WHERE session_id = ? AND status NOT IN ('complete', 'cancelled') ORDER BY updated_at DESC, created_at DESC LIMIT 1")
      .get(sessionId) as GoalRow | undefined;
    return row === undefined ? null : goalRecord(row);
  }

  list(sessionId: string): readonly GoalRecord[] {
    this.#ensureOpen();
    const rows = this.#db
      .prepare('SELECT * FROM goals WHERE session_id = ? ORDER BY created_at DESC, goal_id DESC')
      .all(sessionId) as GoalRow[];
    return rows.map(goalRecord);
  }

  deleteForSession(sessionId: string): number {
    this.#ensureOpen();
    const info = this.#db.prepare('DELETE FROM goals WHERE session_id = ?').run(sessionId);
    return info.changes;
  }

  update(input: UpdateGoalInput): GoalRecord {
    this.#ensureOpen();
    const parsed = parse(UpdateInputSchema, 'update_goal input', input);
    const at = parsed.at ?? this.#clock();
    const record = this.#db.transaction((): GoalRecord => {
      const row = this.#readRow(parsed.sessionId, parsed.goalId);
      this.#assertWritable(row, parsed.expectedRevision);
      const action: GoalUpdateAction = parsed.action;
      let status: GoalStatus = goalStatus(row.status);
      let objective = row.objective;
      let progress = parseProgress(row.progress_json);
      let blockers = parseBlockers(row.blockers_json);
      let evidence = parseEvidence(row.evidence_json);
      let completionSummary = row.completion_summary;
      let blockedReason = row.blocked_reason;
      switch (action.kind) {
        case 'edit':
          objective = action.objective;
          break;
        case 'progress':
          progress = limit([...progress, { at, note: action.note }], MAX_PROGRESS_ENTRIES);
          break;
        case 'blocked':
          status = 'blocked';
          blockedReason = action.reason;
          blockers = limit([...blockers, action.reason], MAX_BLOCKERS);
          break;
        case 'pause':
          status = 'paused';
          break;
        case 'resume':
          // The tool and direct driver share this transaction. A blocker is
          // still actionable when no round is available: preserve it and its
          // revision until a budget increase and a fresh resume.
          if (status === 'blocked' && row.rounds_used >= row.max_rounds) return goalRecord(row);
          status = 'active';
          blockedReason = null;
          break;
        case 'cancel':
          status = 'cancelled';
          blockedReason = action.reason ?? null;
          break;
        case 'complete':
          if (action.evidence.length === 0) {
            throw new GoalStoreError('GOAL_EVIDENCE_REQUIRED', 'Completing a goal requires verification evidence.');
          }
          status = 'complete';
          completionSummary = action.summary;
          blockedReason = null;
          evidence = limit([
            ...evidence,
            ...action.evidence.map(item => ({
              at,
              kind: item.kind,
              summary: item.summary,
              details: item.details ?? null,
            })),
          ], MAX_EVIDENCE_ENTRIES);
          break;
      }
      this.#write(row, {
        status, objective, progress, blockers, evidence, completionSummary, blockedReason, at,
        roundsUsed: row.rounds_used, maxRounds: row.max_rounds,
      });
      return goalRecord(this.#readRow(parsed.sessionId, parsed.goalId));
    })();
    if (record.revision !== parsed.expectedRevision) this.#emit(record);
    return record;
  }

  /** Reserve one continuation round for the driver. */
  recordRound(input: RecordGoalRoundInput): GoalRecord {
    this.#ensureOpen();
    const parsed = parse(RoundInputSchema, 'goal round input', input);
    const at = parsed.at ?? this.#clock();
    const record = this.#db.transaction((): GoalRecord => {
      const row = this.#readRow(parsed.sessionId, parsed.goalId);
      this.#assertWritable(row, parsed.expectedRevision);
      if (row.status !== 'active') {
        throw new GoalStoreError('GOAL_TRANSITION_INVALID', 'Only an active goal can consume a continuation round.', {
          goalId: row.goal_id, status: row.status,
        });
      }
      if (row.pending_request_id !== null) {
        throw new GoalStoreError('GOAL_TRANSITION_INVALID', 'The previous round has not been reconciled.', {
          goalId: row.goal_id, roundsUsed: row.rounds_used,
        });
      }
      if (row.rounds_used >= row.max_rounds) {
        throw new GoalStoreError('GOAL_BUDGET_EXHAUSTED', 'The goal continuation budget is exhausted.', {
          goalId: row.goal_id, roundsUsed: row.rounds_used, maxRounds: row.max_rounds,
        });
      }
      this.#write(row, {
        status: 'active', objective: row.objective,
        progress: parseProgress(row.progress_json), blockers: parseBlockers(row.blockers_json),
        evidence: parseEvidence(row.evidence_json),
        completionSummary: row.completion_summary, blockedReason: row.blocked_reason, at,
        roundsUsed: row.rounds_used + 1, maxRounds: row.max_rounds, pendingRequestId: parsed.requestId ?? null,
      });
      return goalRecord(this.#readRow(parsed.sessionId, parsed.goalId));
    })();
    this.#emit(record);
    return record;
  }

  /**
   * A busy rejection is proof of non-admission. A terminal outcome only
   * clears the internal marker, preserving the visible revision read by tools.
   * A delayed response must never release a newer round's reservation.
   */
  settleRound(sessionId: string, goalId: string, requestId: string, outcome: 'busy' | 'finished'): void {
    this.#ensureOpen();
    const where = "WHERE session_id = ? AND goal_id = ? AND status = 'active' AND pending_request_id = ?";
    const result = outcome === 'busy'
      ? this.#db.prepare(`UPDATE goals SET pending_request_id = NULL,
          rounds_used = rounds_used - 1, revision = revision + 1, updated_at = ? ${where}`)
        .run(this.#clock(), sessionId, goalId, requestId)
      : this.#db.prepare(`UPDATE goals SET pending_request_id = NULL ${where}`).run(sessionId, goalId, requestId);
    if (result.changes !== 1) {
      throw new GoalStoreError('GOAL_TRANSITION_INVALID', 'The reservation for this round is no longer current.', { goalId });
    }
    if (outcome === 'busy') this.#emit(goalRecord(this.#readRow(sessionId, goalId)));
  }

  /** Only the owner starting a driver may reconcile unfinished rounds from a previous process. */
  recoverPendingRounds(): void {
    this.#ensureOpen();
    const rows = this.#db.prepare('SELECT session_id, goal_id FROM goals WHERE pending_request_id IS NOT NULL')
      .all() as { session_id: string; goal_id: string }[];
    for (const row of rows) this.blockPendingRound(row.session_id, row.goal_id);
  }

  /** Without proof of non-admission, keep the debit and require an explicit resume. */
  blockPendingRound(sessionId: string, goalId: string): GoalRecord | null {
    this.#ensureOpen();
    const row = this.#readRow(sessionId, goalId);
    if (row.pending_request_id === null) return null;
    return this.update({
      sessionId, goalId, expectedRevision: row.revision,
      action: {
        kind: 'blocked',
        reason: 'Autonomous round ' + String(row.rounds_used) + ' has an unknown outcome (' + row.pending_request_id +
          '). Check the run, possible side effects and usage before resuming.',
      },
    });
  }

  setBudget(input: SetGoalBudgetInput): GoalRecord {
    this.#ensureOpen();
    const parsed = parse(BudgetInputSchema, 'goal budget input', input);
    const at = parsed.at ?? this.#clock();
    const record = this.#db.transaction((): GoalRecord => {
      const row = this.#readRow(parsed.sessionId, parsed.goalId);
      this.#assertWritable(row, parsed.expectedRevision);
      this.#write(row, {
        status: goalStatus(row.status), objective: row.objective,
        progress: parseProgress(row.progress_json), blockers: parseBlockers(row.blockers_json),
        evidence: parseEvidence(row.evidence_json),
        completionSummary: row.completion_summary, blockedReason: row.blocked_reason, at,
        roundsUsed: row.rounds_used, maxRounds: parsed.maxRounds,
      });
      return goalRecord(this.#readRow(parsed.sessionId, parsed.goalId));
    })();
    this.#emit(record);
    return record;
  }

  subscribe(listener: (goal: GoalRecord) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    this.#db.close();
  }

  #ensureOpen(): void {
    if (this.#closed) throw new GoalStoreError('GOAL_STORE_FAILURE', 'The goal store is closed.');
  }

  #readRow(sessionId: string, goalId: string): GoalRow {
    const row = this.#db
      .prepare('SELECT * FROM goals WHERE goal_id = ? AND session_id = ?')
      .get(goalId, sessionId) as GoalRow | undefined;
    if (row === undefined) {
      throw new GoalStoreError('GOAL_NOT_FOUND', 'Goal not found in this session.', { goalId });
    }
    return row;
  }

  #assertWritable(row: GoalRow, expectedRevision: number): void {
    if (row.revision !== expectedRevision) {
      throw new GoalStoreError('GOAL_REVISION_CONFLICT', 'The goal changed since it was read; fetch it again.', {
        goalId: row.goal_id, expectedRevision, currentRevision: row.revision,
      });
    }
    if (row.status === 'complete' || row.status === 'cancelled') {
      throw new GoalStoreError('GOAL_TRANSITION_INVALID', `A ${row.status} goal cannot be changed.`, {
        goalId: row.goal_id, status: row.status,
      });
    }
  }

  #write(row: GoalRow, next: {
    readonly status: GoalStatus;
    readonly objective: string;
    readonly progress: readonly GoalProgressEntry[];
    readonly blockers: readonly string[];
    readonly evidence: readonly GoalEvidence[];
    readonly completionSummary: string | null;
    readonly blockedReason: string | null;
    readonly roundsUsed: number;
    readonly maxRounds: number;
    readonly pendingRequestId?: string | null;
    readonly at: number;
  }): void {
    const result = this.#db.prepare(`
      UPDATE goals SET
        objective = ?, status = ?, revision = ?, rounds_used = ?, max_rounds = ?,
        updated_at = ?, progress_json = ?, blockers_json = ?, evidence_json = ?,
        completion_summary = ?, blocked_reason = ?, pending_request_id = ?
      WHERE goal_id = ? AND session_id = ? AND revision = ?
    `).run(
      next.objective,
      next.status,
      row.revision + 1,
      next.roundsUsed,
      next.maxRounds,
      next.at,
      JSON.stringify(next.progress),
      JSON.stringify(next.blockers),
      JSON.stringify(next.evidence),
      next.completionSummary,
      next.blockedReason,
      next.status === 'active' ? next.pendingRequestId ?? row.pending_request_id : null,
      row.goal_id,
      row.session_id,
      row.revision,
    );
    if (result.changes !== 1) {
      throw new GoalStoreError('GOAL_REVISION_CONFLICT', 'The goal changed since it was read; fetch it again.', {
        goalId: row.goal_id, currentRevision: row.revision,
      });
    }
  }

  #emit(record: GoalRecord): void {
    for (const listener of this.#listeners) {
      try { listener(record); } catch { /* A UI listener cannot fail a durable write. */ }
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
