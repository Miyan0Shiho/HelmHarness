import { DEEPSEEK_MODELS } from '@helmharness/contracts';
import {
  checkedTokenUsage,
  estimateMessageTokens,
  isTerminalStatus,
  type ApprovalDecision,
  type StoredRuntimeEvent,
  type TokenUsage,
} from '@helmharness/runtime';
import type { MemoryAuditEntry, PipelineReport, SessionMemoryAudit } from '../memory/index.ts';
import type {
  CompactionTrace,
  ContextBreakdownTrace,
  HookObservationEntry,
  MemoryObservationTrace,
  ModelCallTrace,
  RunObservabilityTotals,
  RunObservabilityTrace,
  SessionObservabilityView,
  ToolCallTrace,
  UsageProvenance,
} from './types.ts';

const USD_TO_CNY_RATE = 7.25;

// Catalog USD rates have cent precision per million tokens. Preserve that
// precision through aggregation, plus two decimals for the fixed FX rate.
function costFields(usd: number | null, savingsUsd: number | null) {
  return {
    estimatedCostUsd: usd === null ? null : Number(usd.toFixed(8)),
    estimatedCostCny: usd === null ? null : Number((usd * USD_TO_CNY_RATE).toFixed(10)),
    cacheSavingsUsd: savingsUsd === null ? null : Number(savingsUsd.toFixed(8)),
  };
}

function computeCallCost(model: string | null, usage: TokenUsage | null) {
  // The fuzzy model picker is useful for settings, but a substring in a
  // custom deployment name is not evidence that a specific tariff applies.
  const name = model?.trim().toLowerCase();
  const id = name === 'deepseek-v4-flash' ? 'deepseek-flash' : name;
  const pricing = DEEPSEEK_MODELS.find(spec => spec.id === id)?.pricingUsdPerMillion;
  if (!usage || !pricing) return costFields(null, null);
  const cached = usage.cachedPromptTokens
    ?? (usage.cacheMissPromptTokens === undefined ? null : usage.promptTokens - usage.cacheMissPromptTokens);
  const miss = usage.promptTokens - (cached ?? 0);
  const usd = (miss * pricing.inputMiss + (cached ?? 0) * pricing.inputCacheHit
    + usage.completionTokens * pricing.output) / 1_000_000;
  const savings = cached === null ? null
    : (cached * Math.max(0, pricing.inputMiss - pricing.inputCacheHit)) / 1_000_000;
  return costFields(usd, savings);
}

const ADOPTION_BOUNDARY_NOTE =
  '检索命中（searchHits）、实际注入（injectionCount）与可观察引用（citationCount）分开统计；仅凭上下文注入不推断模型采纳。';

interface MutableRun {
  readonly runId: string;
  readonly sessionId: string;
  requestId: string | null;
  status: RunObservabilityTrace['status'];
  stopReason: string | null;
  finishReason: RunObservabilityTrace['finishReason'];
  error: RunObservabilityTrace['error'];
  startedAt: number;
  finishedAt: number | null;
  modelCalls: ModelCallTrace[];
  tools: MutableTool[];
  openTools: Map<string, MutableTool>;
  approvals: Map<string, ApprovalDecision>;
  approvalByCall: Map<string, string>;
  compactions: Map<string, MutableCompaction>;
}

interface MutableTool {
  readonly toolCallId: string;
  readonly parentToolCallId: string | null;
  readonly toolName: string;
  startedAt: number | null;
  finishedAt: number | null;
  approvalId: string | null;
  dispatched?: boolean | null;
  isError: boolean;
  outputChars: number;
  executionMs?: number | null;
  returnToJournalMs?: number | null;
}

interface MutableCompaction {
  readonly compactionId: string;
  readonly runId: string | null;
  trigger: CompactionTrace['trigger'];
  status: CompactionTrace['status'];
  startedAt: number;
  finishedAt: number | null;
  durableMessages: number | null;
  estimatedTokensBefore: number | null;
  estimatedTokensAfter: number | null;
  cutIndex: number | null;
  skipReason: CompactionTrace['skipReason'];
  errorMessage: string | null;
  budgetBefore: CompactionTrace['budgetBefore'];
}

function numericDetail(detail: Record<string, unknown>, key: string): number {
  const value = detail[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function summarizeMemory(entries: readonly MemoryAuditEntry[]): MemoryObservationTrace {
  let searchCalls = 0;
  let searchHits = 0;
  let injectionCount = 0;
  let injectedBytes = 0;
  let injectedEstimatedTokens = 0;
  let readCount = 0;
  let citationCount = 0;
  let noteCount = 0;
  const citedTargets = new Set<string>();

  for (const entry of entries) {
    switch (entry.kind) {
      case 'search':
        searchCalls += 1;
        searchHits += numericDetail(entry.detail, 'hits') || numericDetail(entry.detail, 'hitCount');
        break;
      case 'injected': {
        injectionCount += 1;
        const bytes = numericDetail(entry.detail, 'bytes');
        injectedBytes += bytes;
        const explicitTokens = numericDetail(entry.detail, 'estimatedTokens');
        injectedEstimatedTokens += explicitTokens > 0 ? explicitTokens : Math.ceil(bytes / 3);
        break;
      }
      case 'read':
        readCount += 1;
        break;
      case 'cited':
        citationCount += 1;
        if (entry.targetId) citedTargets.add(entry.targetId);
        if (typeof entry.detail['fileName'] === 'string') citedTargets.add(entry.detail['fileName']);
        break;
      case 'note':
        noteCount += 1;
        break;
    }
  }

  return {
    searchCalls,
    searchHits,
    injectionCount,
    injectedBytes,
    injectedEstimatedTokens,
    readCount,
    citationCount,
    citedTargets: [...citedTargets],
    noteCount,
    adoptionBoundaryNote: ADOPTION_BOUNDARY_NOTE,
    entries,
  };
}

function flattenMemoryAudit(audit: SessionMemoryAudit | null): MemoryAuditEntry[] {
  if (audit === null) return [];
  return [
    ...audit.injections,
    ...audit.searches,
    ...audit.reads,
    ...audit.citations,
    ...audit.notes,
  ].sort((a, b) => a.createdAt - b.createdAt);
}

function buildBreakdown(
  budget: NonNullable<Extract<StoredRuntimeEvent['event'], { type: 'message.assistant' }>['budget']>,
  measured: { memoryTokens: number; tailTokens: number } | undefined,
): ContextBreakdownTrace {
  const clampedMemory = Math.min(measured?.memoryTokens ?? 0, budget.additionalInstructionTokens);
  const hookTailTokens = Math.min(measured?.tailTokens ?? 0, budget.projectionTokens);
  const instructionTokens = Math.max(0, budget.instructionTokens - clampedMemory);
  const ratio = budget.contextWindowTokens > 0
    ? Number((budget.inputTokens / budget.contextWindowTokens).toFixed(4))
    : 0;
  return {
    baseSystemTokens: budget.baseSystemTokens,
    instructionTokens,
    memoryTokens: clampedMemory,
    toolTokens: budget.toolTokens,
    historyTokens: budget.projectionTokens - hookTailTokens,
    memorySource: measured === undefined ? 'unknown' : 'step',
    hookTailTokens,
    totalInputTokens: budget.inputTokens,
    availableInputTokens: budget.availableInputTokens,
    contextWindowTokens: budget.contextWindowTokens,
    reservedOutputTokens: budget.reservedOutputTokens,
    safetyMarginTokens: budget.safetyMarginTokens,
    utilizationRatio: ratio,
  };
}

function executionOf(
  item: MutableTool, decision: ApprovalDecision | null, inherited: boolean, interrupted: boolean,
): ToolCallTrace['execution'] {
  if (inherited) return 'inherited';
  if (decision === 'denied' || decision === 'cancelled') return decision;
  if (item.dispatched === false) return 'not_started';
  if (interrupted && item.executionMs == null) return 'unknown';
  if (item.startedAt === null) return item.dispatched ? 'unknown' : 'not_started';
  if (item.finishedAt === null) return 'pending';
  // A durable intent can still be interrupted before adapter dispatch. An
  // error receipt alone cannot distinguish that from an executor failure.
  if (item.executionMs == null && (item.dispatched || item.isError)) return 'unknown';
  return item.isError ? 'execution_error' : 'returned';
}

function finalizeTools(run: MutableRun): ToolCallTrace[] {
  const inherited = run.stopReason === 'fork_history_snapshot';
  const result: ToolCallTrace[] = [];
  for (const item of run.tools) {
    const approvalDecision = item.approvalId !== null
      ? (run.approvals.get(item.approvalId) ?? null)
      : null;
    const journalDurationMs = item.startedAt !== null && item.finishedAt !== null
      ? Math.max(0, item.finishedAt - item.startedAt) : null;
    const execution = executionOf(item, approvalDecision, inherited, run.status === 'interrupted');
    result.push({
      toolCallId: item.toolCallId,
      parentToolCallId: item.parentToolCallId,
      toolName: item.toolName,
      startedAt: item.startedAt,
      finishedAt: item.finishedAt,
      execution, executionMs: item.executionMs ?? null,
      returnToJournalMs: item.returnToJournalMs ?? null, journalDurationMs,
      durationMs: execution === 'not_started' || execution === 'unknown' ? null : item.executionMs ?? journalDurationMs,
      approvalId: item.approvalId,
      approvalDecision,
      isError: item.isError,
      // No current executor emits explicit retry ancestry for a tool invocation.
      // A second proposal with the same tool name need not even address the same resource.
      isRetry: false,
      retryOfToolCallId: null,
      outputChars: item.outputChars,
    });
  }
  return result;
}

function finalizeCompactions(map: Map<string, MutableCompaction>): CompactionTrace[] {
  return [...map.values()].map(item => ({
    compactionId: item.compactionId,
    runId: item.runId,
    trigger: item.trigger,
    status: item.status,
    startedAt: item.startedAt,
    finishedAt: item.finishedAt,
    durationMs: item.finishedAt !== null ? Math.max(0, item.finishedAt - item.startedAt) : null,
    durableMessages: item.durableMessages,
    estimatedTokensBefore: item.estimatedTokensBefore,
    estimatedTokensAfter: item.estimatedTokensAfter,
    tokenDelta: item.estimatedTokensBefore !== null && item.estimatedTokensAfter !== null
      ? item.estimatedTokensAfter - item.estimatedTokensBefore
      : null,
    cutIndex: item.cutIndex,
    skipReason: item.skipReason,
    errorMessage: item.errorMessage,
    budgetBefore: item.budgetBefore,
  }));
}

function computeTotals(
  modelCalls: readonly ModelCallTrace[],
  tools: readonly ToolCallTrace[],
  compactions: readonly CompactionTrace[],
  hooks: readonly HookObservationEntry[],
): RunObservabilityTotals {
  let providerReportedCalls = 0;
  let estimatedOnlyCalls = 0;
  let missingUsageCalls = 0;
  let providerPromptTokens = 0;
  let providerCompletionTokens = 0;
  let providerTotalTokens = 0;
  let reasoningSum = 0;
  let hasReasoningMetric = false;
  let cachedSum = 0;
  let hasCachedMetric = false;
  let cachedDenominator = 0;
  let costUsdSum = 0;
  let cacheSavingsUsdSum: number | null = null;
  let hasCostMetric = false;
  let estimatedInputTokens = 0;
  let estimatedOutputTokens = 0;
  let totalLatencyMs = 0;
  let measuredLatencyCalls = 0;

  for (const call of modelCalls) {
    if (call.usageSource === 'provider' && call.providerUsage !== null) {
      providerReportedCalls += 1;
      providerPromptTokens += call.providerUsage.promptTokens;
      providerCompletionTokens += call.providerUsage.completionTokens;
      providerTotalTokens += call.providerUsage.totalTokens;
      if (call.reasoningTokens !== null) {
        hasReasoningMetric = true;
        reasoningSum += call.reasoningTokens;
      }
      if (call.cachedPromptTokens !== null) {
        hasCachedMetric = true;
        cachedSum += call.cachedPromptTokens;
        cachedDenominator += call.providerUsage.promptTokens;
      }
      if (call.estimatedCostUsd !== null) {
        hasCostMetric = true;
        costUsdSum += call.estimatedCostUsd;
        if (call.cacheSavingsUsd !== null) cacheSavingsUsdSum = (cacheSavingsUsdSum ?? 0) + call.cacheSavingsUsd;
      }
    } else if (call.usageSource === 'estimated') {
      estimatedOnlyCalls += 1;
    } else {
      missingUsageCalls += 1;
    }
    if (call.estimatedInputTokens !== null) estimatedInputTokens += call.estimatedInputTokens;
    estimatedOutputTokens += call.estimatedOutputTokens;
    if (call.latencyMs !== null) {
      totalLatencyMs += call.latencyMs;
      measuredLatencyCalls += 1;
    }
  }

  let subcalls = 0;
  let toolFailures = 0;
  let toolRetries = 0;
  for (const tool of tools) {
    if (tool.parentToolCallId !== null) subcalls += 1;
    if (tool.execution === 'execution_error') toolFailures += 1;
    if (tool.isRetry) toolRetries += 1;
  }

  let hookBlocked = 0;
  let hookDurationMs = 0;
  for (const hook of hooks) {
    if (hook.blocked) hookBlocked += 1;
    hookDurationMs += hook.durationMs;
  }

  return {
    modelCalls: modelCalls.length,
    providerReportedCalls,
    estimatedOnlyCalls,
    missingUsageCalls,
    providerPromptTokens,
    providerCompletionTokens,
    providerTotalTokens,
    providerReasoningTokens: hasReasoningMetric ? reasoningSum : null,
    providerCachedPromptTokens: hasCachedMetric ? cachedSum : null,
    cacheHitRate: hasCachedMetric && cachedDenominator > 0
      ? Number((cachedSum / cachedDenominator).toFixed(4))
      : null,
    ...costFields(hasCostMetric ? costUsdSum : null, cacheSavingsUsdSum),
    estimatedInputTokens,
    estimatedOutputTokens,
    totalLatencyMs,
    measuredLatencyCalls,
    avgLatencyMs: measuredLatencyCalls > 0 ? Math.round(totalLatencyMs / measuredLatencyCalls) : null,
    toolCalls: tools.length,
    subcalls,
    toolFailures,
    toolsNotStarted: tools.filter(t => ['denied', 'cancelled', 'not_started'].includes(t.execution)).length,
    toolDenials: tools.filter(t => t.execution === 'denied').length,
    toolRetries,
    compactionCount: compactions.length,
    hookCalls: hooks.length,
    hookBlocked,
    hookDurationMs,
  };
}

export function buildSessionObservability(input: {
  readonly attribution?: import('./trace-reader.ts').TraceAttribution;
  readonly sessionId: string;
  readonly events: readonly StoredRuntimeEvent[];
  readonly memoryAudit: SessionMemoryAudit | null;
  readonly lastPipelineReport: PipelineReport | null;
  readonly hooks: readonly HookObservationEntry[];
  readonly now?: number;
}): SessionObservabilityView {
  const memoryEntries = flattenMemoryAudit(input.memoryAudit);
  const runsById = new Map<string, MutableRun>();
  const runOrder: string[] = [];
  const sessionCompactions = new Map<string, MutableCompaction>();

  const getOrCreateRun = (runId: string, at: number): MutableRun => {
    let run = runsById.get(runId);
    if (run === undefined) {
      run = {
        runId,
        sessionId: input.sessionId,
        requestId: null,
        status: 'unknown',
        stopReason: null,
        finishReason: null,
        error: null,
        startedAt: at,
        finishedAt: null,
        modelCalls: [],
        tools: [],
        openTools: new Map(),
        approvals: new Map(),
        approvalByCall: new Map(),
        compactions: new Map(),
      };
      runsById.set(runId, run);
      runOrder.push(runId);
    }
    return run;
  };

  for (const record of input.events) {
    const source = record.event;
    const owner = 'compactionId' in source ? input.attribution?.compactions.get(source.compactionId) : undefined;
    // Only the derived view attaches a trigger run. Persisted compactions keep their original session scope.
    const ev = owner && source.runId === null ? { ...source, runId: owner } : source;
    const run = ev.runId !== null ? getOrCreateRun(ev.runId, ev.at) : null;

    switch (ev.type) {
      case 'run.status':
        if (run !== null) {
          run.status = ev.status;
          if (ev.reason !== null) run.stopReason = ev.reason;
          if (ev.finishReason !== null) run.finishReason = ev.finishReason;
          if (ev.error !== null) run.error = ev.error;
          if (isTerminalStatus(ev.status)) run.finishedAt = ev.at;
        }
        break;
      case 'message.user':
        if (run !== null && run.requestId === null && ev.requestId !== undefined) {
          run.requestId = ev.requestId;
        }
        break;
      case 'message.assistant':
        if (run !== null) {
          // Old journals may predate cross-field validation. Do not mutate
          // them or turn inconsistent reports into costs or cache rates.
          const usage = checkedTokenUsage(ev.usage);
          const usageSource: UsageProvenance = usage !== null
            ? 'provider'
            : ev.budget !== undefined
              ? 'estimated'
              : 'missing';
          const measured = ev.step === undefined ? undefined : input.attribution?.steps.get(run.runId)?.get(ev.step);
          const breakdown = ev.budget === undefined ? null : buildBreakdown(ev.budget, measured);
          const estimatedOutputTokens = estimateMessageTokens(ev.message, { includeAllReasoning: true });
          const cachedPromptTokens = usage?.cachedPromptTokens ?? null;
          const cacheMissPromptTokens = usage?.cacheMissPromptTokens ?? null;
          const reasoningTokens = usage?.reasoningTokens ?? null;
          const cacheHitRate = usage !== null && cachedPromptTokens !== null && usage.promptTokens > 0
            ? Number((cachedPromptTokens / usage.promptTokens).toFixed(4))
            : null;
          const cost = computeCallCost(ev.model ?? null, usage);
          run.modelCalls.push({
            step: ev.step ?? run.modelCalls.length,
            seq: record.seq,
            at: ev.at,
            model: ev.model ?? null,
            providerId: ev.providerId ?? null,
            latencyMs: ev.latencyMs ?? null,
            finishReason: ev.message.finishReason,
            toolCallCount: ev.message.toolCalls.length,
            usageSource,
            providerUsage: usage,
            estimatedInputTokens: ev.budget?.inputTokens ?? null,
            estimatedOutputTokens,
            cachedPromptTokens,
            cacheMissPromptTokens,
            cacheHitRate,
            reasoningTokens,
            estimatedCostUsd: cost.estimatedCostUsd,
            estimatedCostCny: cost.estimatedCostCny,
            cacheSavingsUsd: cost.cacheSavingsUsd,
            contextBreakdown: breakdown,
          });
        }
        break;
      case 'approval.requested':
        // Denials emit tool.finished without tool.started. Keep the link, not the input.
        if (run !== null) run.approvalByCall.set(ev.toolCallId, ev.approvalId);
        break;
      case 'approval.resolved':
        if (run !== null) {
          run.approvals.set(ev.approvalId, ev.decision);
        }
        break;
      case 'tool.started':
      case 'tool.subcall.started':
        if (run !== null) {
          const parentToolCallId = ev.type === 'tool.subcall.started' ? ev.parentToolCallId : null;
          const key = JSON.stringify([parentToolCallId, ev.toolName, ev.toolCallId]);
          if (!run.openTools.has(key)) {
            const tool = {
              toolCallId: ev.toolCallId,
              parentToolCallId,
              toolName: ev.toolName,
              startedAt: ev.at,
              finishedAt: null,
              approvalId: ev.approvalId,
              isError: false,
              outputChars: 0,
            };
            run.tools.push(tool);
            run.openTools.set(key, tool);
            run.approvalByCall.delete(ev.toolCallId);
          }
        }
        break;
      case 'tool.finished':
      case 'tool.subcall.finished':
        if (run !== null) {
          const parentToolCallId = ev.type === 'tool.subcall.finished' ? ev.parentToolCallId : null;
          // Rejected duplicate IDs still receive individual error receipts.
          // Pair a receipt with an open intent only, never a prior result.
          const key = JSON.stringify([parentToolCallId, ev.toolName, ev.message.toolCallId]);
          let tool = run.openTools.get(key);
          if (tool === undefined) {
            tool = {
              toolCallId: ev.message.toolCallId,
              parentToolCallId,
              toolName: ev.toolName,
              startedAt: null,
              finishedAt: ev.at,
              approvalId: run.approvalByCall.get(ev.message.toolCallId) ?? null,
              isError: ev.message.isError,
              outputChars: ev.message.content.length,
            };
            run.tools.push(tool);
            run.approvalByCall.delete(ev.message.toolCallId);
          } else {
            run.openTools.delete(key);
            tool.finishedAt = ev.at;
            tool.isError = ev.message.isError;
            tool.outputChars = ev.message.content.length;
          }
          const delivery = input.attribution?.delivery.get(record.seq);
          if (delivery && delivery.runId === run.runId) {
            tool.dispatched = delivery.started;
            tool.executionMs = delivery.executionMs;
            tool.returnToJournalMs = delivery.returnToJournalMs;
          }
        }
        break;
      case 'compaction.started': {
        const target = run !== null ? run.compactions : sessionCompactions;
        target.set(ev.compactionId, {
          compactionId: ev.compactionId,
          runId: ev.runId,
          trigger: ev.trigger ?? (ev.runId !== null ? 'auto_budget' : 'manual'),
          status: 'started',
          startedAt: ev.at,
          finishedAt: null,
          durableMessages: ev.durableMessages,
          estimatedTokensBefore: ev.estimatedTokens,
          estimatedTokensAfter: null,
          cutIndex: null,
          skipReason: null,
          errorMessage: null,
          budgetBefore: ev.budget ?? null,
        });
        break;
      }
      case 'compaction.completed': {
        const target = run !== null ? run.compactions : sessionCompactions;
        const existing = target.get(ev.compactionId);
        if (existing !== undefined) {
          existing.status = 'completed';
          existing.finishedAt = ev.at;
          existing.estimatedTokensBefore = ev.checkpoint.estimatedTokensBefore;
          existing.estimatedTokensAfter = ev.checkpoint.estimatedTokensAfter;
          existing.cutIndex = ev.checkpoint.cutIndex;
        } else {
          target.set(ev.compactionId, {
            compactionId: ev.compactionId,
            runId: ev.runId,
            trigger: ev.runId !== null ? 'auto_budget' : 'manual',
            status: 'completed',
            startedAt: ev.at,
            finishedAt: ev.at,
            durableMessages: null,
            estimatedTokensBefore: ev.checkpoint.estimatedTokensBefore,
            estimatedTokensAfter: ev.checkpoint.estimatedTokensAfter,
            cutIndex: ev.checkpoint.cutIndex,
            skipReason: null,
            errorMessage: null,
            budgetBefore: null,
          });
        }
        break;
      }
      case 'compaction.skipped': {
        const target = run !== null ? run.compactions : sessionCompactions;
        const existing = target.get(ev.compactionId);
        if (existing !== undefined) {
          existing.status = 'skipped';
          existing.finishedAt = ev.at;
          existing.skipReason = ev.reason;
        } else {
          target.set(ev.compactionId, {
            compactionId: ev.compactionId,
            runId: ev.runId,
            trigger: ev.runId !== null ? 'auto_budget' : 'manual',
            status: 'skipped',
            startedAt: ev.at,
            finishedAt: ev.at,
            durableMessages: null,
            estimatedTokensBefore: null,
            estimatedTokensAfter: null,
            cutIndex: null,
            skipReason: ev.reason,
            errorMessage: null,
            budgetBefore: null,
          });
        }
        break;
      }
      case 'compaction.failed': {
        const target = run !== null ? run.compactions : sessionCompactions;
        const existing = target.get(ev.compactionId);
        if (existing !== undefined) {
          existing.status = 'failed';
          existing.finishedAt = ev.at;
          existing.errorMessage = ev.reason;
        }
        break;
      }
      case 'compaction.cancelled': {
        const target = run !== null ? run.compactions : sessionCompactions;
        const existing = target.get(ev.compactionId);
        if (existing !== undefined) {
          existing.status = 'cancelled';
          existing.finishedAt = ev.at;
        }
        break;
      }
      default:
        break;
    }
  }

  const runs: RunObservabilityTrace[] = runOrder.map(runId => {
    const run = runsById.get(runId)!;
    const tools = finalizeTools(run);
    const compactions = finalizeCompactions(run.compactions);
    const runMemory = summarizeMemory(memoryEntries.filter(entry => entry.runId === runId));
    const runHooks = input.hooks.filter(entry => entry.runId === runId);
    return {
      runId: run.runId,
      sessionId: run.sessionId,
      requestId: run.requestId,
      status: run.status,
      stopReason: run.stopReason,
      inherited: run.stopReason === 'fork_history_snapshot',
      finishReason: run.finishReason,
      error: run.error,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs: run.finishedAt !== null ? Math.max(0, run.finishedAt - run.startedAt) : null,
      totals: run.stopReason === 'fork_history_snapshot'
        ? computeTotals([], [], [], [])
        : computeTotals(run.modelCalls, tools, compactions, runHooks),
      modelCalls: run.modelCalls,
      tools,
      compactions,
      memory: runMemory,
      hooks: runHooks,
    };
  });

  // A fork preserves history for inspection. It did not make the parent's calls.
  const local = runs.filter(run => !run.inherited);
  const allModelCalls = local.flatMap(r => r.modelCalls);
  const allTools = local.flatMap(r => r.tools);
  const topCompactions = finalizeCompactions(sessionCompactions);
  const allCompactions = [...local.flatMap(r => r.compactions), ...topCompactions];

  return {
    sessionId: input.sessionId,
    generatedAt: input.now ?? Date.now(),
    totals: computeTotals(allModelCalls, allTools, allCompactions, input.hooks),
    runs,
    sessionCompactions: topCompactions,
    memory: {
      ...summarizeMemory(memoryEntries),
      lastPipelineReport: input.lastPipelineReport,
    },
    hooks: input.hooks,
  };
}
