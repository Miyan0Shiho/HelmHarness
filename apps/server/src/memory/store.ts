import { createHash, randomUUID } from 'node:crypto';
import { observe, type DiagnosticPort } from '@helmharness/runtime';
import { MEMORY_BACKGROUND } from './model.ts';
import { join } from 'node:path';
import { assertDatabaseFiles, createDatabaseHandle, protectDatabaseFiles, type DatabaseHandle } from '../storage/database.ts';
import {
  DEFAULT_MEMORY_IDENTITY,
  GLOBAL_PROJECT_SCOPE,
  MemoryError,
  normalizeIdentity,
  resolveProjectScope,
  scopeKey,
  type MemoryAuditEntry,
  type MemoryAuditKind,
  type MemoryIdentity,
  type MemoryNote,
  type MemoryScope,
  type MemorySearchHit,
  type MemorySessionInfo,
  type NoteKind,
  type NoteProvenance,
  type OutputProvenance,
  type ScopedSummaryRecord,
  type Stage1Output,
} from './types.ts';

export const MEMORY_DATABASE_FILE = 'memories.sqlite';
export const MEMORY_SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
CREATE TABLE stage1_jobs (
  session_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  project_scope TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'succeeded_no_output', 'failed')),
  source_updated_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  retry_after INTEGER,
  attempts INTEGER NOT NULL,
  last_error TEXT,
  finished_at INTEGER
) STRICT;

CREATE TABLE stage1_outputs (
  session_id TEXT PRIMARY KEY,
  cwd TEXT NOT NULL,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  project_scope TEXT NOT NULL,
  source_session_id TEXT,
  provenance TEXT NOT NULL DEFAULT 'extracted' CHECK (provenance IN ('extracted', 'user_edited')),
  source_updated_at INTEGER NOT NULL,
  generated_at INTEGER NOT NULL,
  slug TEXT NOT NULL,
  file_name TEXT NOT NULL UNIQUE,
  summary TEXT NOT NULL,
  usage_count INTEGER NOT NULL DEFAULT 0,
  last_usage INTEGER
) STRICT;

CREATE INDEX stage1_outputs_scope_idx
  ON stage1_outputs (user_id, agent_id, project_scope, source_updated_at DESC);

CREATE VIRTUAL TABLE stage1_outputs_fts USING fts5(
  session_id UNINDEXED,
  file_name,
  slug,
  summary,
  tokenize='unicode61'
);

CREATE TABLE session_flags (
  session_id TEXT PRIMARY KEY,
  use_memory INTEGER NOT NULL DEFAULT 1 CHECK (use_memory IN (0, 1)),
  generate_memory INTEGER NOT NULL DEFAULT 1 CHECK (generate_memory IN (0, 1))
) STRICT;

CREATE TABLE notes (
  note_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  project_scope TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('remember', 'forget', 'correct')),
  provenance TEXT NOT NULL DEFAULT 'user_note' CHECK (provenance IN ('user_note', 'agent_recorded')),
  text TEXT NOT NULL,
  user_quote TEXT,
  session_id TEXT,
  created_at INTEGER NOT NULL,
  retracted_at INTEGER
) STRICT;

CREATE INDEX notes_scope_idx
  ON notes (user_id, agent_id, project_scope, created_at ASC);

CREATE TABLE memory_summaries (
  scope_key TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  project_scope TEXT NOT NULL,
  text TEXT NOT NULL,
  input_signature TEXT NOT NULL,
  generated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE phase2_baseline (
  scope_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('summary', 'note')),
  item_id TEXT NOT NULL,
  label TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  PRIMARY KEY (scope_key, kind, item_id)
) STRICT;

CREATE TABLE phase2_jobs (
  scope_key TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  lease_owner TEXT,
  lease_expires_at INTEGER,
  retry_after INTEGER,
  last_error TEXT,
  finished_at INTEGER
) STRICT;

CREATE TABLE session_audit (
  event_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  scope_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('injected', 'read', 'search', 'cited', 'note')),
  target_id TEXT,
  detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX session_audit_session_idx
  ON session_audit (session_id, created_at ASC);
`;

export interface MemoryStoreOptions {
  readonly diagnostics?: DiagnosticPort;
  readonly dataDir: string;
  readonly filePath?: string;
  readonly now?: () => number;
}

export interface Stage1Claim {
  readonly session: MemorySessionInfo;
  readonly scope: MemoryScope;
  readonly sourceSessionId: string | null;
  readonly ownerToken: string;
}

export interface Phase2Item {
  readonly kind: 'summary' | 'note';
  readonly id: string;
  readonly label: string;
  readonly hash: string;
}

export interface Phase2Diff {
  readonly added: readonly Phase2Item[];
  readonly changed: readonly Phase2Item[];
  readonly removed: readonly Phase2Item[];
}

export interface StoredSummary {
  readonly scope: MemoryScope;
  readonly scopeKey: string;
  readonly text: string;
  readonly inputSignature: string;
  readonly generatedAt: number;
}

interface OutputRow {
  session_id: string;
  cwd: string;
  user_id: string;
  agent_id: string;
  project_scope: string;
  source_session_id: string | null;
  provenance: OutputProvenance;
  source_updated_at: number;
  generated_at: number;
  slug: string;
  file_name: string;
  summary: string;
  usage_count: number;
  last_usage: number | null;
}

interface NoteRow {
  note_id: string;
  user_id: string;
  agent_id: string;
  project_scope: string;
  kind: NoteKind;
  provenance: NoteProvenance;
  text: string;
  user_quote: string | null;
  session_id: string | null;
  created_at: number;
}

interface JobRow {
  session_id: string;
  status: string;
  source_updated_at: number;
  lease_expires_at: number | null;
  retry_after: number | null;
  attempts: number;
}

interface SummaryRow {
  scope_key: string;
  user_id: string;
  agent_id: string;
  project_scope: string;
  text: string;
  input_signature: string;
  generated_at: number;
}

interface AuditRow {
  event_id: string;
  session_id: string;
  run_id: string | null;
  scope_key: string;
  kind: MemoryAuditKind;
  target_id: string | null;
  detail_json: string;
  created_at: number;
}

const DAY_MS = 86_400_000;

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function scopeForSession(session: MemorySessionInfo): MemoryScope {
  const identity = normalizeIdentity(session.identity);
  const projectScope = session.projectScope ?? resolveProjectScope(session.cwd);
  return { userId: identity.userId, agentId: identity.agentId, projectScope };
}

/**
 * Own database for long-term memory (`<dataDir>/memories.sqlite`).
 *
 * Follows the goals module precedent: it lives in the application's data
 * directory under the main instance lock and never takes a second one.
 * Job rows implement the claim / lease / retry-backoff coordination of
 * codex-state's stage-1 and phase-2 jobs; every result write must present the
 * owner token it claimed with. Consolidation state and search are partitioned
 * deterministically by `(userId, agentId, projectScope)` so unrelated projects
 * and identities cannot leak into one another.
 */
export class MemoryStore {
  readonly #db: DatabaseHandle;
  readonly #now: () => number;
  #closed = false;

  readonly #diagnostics: DiagnosticPort | undefined;
  private constructor(db: DatabaseHandle, now: () => number, diagnostics?: DiagnosticPort) {
    this.#diagnostics = diagnostics;
    this.#db = db;
    this.#now = now;
  }

  static open(options: MemoryStoreOptions): MemoryStore {
    const filePath = options.filePath ?? join(options.dataDir, MEMORY_DATABASE_FILE);
    assertDatabaseFiles(filePath);
    const db = createDatabaseHandle(filePath);
    try {
      db.pragma('busy_timeout = 5000');
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = FULL');
      db.pragma('foreign_keys = ON');
      const version = db.pragma('user_version', { simple: true });
      if (version !== 0 && version !== MEMORY_SCHEMA_VERSION) {
        throw new MemoryError('MEMORY_SCHEMA', 'Unsupported memory database schema version ' + String(version) + '.');
      }
      const marker = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'" +
        (version === 0 ? '' : " AND name = 'session_audit'") + ' LIMIT 1').get();
      if (version === 0 ? marker !== undefined : marker === undefined) {
        throw new MemoryError('MEMORY_SCHEMA', 'Unrecognized memory database.');
      }
      protectDatabaseFiles(filePath);
      if (version === 0) {
        db.transaction(() => {
          db.exec(SCHEMA_SQL);
          db.pragma('user_version = ' + String(MEMORY_SCHEMA_VERSION));
        })();
      }
      db.exec('CREATE INDEX IF NOT EXISTS audit_by_run ON session_audit(session_id,run_id,created_at,event_id)');
      return new MemoryStore(db, options.now ?? Date.now, options.diagnostics);
    } catch (error) {
      try { db.close(); } catch { /* keep the original error */ }
      throw error;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  // ---- per-session switches -------------------------------------------------

  sessionFlags(sessionId: string): { readonly use: boolean; readonly generate: boolean } {
    const row = this.#db.prepare<[string], { use_memory: number; generate_memory: number }>(
      'SELECT use_memory, generate_memory FROM session_flags WHERE session_id = ?',
    ).get(sessionId);
    return row === undefined ? { use: true, generate: true } : { use: row.use_memory === 1, generate: row.generate_memory === 1 };
  }

  setSessionFlags(sessionId: string, flags: { readonly use?: boolean; readonly generate?: boolean }): void {
    const current = this.sessionFlags(sessionId);
    const use = flags.use ?? current.use;
    const generate = flags.generate ?? current.generate;
    this.#db.prepare(
      'INSERT INTO session_flags (session_id, use_memory, generate_memory) VALUES (?, ?, ?) '
      + 'ON CONFLICT(session_id) DO UPDATE SET use_memory = excluded.use_memory, generate_memory = excluded.generate_memory',
    ).run(sessionId, use ? 1 : 0, generate ? 1 : 0);
  }

  // ---- phase 1 --------------------------------------------------------------

  /**
   * Claim up to `max` eligible sessions (newest first). A session is eligible when it has
   * never been processed, progressed after its last extraction, failed with an elapsed
   * back-off, or its previous worker's lease expired. Live leases are never stolen.
   */
  claimStage1(candidates: readonly MemorySessionInfo[], max: number, leaseSeconds: number): Stage1Claim[] {
    const now = this.#now();
    const claims: Stage1Claim[] = [];
    const take = this.#db.transaction(() => {
      for (const session of candidates) {
        if (claims.length >= max) break;
        if (!this.sessionFlags(session.sessionId).generate) continue;
        const job = this.#db.prepare<[string], JobRow>(
          'SELECT session_id, status, source_updated_at, lease_expires_at, retry_after, attempts FROM stage1_jobs WHERE session_id = ?',
        ).get(session.sessionId);
        if (job !== undefined && !isClaimable(job, session.updatedAt, now)) continue;
        const scope = scopeForSession(session);
        const ownerToken = randomUUID();
        this.#db.prepare(
          'INSERT INTO stage1_jobs (session_id, user_id, agent_id, project_scope, status, source_updated_at, lease_owner, lease_expires_at, retry_after, attempts, last_error, finished_at) '
          + "VALUES (?, ?, ?, ?, 'running', ?, ?, ?, NULL, ?, NULL, NULL) "
          + 'ON CONFLICT(session_id) DO UPDATE SET user_id = excluded.user_id, agent_id = excluded.agent_id, project_scope = excluded.project_scope, '
          + 'status = excluded.status, source_updated_at = excluded.source_updated_at, '
          + 'lease_owner = excluded.lease_owner, lease_expires_at = excluded.lease_expires_at, retry_after = NULL, '
          + 'attempts = excluded.attempts, last_error = NULL, finished_at = NULL',
        ).run(session.sessionId, scope.userId, scope.agentId, scope.projectScope,
          session.updatedAt, ownerToken, now + leaseSeconds * 1000, (job?.attempts ?? 0) + 1);
        claims.push({ session, scope, sourceSessionId: session.sourceSessionId ?? null, ownerToken });
      }
    });
    take();
    return claims;
  }

  /** Stores the extraction. Returns false when the lease was lost, in which case nothing is written. */
  finishStage1WithOutput(claim: Stage1Claim, output: { readonly slug: string; readonly summary: string }): boolean {
    const now = this.#now();
    return this.#db.transaction(() => {
      if (!this.#ownsJob(claim)) return false;
      // The user may have switched generation off or deleted this session's memory while the model ran.
      if (!this.sessionFlags(claim.session.sessionId).generate) {
        this.#markJob(claim, 'succeeded_no_output', null, null);
        return false;
      }
      const fileName = outputFileName(claim.session.updatedAt, claim.session.sessionId, output.slug);
      const previous = this.#db.prepare<[string], { usage_count: number; last_usage: number | null; provenance: OutputProvenance }>(
        'SELECT usage_count, last_usage, provenance FROM stage1_outputs WHERE session_id = ?',
      ).get(claim.session.sessionId);
      this.#db.prepare(
        'INSERT INTO stage1_outputs (session_id, cwd, user_id, agent_id, project_scope, source_session_id, provenance, source_updated_at, generated_at, slug, file_name, summary, usage_count, last_usage) '
        + "VALUES (?, ?, ?, ?, ?, ?, 'extracted', ?, ?, ?, ?, ?, ?, ?) "
        + 'ON CONFLICT(session_id) DO UPDATE SET cwd = excluded.cwd, user_id = excluded.user_id, agent_id = excluded.agent_id, '
        + "project_scope = excluded.project_scope, source_session_id = excluded.source_session_id, provenance = 'extracted', "
        + 'source_updated_at = excluded.source_updated_at, generated_at = excluded.generated_at, slug = excluded.slug, '
        + 'file_name = excluded.file_name, summary = excluded.summary',
      ).run(
        claim.session.sessionId, claim.session.cwd, claim.scope.userId, claim.scope.agentId, claim.scope.projectScope,
        claim.sourceSessionId, claim.session.updatedAt, now, output.slug, fileName, output.summary,
        previous?.usage_count ?? 0, previous?.last_usage ?? null,
      );
      if (previous) this.#markScopeStale(claim.scope);
      this.#syncFts(claim.session.sessionId, fileName, output.slug, output.summary);
      this.#markJob(claim, 'succeeded', null, null);
      return true;
    })();
  }

  /** Valid run, nothing worth keeping. Any earlier output for the session is dropped. */
  finishStage1NoOutput(claim: Stage1Claim): boolean {
    return this.#db.transaction(() => {
      if (!this.#ownsJob(claim)) return false;
      const existing = this.#db.prepare<[string], OutputRow>('SELECT * FROM stage1_outputs WHERE session_id = ?').get(claim.session.sessionId);
      this.#db.prepare('DELETE FROM stage1_outputs WHERE session_id = ?').run(claim.session.sessionId);
      this.#deleteFts(claim.session.sessionId);
      if (existing !== undefined) {
        this.#scrubSummaryPointers(scopeOfRow(existing), [existing.file_name, existing.session_id]);
        this.#markScopeStale(scopeOfRow(existing));
      }
      this.#markJob(claim, 'succeeded_no_output', null, null);
      return true;
    })();
  }

  failStage1(claim: Stage1Claim, error: string, retryDelaySeconds: number): boolean {
    return this.#db.transaction(() => {
      if (!this.#ownsJob(claim)) return false;
      this.#markJob(claim, 'failed', error.slice(0, 500), this.#now() + retryDelaySeconds * 1000);
      return true;
    })();
  }

  #ownsJob(claim: Stage1Claim): boolean {
    const row = this.#db.prepare<[string, string], { x: number }>(
      "SELECT 1 AS x FROM stage1_jobs WHERE session_id = ? AND lease_owner = ? AND status = 'running'",
    ).get(claim.session.sessionId, claim.ownerToken);
    return row !== undefined;
  }

  #markJob(claim: Stage1Claim, status: 'succeeded' | 'succeeded_no_output' | 'failed', error: string | null, retryAfter: number | null): void {
    this.#db.prepare(
      'UPDATE stage1_jobs SET status = ?, lease_owner = NULL, lease_expires_at = NULL, retry_after = ?, last_error = ?, finished_at = ? WHERE session_id = ?',
    ).run(status, retryAfter, error, this.#now(), claim.session.sessionId);
  }

  jobStatus(sessionId: string): { readonly status: string; readonly attempts: number; readonly lastError: string | null } | null {
    const row = this.#db.prepare<[string], { status: string; attempts: number; last_error: string | null }>(
      'SELECT status, attempts, last_error FROM stage1_jobs WHERE session_id = ?',
    ).get(sessionId);
    return row === undefined ? null : { status: row.status, attempts: row.attempts, lastError: row.last_error };
  }

  // ---- outputs & search -----------------------------------------------------

  listOutputs(scope?: MemoryScope): Stage1Output[] {
    if (scope === undefined) {
      return this.#db.prepare<[], OutputRow>(
        'SELECT * FROM stage1_outputs ORDER BY source_updated_at DESC, session_id ASC',
      ).all().map(outputFromRow);
    }
    return this.#db.prepare<[string, string, string], OutputRow>(
      'SELECT * FROM stage1_outputs WHERE user_id = ? AND agent_id = ? AND project_scope = ? ORDER BY source_updated_at DESC, session_id ASC',
    ).all(scope.userId, scope.agentId, scope.projectScope).map(outputFromRow);
  }

  outputByFileName(fileName: string, scope?: MemoryScope): Stage1Output | null {
    const normalized = fileName.replace(/^rollout_summaries\//, '');
    const row = scope === undefined
      ? this.#db.prepare<[string], OutputRow>('SELECT * FROM stage1_outputs WHERE file_name = ?').get(normalized)
      : this.#db.prepare<[string, string, string, string], OutputRow>(
          'SELECT * FROM stage1_outputs WHERE file_name = ? AND user_id = ? AND agent_id = ? AND project_scope = ?',
        ).get(normalized, scope.userId, scope.agentId, scope.projectScope);
    return row === undefined ? null : outputFromRow(row);
  }

  outputBySessionId(sessionId: string, scope?: MemoryScope): Stage1Output | null {
    const row = scope === undefined
      ? this.#db.prepare<[string], OutputRow>('SELECT * FROM stage1_outputs WHERE session_id = ?').get(sessionId)
      : this.#db.prepare<[string, string, string, string], OutputRow>(
          'SELECT * FROM stage1_outputs WHERE session_id = ? AND user_id = ? AND agent_id = ? AND project_scope = ?',
        ).get(sessionId, scope.userId, scope.agentId, scope.projectScope);
    return row === undefined ? null : outputFromRow(row);
  }

  /** User edits a stored rollout summary; marks the owning scope's summary stale for re-consolidation. */
  editOutput(sessionId: string, summary: string): Stage1Output | null {
    const now = this.#now();
    return this.#db.transaction(() => {
      const existing = this.#db.prepare<[string], OutputRow>('SELECT * FROM stage1_outputs WHERE session_id = ?').get(sessionId);
      if (existing === undefined) return null;
      this.#db.prepare(
        "UPDATE stage1_outputs SET summary = ?, provenance = 'user_edited', generated_at = ? WHERE session_id = ?",
      ).run(summary, now, sessionId);
      this.#syncFts(sessionId, existing.file_name, existing.slug, summary);
      this.#markScopeStale(scopeOfRow(existing));
      const updated = this.#db.prepare<[string], OutputRow>('SELECT * FROM stage1_outputs WHERE session_id = ?').get(sessionId);
      return updated === undefined ? null : outputFromRow(updated);
    })();
  }

  recordUsage(sessionId: string, scope?: MemoryScope): boolean {
    const result = scope === undefined
      ? this.#db.prepare('UPDATE stage1_outputs SET usage_count = usage_count + 1, last_usage = ? WHERE session_id = ?')
          .run(this.#now(), sessionId)
      : this.#db.prepare('UPDATE stage1_outputs SET usage_count = usage_count + 1, last_usage = ? WHERE session_id = ? AND user_id = ? AND agent_id = ? AND project_scope = ?')
          .run(this.#now(), sessionId, scope.userId, scope.agentId, scope.projectScope);
    return result.changes > 0;
  }

  /**
   * Hybrid scope-filtered search: FTS5 BM25 for tokenized words plus a
   * case-insensitive substring fallback so CJK phrases and code symbols match
   * reliably, while strictly enforcing `(userId, agentId, projectScope)` isolation.
   */
  search(scope: MemoryScope, query: string, limit = 8): MemorySearchHit[] {
    const trimmed = query.trim();
    if (trimmed === '') return [];
    const capped = Math.max(1, Math.min(limit, 50));
    const hits: MemorySearchHit[] = [];
    const seenOutputs = new Set<string>();

    // 1. FTS5 match over stage1_outputs within scope.
    const ftsQuery = buildFtsQuery(trimmed);
    if (ftsQuery !== null) {
      try {
        const rows = this.#db.prepare<[string, string, string, string, number], OutputRow>(
          'SELECT o.* FROM stage1_outputs_fts f '
          + 'JOIN stage1_outputs o ON o.session_id = f.session_id '
          + 'WHERE f.stage1_outputs_fts MATCH ? AND o.user_id = ? AND o.agent_id = ? AND o.project_scope = ? '
          + 'ORDER BY bm25(stage1_outputs_fts), o.usage_count DESC, o.source_updated_at DESC LIMIT ?',
        ).all(ftsQuery, scope.userId, scope.agentId, scope.projectScope, capped);
        for (const row of rows) {
          seenOutputs.add(row.session_id);
          hits.push({
            kind: 'summary', id: row.session_id, fileName: row.file_name, sessionId: row.session_id,
            cwd: row.cwd, projectScope: row.project_scope, provenance: row.provenance,
            snippet: extractSnippet(row.summary, trimmed), usageCount: row.usage_count, updatedAt: row.source_updated_at,
          });
        }
      } catch {
        // Malformed FTS syntax falls through to the deterministic substring pass.
      }
    }

    // 2. Deterministic substring pass (essential for CJK and punctuation tokens).
    const terms = queryTerms(trimmed);
    if (hits.length < capped && terms.length > 0) {
      const scoped = this.listOutputs(scope);
      for (const output of scoped) {
        if (hits.length >= capped) break;
        if (seenOutputs.has(output.sessionId)) continue;
        const haystack = (output.fileName + '\n' + output.slug + '\n' + output.summary).toLowerCase();
        if (terms.some(term => haystack.includes(term))) {
          seenOutputs.add(output.sessionId);
          hits.push({
            kind: 'summary', id: output.sessionId, fileName: output.fileName, sessionId: output.sessionId,
            cwd: output.cwd, projectScope: output.projectScope, provenance: output.provenance,
            snippet: extractSnippet(output.summary, trimmed), usageCount: output.usageCount, updatedAt: output.sourceUpdatedAt,
          });
        }
      }
    }

    // 3. Matching active notes in this project or user's global scope.
    if (hits.length < capped && terms.length > 0) {
      for (const note of this.activeNotesForScope(scope)) {
        if (hits.length >= capped) break;
        const haystack = (note.kind + '\n' + note.text + '\n' + (note.userQuote ?? '')).toLowerCase();
        if (terms.some(term => haystack.includes(term))) {
          hits.push({
            kind: 'note', id: note.noteId, fileName: null, sessionId: note.sessionId,
            cwd: null, projectScope: note.projectScope, provenance: note.provenance,
            snippet: extractSnippet(note.text, trimmed), usageCount: 0, updatedAt: note.createdAt,
          });
        }
      }
    }

    return hits;
  }

  /** Remove one session's memory (user "delete"). Returns the removed output, if any. */
  deleteOutput(sessionId: string): Stage1Output | null {
    return this.#db.transaction(() => {
      const row = this.#db.prepare<[string], OutputRow>('SELECT * FROM stage1_outputs WHERE session_id = ?').get(sessionId);
      this.#db.prepare('DELETE FROM stage1_outputs WHERE session_id = ?').run(sessionId);
      this.#deleteFts(sessionId);
      // A deleted memory must not come back from the same session on the next run:
      // generation for that session stays off until the user turns it on again.
      this.#db.prepare(
        'INSERT INTO session_flags (session_id, use_memory, generate_memory) VALUES (?, 1, 0) '
        + 'ON CONFLICT(session_id) DO UPDATE SET generate_memory = 0',
      ).run(sessionId);
      if (row !== undefined) {
        const scope = scopeOfRow(row);
        this.#scrubSummaryPointers(scope, [row.file_name, row.session_id]);
        this.#markScopeStale(scope);
      }
      return row === undefined ? null : outputFromRow(row);
    })();
  }

  /** Drop memory derived from sessions that no longer exist (the source was deleted). */
  async removeOrphansByCheck(exists: (sessionId: string) => Promise<boolean>): Promise<Stage1Output[]> {
    const removed: Stage1Output[] = [];
    for (const output of this.listOutputs()) {
      if (await exists(output.sessionId)) continue;
      this.deleteOutput(output.sessionId);
      this.#db.prepare('DELETE FROM stage1_jobs WHERE session_id = ?').run(output.sessionId);
      this.#db.prepare('DELETE FROM session_flags WHERE session_id = ?').run(output.sessionId);
      removed.push(output);
    }
    return removed;
  }

  /** Expire outputs that were never used and are older than the retention window. */
  pruneUnused(maxUnusedDays: number): number {
    const cutoff = this.#now() - maxUnusedDays * DAY_MS;
    return this.#db.transaction(() => {
      const stale = this.#db.prepare<[number, number], OutputRow>(
        'SELECT * FROM stage1_outputs WHERE COALESCE(last_usage, generated_at) < ? AND generated_at < ?',
      ).all(cutoff, cutoff);
      for (const row of stale) {
        this.#db.prepare('DELETE FROM stage1_outputs WHERE session_id = ?').run(row.session_id);
        this.#deleteFts(row.session_id);
        const scope = scopeOfRow(row);
        this.#scrubSummaryPointers(scope, [row.file_name, row.session_id]);
        this.#markScopeStale(scope);
      }
      return stale.length;
    })();
  }

  /**
   * Immediately strip pointer lines that reference a removed source from the injected
   * summary, so a deleted memory is never shown while re-consolidation is pending.
   * Prose claims elsewhere are cleaned up by the next consolidation (see phase2).
   */
  #scrubSummaryPointers(scope: MemoryScope, needles: readonly string[]): void {
    const current = this.summary(scope);
    if (current === null) return;
    const lines = current.text.split('\n');
    const kept: string[] = [];
    let dropIndented = false;
    for (const line of lines) {
      const isIndented = /^\s{2,}\S/.test(line);
      if (needles.some(needle => needle !== '' && line.includes(needle))) { dropIndented = true; continue; }
      if (dropIndented && isIndented) continue;
      dropIndented = false;
      kept.push(line);
    }
    const text = kept.join('\n');
    if (text === current.text) return;
    this.#db.prepare('UPDATE memory_summaries SET text = ?, input_signature = ? WHERE scope_key = ?')
      .run(text, 'stale:' + this.#now().toString(), current.scopeKey);
  }

  #markScopeStale(scope: MemoryScope): void {
    const key = scopeKey(scope);
    this.#db.prepare('UPDATE memory_summaries SET input_signature = ? WHERE scope_key = ?')
      .run('stale:' + this.#now().toString(), key);
  }

  #markIdentityStale(identity: MemoryIdentity): void {
    this.#db.prepare('UPDATE memory_summaries SET input_signature = ? WHERE user_id = ? AND agent_id = ?')
      .run('stale:' + this.#now().toString(), identity.userId, identity.agentId);
  }

  #syncFts(sessionId: string, fileName: string, slug: string, summary: string): void {
    this.#deleteFts(sessionId);
    this.#db.prepare('INSERT INTO stage1_outputs_fts (session_id, file_name, slug, summary) VALUES (?, ?, ?, ?)')
      .run(sessionId, fileName, slug, summary);
  }

  #deleteFts(sessionId: string): void {
    this.#db.prepare('DELETE FROM stage1_outputs_fts WHERE session_id = ?').run(sessionId);
  }

  // ---- notes ----------------------------------------------------------------

  #noteControl(action: 'note_added' | 'note_retracted' | 'scope_cleared' | 'all_cleared', id?: string): void {
    observe(this.#diagnostics, { sessionId: MEMORY_BACKGROUND, purpose: 'memory' }, 'control.changed', e => ({
      control: 'memory', action, note: id ? e.ref(id) : null,
    }));
  }

  addNote(input: {
    readonly kind: NoteKind;
    readonly text: string;
    readonly sessionId: string | null;
    readonly scope?: MemoryScope;
    readonly provenance?: NoteProvenance;
    readonly userQuote?: string | null;
  }): MemoryNote {
    const scope = input.scope ?? {
      ...DEFAULT_MEMORY_IDENTITY,
      projectScope: GLOBAL_PROJECT_SCOPE,
    };
    const note: MemoryNote = {
      noteId: randomUUID(),
      userId: scope.userId,
      agentId: scope.agentId,
      projectScope: scope.projectScope,
      kind: input.kind,
      provenance: input.provenance ?? 'user_note',
      text: input.text,
      userQuote: input.userQuote ?? null,
      sessionId: input.sessionId,
      createdAt: this.#now(),
    };
    this.#db.transaction(() => {
      this.#db.prepare(
        'INSERT INTO notes (note_id, user_id, agent_id, project_scope, kind, provenance, text, user_quote, session_id, created_at) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(note.noteId, note.userId, note.agentId, note.projectScope, note.kind, note.provenance,
        note.text, note.userQuote, note.sessionId, note.createdAt);
      // A plain addition changes the next input signature without withdrawing
      // the prior basis. Corrections and forget requests invalidate that basis.
      if (note.kind === 'remember') return;
      if (note.projectScope === GLOBAL_PROJECT_SCOPE) {
        this.#markIdentityStale({ userId: note.userId, agentId: note.agentId });
      } else {
        this.#markScopeStale(scope);
      }
    })();
    this.#noteControl('note_added', note.noteId);
    return note;
  }

  activeNotes(scope?: MemoryScope): MemoryNote[] {
    if (scope === undefined) {
      return this.#db.prepare<[], NoteRow>(
        'SELECT note_id, user_id, agent_id, project_scope, kind, provenance, text, user_quote, session_id, created_at '
        + 'FROM notes WHERE retracted_at IS NULL ORDER BY created_at ASC, note_id ASC',
      ).all().map(noteFromRow);
    }
    return this.activeNotesForScope(scope);
  }

  /** Active notes applicable to a concrete project scope (project notes + user's global notes). */
  activeNotesForScope(scope: MemoryScope): MemoryNote[] {
    return this.#db.prepare<[string, string, string, string], NoteRow>(
      'SELECT note_id, user_id, agent_id, project_scope, kind, provenance, text, user_quote, session_id, created_at '
      + 'FROM notes WHERE retracted_at IS NULL AND user_id = ? AND agent_id = ? AND project_scope IN (?, ?) '
      + 'ORDER BY created_at ASC, note_id ASC',
    ).all(scope.userId, scope.agentId, scope.projectScope, GLOBAL_PROJECT_SCOPE).map(noteFromRow);
  }

  retractNote(noteId: string): boolean {
    const retracted = this.#db.transaction(() => {
      const row = this.#db.prepare<[string], NoteRow>(
        'SELECT note_id, user_id, agent_id, project_scope, kind, provenance, text, user_quote, session_id, created_at FROM notes WHERE note_id = ? AND retracted_at IS NULL',
      ).get(noteId);
      if (row === undefined) return false;
      this.#db.prepare('UPDATE notes SET retracted_at = ? WHERE note_id = ? AND retracted_at IS NULL').run(this.#now(), noteId);
      if (row.project_scope === GLOBAL_PROJECT_SCOPE) {
        this.#markIdentityStale({ userId: row.user_id, agentId: row.agent_id });
      } else {
        this.#markScopeStale({ userId: row.user_id, agentId: row.agent_id, projectScope: row.project_scope });
      }
      return true;
    })();
    if (retracted) this.#noteControl('note_retracted', noteId);
    return retracted;
  }

  // ---- phase 2 --------------------------------------------------------------

  /** Every concrete `(userId, agentId, projectScope)` that currently has outputs, notes (including global), or a summary. */
  listKnownScopes(): MemoryScope[] {
    const rows = this.#db.prepare<[], { user_id: string; agent_id: string; project_scope: string }>(
      'SELECT user_id, agent_id, project_scope FROM stage1_outputs '
      + 'UNION SELECT user_id, agent_id, project_scope FROM memory_summaries '
      + 'UNION SELECT user_id, agent_id, project_scope FROM notes WHERE retracted_at IS NULL',
    ).all();
    const seen = new Map<string, MemoryScope>();
    for (const row of rows) {
      const scope: MemoryScope = { userId: row.user_id, agentId: row.agent_id, projectScope: row.project_scope };
      seen.set(scopeKey(scope), scope);
    }
    return [...seen.values()];
  }

  /**
   * Eligible inputs for one scope: skip outputs whose sessions opted out of
   * generation or whose last use (or creation, if never used) fell outside the
   * retention window; rank by usage count, then recency (codex phase-2 rules).
   */
  selectPhase2Inputs(scope: MemoryScope, max: number, maxUnusedDays: number): Stage1Output[] {
    const cutoff = this.#now() - maxUnusedDays * DAY_MS;
    return this.#db.prepare<[string, string, string, number, number], OutputRow>(
      'SELECT o.* FROM stage1_outputs o LEFT JOIN session_flags f ON f.session_id = o.session_id '
      + 'WHERE o.user_id = ? AND o.agent_id = ? AND o.project_scope = ? '
      + 'AND COALESCE(f.generate_memory, 1) = 1 AND COALESCE(o.last_usage, o.generated_at) >= ? '
      + 'ORDER BY o.usage_count DESC, COALESCE(o.last_usage, o.generated_at) DESC, o.session_id ASC LIMIT ?',
    ).all(scope.userId, scope.agentId, scope.projectScope, cutoff, max).map(outputFromRow);
  }

  summary(scope: MemoryScope): StoredSummary | null {
    const row = this.#db.prepare<[string], SummaryRow>(
      'SELECT scope_key, user_id, agent_id, project_scope, text, input_signature, generated_at FROM memory_summaries WHERE scope_key = ?',
    ).get(scopeKey(scope));
    return row === undefined ? null : summaryFromRow(row);
  }

  listSummaries(): ScopedSummaryRecord[] {
    return this.#db.prepare<[], SummaryRow>(
      'SELECT scope_key, user_id, agent_id, project_scope, text, input_signature, generated_at FROM memory_summaries ORDER BY generated_at DESC',
    ).all().map(summaryFromRow);
  }

  /** Older stores can contain a summary committed after a source was withdrawn.
   * A non-stale signature alone cannot rule out that race. */
  missingSummarySource(scope: MemoryScope): boolean {
    return this.#db.prepare<[string], { missing: number }>(`
      SELECT 1 AS missing FROM phase2_baseline b
      WHERE b.scope_key = ? AND (
        (b.kind = 'note' AND NOT EXISTS (
          SELECT 1 FROM notes n WHERE n.note_id = b.item_id AND n.retracted_at IS NULL
        )) OR
        (b.kind = 'summary' AND NOT EXISTS (
          SELECT 1 FROM stage1_outputs s WHERE s.session_id = b.item_id
        ))
      ) LIMIT 1
    `).get(scopeKey(scope)) !== undefined;
  }

  baselineItems(scope: MemoryScope): Phase2Item[] {
    return this.#db.prepare<[string], { kind: 'summary' | 'note'; item_id: string; label: string; content_hash: string }>(
      'SELECT kind, item_id, label, content_hash FROM phase2_baseline WHERE scope_key = ? ORDER BY kind, item_id',
    ).all(scopeKey(scope)).map(row => ({ kind: row.kind, id: row.item_id, label: row.label, hash: row.content_hash }));
  }

  claimPhase2(scope: MemoryScope, leaseSeconds: number): string | null {
    const now = this.#now();
    const owner = randomUUID();
    const key = scopeKey(scope);
    return this.#db.transaction(() => {
      const job = this.#db.prepare<[string], { status: string; lease_expires_at: number | null; retry_after: number | null }>(
        'SELECT status, lease_expires_at, retry_after FROM phase2_jobs WHERE scope_key = ?',
      ).get(key);
      if (job?.status === 'running' && (job.lease_expires_at ?? 0) > now) return null;
      if (job?.status === 'failed' && (job.retry_after ?? 0) > now) return null;
      this.#db.prepare(
        "INSERT INTO phase2_jobs (scope_key, status, lease_owner, lease_expires_at) VALUES (?, 'running', ?, ?) "
        + "ON CONFLICT(scope_key) DO UPDATE SET status = 'running', lease_owner = excluded.lease_owner, lease_expires_at = excluded.lease_expires_at, "
        + 'retry_after = NULL, last_error = NULL',
      ).run(key, owner, now + leaseSeconds * 1000);
      return owner;
    })();
  }

  /** Atomically check both the lease and the input versions before replacing the summary. */
  finishPhase2Success(
    scope: MemoryScope,
    owner: string,
    result: { readonly text: string; readonly signature: string; readonly items: readonly Phase2Item[] },
    unchanged?: () => boolean,
  ): boolean {
    const now = this.#now();
    const key = scopeKey(scope);
    return this.#db.transaction(() => {
      if (!this.#ownsPhase2(key, owner)) return false;
      if (unchanged && !unchanged()) {
        // No retry or backoff for superseded work. A later explicit run can claim the new inputs.
        this.#db.prepare('DELETE FROM phase2_jobs WHERE scope_key = ? AND lease_owner = ?').run(key, owner);
        return false;
      }
      this.#db.prepare(
        'INSERT INTO memory_summaries (scope_key, user_id, agent_id, project_scope, text, input_signature, generated_at) VALUES (?, ?, ?, ?, ?, ?, ?) '
        + 'ON CONFLICT(scope_key) DO UPDATE SET text = excluded.text, input_signature = excluded.input_signature, generated_at = excluded.generated_at',
      ).run(key, scope.userId, scope.agentId, scope.projectScope, result.text, result.signature, now);
      this.#db.prepare('DELETE FROM phase2_baseline WHERE scope_key = ?').run(key);
      const insert = this.#db.prepare('INSERT INTO phase2_baseline (scope_key, kind, item_id, label, content_hash) VALUES (?, ?, ?, ?, ?)');
      for (const item of result.items) insert.run(key, item.kind, item.id, item.label, item.hash);
      this.#db.prepare("UPDATE phase2_jobs SET status = 'succeeded', lease_owner = NULL, lease_expires_at = NULL, finished_at = ? WHERE scope_key = ?")
        .run(now, key);
      return true;
    })();
  }

  finishPhase2Unchanged(scope: MemoryScope, owner: string): boolean {
    const key = scopeKey(scope);
    return this.#db.transaction(() => {
      if (!this.#ownsPhase2(key, owner)) return false;
      this.#db.prepare("UPDATE phase2_jobs SET status = 'succeeded', lease_owner = NULL, lease_expires_at = NULL, finished_at = ? WHERE scope_key = ?")
        .run(this.#now(), key);
      return true;
    })();
  }

  failPhase2(scope: MemoryScope, owner: string, error: string, retryDelaySeconds: number): boolean {
    const key = scopeKey(scope);
    return this.#db.transaction(() => {
      if (!this.#ownsPhase2(key, owner)) return false;
      const now = this.#now();
      this.#db.prepare(
        "UPDATE phase2_jobs SET status = 'failed', lease_owner = NULL, lease_expires_at = NULL, last_error = ?, retry_after = ?, finished_at = ? WHERE scope_key = ?",
      ).run(error.slice(0, 500), now + retryDelaySeconds * 1000, now, key);
      return true;
    })();
  }

  #ownsPhase2(key: string, owner: string): boolean {
    return this.#db.prepare<[string, string], { x: number }>(
      "SELECT 1 AS x FROM phase2_jobs WHERE scope_key = ? AND lease_owner = ? AND status = 'running'",
    ).get(key, owner) !== undefined;
  }

  // ---- audit / traceability -------------------------------------------------

  recordAudit(input: {
    readonly sessionId: string;
    readonly runId?: string | null;
    readonly scope: MemoryScope;
    readonly kind: MemoryAuditKind;
    readonly targetId?: string | null;
    readonly detail?: Record<string, unknown>;
  }): MemoryAuditEntry {
    const entry: MemoryAuditEntry = {
      eventId: randomUUID(),
      sessionId: input.sessionId,
      runId: input.runId ?? null,
      scopeKey: scopeKey(input.scope),
      kind: input.kind,
      targetId: input.targetId ?? null,
      detail: input.detail ?? {},
      createdAt: this.#now(),
    };
    this.#db.prepare(
      'INSERT INTO session_audit (event_id, session_id, run_id, scope_key, kind, target_id, detail_json, created_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(entry.eventId, entry.sessionId, entry.runId, entry.scopeKey, entry.kind, entry.targetId,
      JSON.stringify(entry.detail), entry.createdAt);
    return entry;
  }

  listAudit(sessionId: string, runId?: string): MemoryAuditEntry[] {
    const filter = runId === undefined ? '' : ' AND run_id = ?';
    return this.#db.prepare<unknown[], AuditRow>(
      'SELECT event_id, session_id, run_id, scope_key, kind, target_id, detail_json, created_at FROM session_audit' +
      ' WHERE session_id = ?' + filter + ' ORDER BY created_at ASC, event_id ASC',
    ).all(sessionId, ...(runId === undefined ? [] : [runId])).map(row => ({
      eventId: row.event_id,
      sessionId: row.session_id,
      runId: row.run_id,
      scopeKey: row.scope_key,
      kind: row.kind,
      targetId: row.target_id,
      detail: safeParseObject(row.detail_json),
      createdAt: row.created_at,
    }));
  }

  /** Everything the user can see (globally or within one scope), deleted in one transaction. */
  deleteAll(scope?: MemoryScope): void {
    this.#db.transaction(() => {
      if (scope === undefined) {
        for (const table of ['stage1_outputs', 'stage1_outputs_fts', 'stage1_jobs', 'notes', 'memory_summaries', 'phase2_baseline', 'phase2_jobs', 'session_audit']) {
          this.#db.prepare('DELETE FROM ' + table).run();
        }
        return;
      }
      const key = scopeKey(scope);
      const outputs = this.listOutputs(scope);
      for (const output of outputs) this.#deleteFts(output.sessionId);
      this.#db.prepare('DELETE FROM stage1_outputs WHERE user_id = ? AND agent_id = ? AND project_scope = ?')
        .run(scope.userId, scope.agentId, scope.projectScope);
      this.#db.prepare('DELETE FROM stage1_jobs WHERE user_id = ? AND agent_id = ? AND project_scope = ?')
        .run(scope.userId, scope.agentId, scope.projectScope);
      this.#db.prepare('DELETE FROM notes WHERE user_id = ? AND agent_id = ? AND project_scope = ?')
        .run(scope.userId, scope.agentId, scope.projectScope);
      this.#db.prepare('DELETE FROM memory_summaries WHERE scope_key = ?').run(key);
      this.#db.prepare('DELETE FROM phase2_baseline WHERE scope_key = ?').run(key);
      this.#db.prepare('DELETE FROM phase2_jobs WHERE scope_key = ?').run(key);
      this.#db.prepare('DELETE FROM session_audit WHERE scope_key = ?').run(key);
    })();
    this.#noteControl(scope ? 'scope_cleared' : 'all_cleared');
  }
}

export function diffItems(baseline: readonly Phase2Item[], current: readonly Phase2Item[]): Phase2Diff {
  const before = new Map(baseline.map(item => [item.kind + ':' + item.id, item]));
  const after = new Map(current.map(item => [item.kind + ':' + item.id, item]));
  const added: Phase2Item[] = [];
  const changed: Phase2Item[] = [];
  for (const [key, item] of after) {
    const previous = before.get(key);
    if (previous === undefined) added.push(item);
    else if (previous.hash !== item.hash) changed.push(item);
  }
  const removed = [...before].filter(([key]) => !after.has(key)).map(([, item]) => item);
  return { added, changed, removed };
}

export function outputFileName(updatedAt: number, sessionId: string, slug: string): string {
  const stamp = new Date(updatedAt).toISOString().slice(0, 19).replace(/:/g, '-');
  return stamp + '-' + sessionId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8) + '-' + slug + '.md';
}

export function sanitizeSlug(raw: string): string {
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '');
  return slug === '' ? 'session' : slug;
}

function isClaimable(job: JobRow, sessionUpdatedAt: number, now: number): boolean {
  switch (job.status) {
    case 'running': return (job.lease_expires_at ?? 0) <= now;
    case 'failed': return (job.retry_after ?? 0) <= now;
    default: return job.source_updated_at < sessionUpdatedAt;
  }
}

function scopeOfRow(row: { user_id: string; agent_id: string; project_scope: string }): MemoryScope {
  return { userId: row.user_id, agentId: row.agent_id, projectScope: row.project_scope };
}

function outputFromRow(row: OutputRow): Stage1Output {
  return {
    sessionId: row.session_id,
    cwd: row.cwd,
    userId: row.user_id,
    agentId: row.agent_id,
    projectScope: row.project_scope,
    sourceSessionId: row.source_session_id,
    provenance: row.provenance,
    sourceUpdatedAt: row.source_updated_at,
    generatedAt: row.generated_at,
    slug: row.slug,
    fileName: row.file_name,
    summary: row.summary,
    usageCount: row.usage_count,
    lastUsage: row.last_usage,
  };
}

function noteFromRow(row: NoteRow): MemoryNote {
  return {
    noteId: row.note_id,
    userId: row.user_id,
    agentId: row.agent_id,
    projectScope: row.project_scope,
    kind: row.kind,
    provenance: row.provenance,
    text: row.text,
    userQuote: row.user_quote,
    sessionId: row.session_id,
    createdAt: row.created_at,
  };
}

function summaryFromRow(row: SummaryRow): StoredSummary {
  return {
    scope: scopeOfRow(row),
    scopeKey: row.scope_key,
    text: row.text,
    inputSignature: row.input_signature,
    generatedAt: row.generated_at,
  };
}

function queryTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/\s+/u).map(term => term.trim()).filter(Boolean))];
}

function buildFtsQuery(query: string): string | null {
  const tokens = query.split(/[\s/\\.,:;!?()[\]{}"'`~@#$%^&*+=|<>-]+/u)
    .map(token => token.trim())
    .filter(token => token.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map(token => '"' + token.replace(/"/g, '""') + '"').join(' OR ');
}

function extractSnippet(text: string, query: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= 240) return compact;
  const lower = compact.toLowerCase();
  const terms = queryTerms(query);
  let pos = -1;
  for (const term of terms) {
    pos = lower.indexOf(term);
    if (pos !== -1) break;
  }
  if (pos === -1) return compact.slice(0, 237) + '…';
  const start = Math.max(0, pos - 70);
  const end = Math.min(compact.length, start + 240);
  return (start > 0 ? '…' : '') + compact.slice(start, end) + (end < compact.length ? '…' : '');
}

function safeParseObject(json: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
