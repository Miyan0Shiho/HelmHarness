import type {
  ApprovalDecision,
  CompactionSkipReason,
  CompactionTrigger,
  ContextBudgetSnapshot,
  FinishReason,
  RunStatus,
  SerializedError,
  TokenUsage,
} from '@helmharness/runtime';
import type { MemoryAuditEntry, PipelineReport } from '../memory/index.ts';

/**
 * Distinguishes provider-returned billing/token telemetry from local heuristic
 * estimates and genuinely missing data.
 */
export type UsageProvenance = 'provider' | 'estimated' | 'missing';

export interface ContextBreakdownTrace {
  readonly baseSystemTokens: number;
  readonly instructionTokens: number;
  readonly memoryTokens: number;
  readonly memorySource: 'step' | 'unknown';
  readonly hookTailTokens: number;
  readonly toolTokens: number;
  readonly historyTokens: number;
  readonly totalInputTokens: number;
  readonly availableInputTokens: number;
  readonly contextWindowTokens: number;
  readonly reservedOutputTokens: number;
  readonly safetyMarginTokens: number;
  readonly utilizationRatio: number;
}

export interface ModelCallTrace {
  readonly step: number;
  readonly seq: number;
  readonly at: number;
  readonly model: string | null;
  readonly providerId: string | null;
  readonly latencyMs: number | null;
  readonly finishReason: FinishReason;
  readonly toolCallCount: number;
  readonly usageSource: UsageProvenance;
  readonly providerUsage: TokenUsage | null;
  readonly estimatedInputTokens: number | null;
  readonly estimatedOutputTokens: number;
  readonly cachedPromptTokens: number | null;
  readonly cacheMissPromptTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly reasoningTokens: number | null;
  readonly estimatedCostUsd: number | null;
  readonly estimatedCostCny: number | null;
  readonly cacheSavingsUsd: number | null;
  readonly contextBreakdown: ContextBreakdownTrace | null;
}

export interface ToolCallTrace {
  readonly toolCallId: string;
  readonly parentToolCallId: string | null;
  readonly toolName: string;
  readonly execution: 'returned' | 'execution_error' | 'denied' | 'cancelled' | 'not_started' | 'pending' | 'inherited' | 'unknown';
  readonly executionMs: number | null;
  readonly returnToJournalMs: number | null;
  readonly journalDurationMs: number | null;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly durationMs: number | null;
  readonly approvalId: string | null;
  readonly approvalDecision: ApprovalDecision | null;
  readonly isError: boolean;
  readonly isRetry: boolean;
  readonly retryOfToolCallId: string | null;
  readonly outputChars: number;
}

export interface CompactionTrace {
  readonly compactionId: string;
  readonly runId: string | null;
  readonly trigger: CompactionTrigger | 'unknown';
  readonly status: 'started' | 'completed' | 'skipped' | 'failed' | 'cancelled';
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly durationMs: number | null;
  readonly durableMessages: number | null;
  readonly estimatedTokensBefore: number | null;
  readonly estimatedTokensAfter: number | null;
  readonly tokenDelta: number | null;
  readonly cutIndex: number | null;
  readonly skipReason: CompactionSkipReason | null;
  readonly errorMessage: string | null;
  readonly budgetBefore: ContextBudgetSnapshot | null;
}

export interface MemoryObservationTrace {
  /** Search queries executed and total matched hits (检索命中). */
  readonly searchCalls: number;
  readonly searchHits: number;
  /** Prompt-injected summaries/notes (实际注入). */
  readonly injectionCount: number;
  readonly injectedBytes: number;
  readonly injectedEstimatedTokens: number;
  /** Explicit memory_read / source-quote lookups. */
  readonly readCount: number;
  /** Explicit citations observed in assistant output (可观察的引用). */
  readonly citationCount: number;
  readonly citedTargets: readonly string[];
  /** Explicit memory_note mutations recorded during this run. */
  readonly noteCount: number;
  /** Explicit epistemic boundary: injection alone never proves model adoption. */
  readonly adoptionBoundaryNote: string;
  readonly entries: readonly MemoryAuditEntry[];
}

export interface HookObservationEntry {
  readonly executionId: string;
  readonly hookId: string;
  readonly event: string;
  readonly source: 'user' | 'project';
  readonly mode: 'sync' | 'async';
  readonly sessionId: string;
  readonly runId: string | null;
  readonly toolName: string | null;
  readonly toolCallId: string | null;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly outcome: 'allowed' | 'blocked' | 'modified' | 'error' | 'timeout' | 'cancelled' | 'untrusted_skipped';
  readonly blocked: boolean;
  readonly reason: string | null;
  readonly addedContextChars: number;
  readonly errorMessage: string | null;
}

export interface RunObservabilityTotals {
  readonly modelCalls: number;
  readonly providerReportedCalls: number;
  readonly estimatedOnlyCalls: number;
  readonly missingUsageCalls: number;
  readonly providerPromptTokens: number;
  readonly providerCompletionTokens: number;
  readonly providerTotalTokens: number;
  readonly providerReasoningTokens: number | null;
  readonly providerCachedPromptTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly estimatedCostUsd: number | null;
  readonly estimatedCostCny: number | null;
  readonly cacheSavingsUsd: number | null;
  readonly estimatedInputTokens: number;
  readonly estimatedOutputTokens: number;
  readonly totalLatencyMs: number;
  readonly measuredLatencyCalls: number;
  readonly avgLatencyMs: number | null;
  readonly toolCalls: number;
  readonly subcalls: number;
  readonly toolFailures: number;
  readonly toolsNotStarted: number;
  readonly toolDenials: number;
  readonly toolRetries: number;
  readonly compactionCount: number;
  readonly hookCalls: number;
  readonly hookBlocked: number;
  readonly hookDurationMs: number;
}

export interface RunObservabilityTrace {
  readonly diagnostics?: import('@helmharness/contracts').TraceOverview;
  readonly runId: string;
  readonly sessionId: string;
  readonly requestId: string | null;
  readonly status: RunStatus | 'unknown';
  readonly stopReason: string | null;
  readonly inherited: boolean;
  readonly finishReason: FinishReason | null;
  readonly error: SerializedError | null;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly durationMs: number | null;
  readonly totals: RunObservabilityTotals;
  readonly modelCalls: readonly ModelCallTrace[];
  readonly tools: readonly ToolCallTrace[];
  readonly compactions: readonly CompactionTrace[];
  readonly memory: MemoryObservationTrace;
  readonly hooks: readonly HookObservationEntry[];
}

export interface SessionObservabilityView {
  /** Independent of the legacy assistant-turn totals. */
  readonly diagnostics?: import('@helmharness/contracts').TraceOverview;
  readonly sessionId: string;
  readonly generatedAt: number;
  readonly totals: RunObservabilityTotals;
  readonly runs: readonly RunObservabilityTrace[];
  readonly sessionCompactions: readonly CompactionTrace[];
  readonly memory: MemoryObservationTrace & {
    readonly lastPipelineReport: PipelineReport | null;
  };
  readonly hooks: readonly HookObservationEntry[];
}
