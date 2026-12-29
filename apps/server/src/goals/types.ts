import type { JsonValue } from '@helmharness/runtime';

/** The durable lifecycle states of one persistent goal. */
export type GoalStatus = 'active' | 'paused' | 'blocked' | 'complete' | 'cancelled';

export const GOAL_STATUSES: readonly GoalStatus[] = ['active', 'paused', 'blocked', 'complete', 'cancelled'];

export interface GoalProgressEntry {
  readonly at: number;
  readonly note: string;
}

export interface GoalEvidence {
  readonly at: number;
  readonly kind: string;
  readonly summary: string;
  readonly details: string | null;
}

/**
 * Durable goal state. Revision is a compare-and-set token: every mutation
 * increments it, and a writer must present the revision it read.
 */
export interface GoalRecord {
  readonly goalId: string;
  readonly sessionId: string;
  readonly objective: string;
  /** The user's own request that authorized creating this goal. */
  readonly sourceRequest: string;
  readonly status: GoalStatus;
  readonly revision: number;
  readonly roundsUsed: number;
  readonly maxRounds: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly progress: readonly GoalProgressEntry[];
  readonly blockers: readonly string[];
  readonly evidence: readonly GoalEvidence[];
  readonly completionSummary: string | null;
  readonly blockedReason: string | null;
}

export type GoalErrorCode =
  | 'GOAL_NOT_FOUND'
  | 'GOAL_EXISTS'
  | 'GOAL_REVISION_CONFLICT'
  | 'GOAL_TRANSITION_INVALID'
  | 'GOAL_EVIDENCE_REQUIRED'
  | 'GOAL_BUDGET_EXHAUSTED'
  | 'GOAL_INPUT_INVALID'
  | 'GOAL_STORE_FAILURE';

export class GoalStoreError extends Error {
  readonly code: GoalErrorCode;
  readonly details: { readonly [key: string]: JsonValue };

  constructor(code: GoalErrorCode, message: string, details: { readonly [key: string]: JsonValue } = {}) {
    super(message);
    this.name = 'GoalStoreError';
    this.code = code;
    this.details = details;
  }
}

export type GoalUpdateAction =
  | { readonly kind: 'edit'; readonly objective: string }
  | { readonly kind: 'progress'; readonly note: string }
  | { readonly kind: 'blocked'; readonly reason: string }
  | { readonly kind: 'pause' }
  | { readonly kind: 'resume' }
  | { readonly kind: 'cancel'; readonly reason?: string | undefined }
  | {
    readonly kind: 'complete';
    readonly summary: string;
    readonly evidence: readonly GoalEvidenceInput[];
  };

export interface GoalEvidenceInput {
  readonly kind: string;
  readonly summary: string;
  readonly details?: string | undefined;
}

export interface CreateGoalInput {
  readonly goalId?: string;
  readonly sessionId: string;
  readonly objective: string;
  readonly sourceRequest: string;
  readonly maxRounds?: number;
  readonly at?: number;
}

export interface UpdateGoalInput {
  readonly sessionId: string;
  readonly goalId: string;
  readonly expectedRevision: number;
  readonly action: GoalUpdateAction;
  readonly at?: number;
}

export interface RecordGoalRoundInput {
  readonly sessionId: string;
  readonly goalId: string;
  readonly expectedRevision: number;
  /** Provided by the driver when the outcome must be reconciled after a restart. */
  readonly requestId?: string;
  readonly at?: number;
}

export interface SetGoalBudgetInput {
  readonly sessionId: string;
  readonly goalId: string;
  readonly expectedRevision: number;
  readonly maxRounds: number;
  readonly at?: number;
}

/** Default continuation budget, visible through get_goal and adjustable by the host. */
export const DEFAULT_GOAL_MAX_ROUNDS = 20;
export const MAX_GOAL_ROUNDS = 1000;
