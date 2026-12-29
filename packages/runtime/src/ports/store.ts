import type { CompactionCheckpoint, CompactionOutcome } from '../domain/compaction.js';
import type { RuntimeEvent, StoredRuntimeEvent } from '../domain/events.js';
import type { HistoryMessage } from '../domain/messages.js';
import type { RunRecord } from '../domain/run.js';

/**
 * Durable state of one session as seen by the Runtime.
 *
 * Recovery belongs to the Store adapter, not to the Runtime. On startup an
 * adapter must mark unfinished runs `interrupted`, close incomplete tool
 * result groups, and expire pending approvals. The Runtime never replays
 * external actions by itself.
 */
export interface SessionSnapshot {
  readonly sessionId: string;
  /** Complete durable history, in order. Never truncated by compaction. */
  readonly messages: readonly HistoryMessage[];
  /** Latest compaction checkpoint, or null when history is fully visible. */
  readonly checkpoint: CompactionCheckpoint | null;
  /** Store view of the session's active run, if any. */
  readonly activeRun: RunRecord | null;
}

export interface ReserveRunInput {
  readonly runId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly at: number;
}

/**
 * Atomic outcome of reserving a run:
 * - `created`: this caller owns the new run;
 * - `existing`: (sessionId, requestId) was already reserved, return that identity;
 * - `busy`: another request is active in this session.
 */
export type ReserveRunResult =
  | { readonly kind: 'created'; readonly run: RunRecord }
  | { readonly kind: 'existing'; readonly run: RunRecord }
  | { readonly kind: 'busy'; readonly activeRun: RunRecord };

export interface ReserveCompactionInput {
  readonly sessionId: string;
  readonly requestId: string;
  readonly compactionId: string;
  readonly at: number;
}

export type ReserveCompactionResult =
  | { readonly kind: 'created' }
  | { readonly kind: 'existing'; readonly outcome: CompactionOutcome }
  | { readonly kind: 'busy'; readonly compactionId: string };

/**
 * Persistence port implemented by the server (SQLite) and by test doubles.
 * `appendEvent` must be durable when it resolves; the Runtime publishes an
 * event to subscribers only after that resolution.
 */
export interface Store {
  loadSession(sessionId: string): Promise<SessionSnapshot>;
  reserveRun(input: ReserveRunInput): Promise<ReserveRunResult>;
  /** Reserve before any manual compaction hook or model call. Adapters
   * without this port only deduplicate within a single runtime instance. */
  reserveCompaction?(input: ReserveCompactionInput): Promise<ReserveCompactionResult>;
  appendEvent(event: RuntimeEvent): Promise<StoredRuntimeEvent>;
}
