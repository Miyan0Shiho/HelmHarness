import type { SerializedError } from './errors.js';

/**
 * A checkpoint summarizes durable history up to `cutIndex` (exclusive).
 * The full message list is never deleted; the provider only sees
 * [summary, ...messages.slice(cutIndex)].
 */
export interface CompactionCheckpoint {
  readonly checkpointId: string;
  readonly sessionId: string;
  /** Cumulative summary of every message before `cutIndex`. */
  readonly summary: string;
  /** Absolute index into the durable history; always a closed tool boundary. */
  readonly cutIndex: number;
  /** Number of durable messages covered by the summary. */
  readonly coveredMessages: number;
  readonly createdAt: number;
  readonly estimatedTokensBefore: number;
  readonly estimatedTokensAfter: number;
}

export type CompactionSkipReason =
  | 'no_history'
  | 'not_enough_history'
  | 'no_closed_boundary'
  | 'history_incomplete'
  | 'empty_summary'
  | 'no_shrink'
  | 'hook_blocked';

export type CompactionOutcome =
  | {
      readonly status: 'compacted';
      readonly compactionId: string;
      readonly sessionId: string;
      readonly checkpoint: CompactionCheckpoint;
    }
  | {
      readonly status: 'skipped';
      readonly compactionId: string;
      readonly sessionId: string;
      readonly reason: CompactionSkipReason;
    }
  | {
      readonly status: 'failed';
      readonly compactionId: string;
      readonly sessionId: string;
      readonly error: SerializedError;
    }
  | {
      readonly status: 'cancelled';
      readonly compactionId: string;
      readonly sessionId: string;
    };
