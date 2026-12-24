import type { SerializedError } from './errors.js';
import type { JsonValue } from './json.js';
import type { FinishReason } from './messages.js';

/**
 * Run lifecycle. The first six states are the only states a run may hold.
 * Terminal states can never be overwritten by a late provider/tool result.
 */
export type RunStatus =
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export function isTerminalStatus(status: RunStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'interrupted';
}

export interface RunRecord {
  readonly runId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly status: RunStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly error: SerializedError | null;
  /** Older store implementations may omit the provider's terminal reason. */
  readonly finishReason?: FinishReason | null;
}

export interface RunOutcome {
  readonly runId: string;
  readonly sessionId: string;
  readonly status: RunStatus;
  readonly error: SerializedError | null;
  readonly finishReason: FinishReason | null;
}

export type ApprovalDecision = 'approved' | 'denied' | 'cancelled';

export interface ApprovalRequest {
  readonly approvalId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: JsonValue;
  readonly createdAt: number;
}
