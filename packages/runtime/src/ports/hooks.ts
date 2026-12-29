import type { CompactionCheckpoint, CompactionSkipReason } from '../domain/compaction.js';
import type { CompactionTrigger } from '../domain/events.js';
import type { JsonValue } from '../domain/json.js';
import type { FinishReason } from '../domain/messages.js';
import type { RunStatus } from '../domain/run.js';
import type { ToolResult } from './tools.js';

export interface HookGateDecision {
  readonly decision: 'allow' | 'block';
  readonly reason?: string | null;
  readonly additionalContext?: string | null;
  /** Explicit PreToolUse rewrite. Runtime snapshots and revalidates this
   * against the tool schema before policy, approval or adapter preparation. */
  readonly updatedInput?: JsonValue | undefined;
  /** Optional PreToolUse override for prompts. Policy denials always win. */
  readonly permissionDecision?: 'allow' | 'deny' | 'ask' | undefined;
}

export interface PostToolHookDecision {
  readonly additionalContext?: string | null;
  readonly feedback?: string | null;
}

/**
 * Runtime lifecycle hook boundary. Implementations (command execution, trust
 * verification, config loading, logging) stay in the server adapter layer;
 * the Runtime remains independent of OS processes and storage.
 */
export interface LifecycleHookPort {
  beforeUserPrompt?(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly requestId: string;
    readonly text: string;
    readonly signal: AbortSignal;
  }): Promise<HookGateDecision>;

  beforeToolUse?(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly toolCallId: string;
    readonly parentToolCallId: string | null;
    readonly toolName: string;
    readonly input: JsonValue;
    readonly signal: AbortSignal;
  }): Promise<HookGateDecision>;

  afterToolUse?(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly toolCallId: string;
    readonly parentToolCallId: string | null;
    readonly toolName: string;
    readonly input: JsonValue;
    readonly result: ToolResult;
    readonly signal: AbortSignal;
  }): Promise<PostToolHookDecision>;

  beforeCompact?(input: {
    readonly sessionId: string;
    readonly runId: string | null;
    readonly compactionId: string;
    readonly trigger: CompactionTrigger;
    readonly durableMessages: number;
    readonly estimatedTokens: number;
    readonly signal: AbortSignal;
  }): Promise<HookGateDecision>;

  afterCompact?(input: {
    readonly sessionId: string;
    readonly runId: string | null;
    readonly compactionId: string;
    readonly trigger: CompactionTrigger;
    readonly status: 'completed' | 'skipped' | 'failed' | 'cancelled';
    readonly checkpoint?: CompactionCheckpoint | null;
    readonly skipReason?: CompactionSkipReason | null;
    readonly reason?: string | null;
    readonly signal: AbortSignal;
  }): Promise<void>;

  onStop?(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly status: Extract<RunStatus, 'completed' | 'failed' | 'cancelled' | 'interrupted'>;
    readonly reason: string | null;
    readonly finishReason: FinishReason | null;
  }): Promise<HookGateDecision | void>;

  onNotification?(input: {
    readonly sessionId: string;
    readonly runId: string | null;
    readonly kind: string;
    readonly message: string;
    readonly detail?: JsonValue;
  }): Promise<void>;
}
