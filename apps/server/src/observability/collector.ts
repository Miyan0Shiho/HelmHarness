import {
  estimateTokens,
  isTerminalStatus,
  type ApprovalDecision,
  type StoredRuntimeEvent,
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
  toolsById: Map<string, MutableTool>;
  toolOrder: string[];
  approvals: Map<string, ApprovalDecision>;
  compactions: Map<string, MutableCompaction>;
}

interface MutableTool {
  readonly toolCallId: string;
  readonly parentToolCallId: string | null;
  readonly toolName: string;
  startedAt: number | null;
  finishedAt: number | null;
  approvalId: string | null;
  approvalDecision: ApprovalDecision | null;
  isError: boolean;
  outputChars: number;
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
  memoryTokensForStep: number,
): ContextBreakdownTrace {
  const clampedMemory = Math.min(memoryTokensForStep, budget.additionalInstructionTokens);
  const instructionTokens = Math.max(0, budget.instructionTokens - clampedMemory);
  const ratio = budget.contextWindowTokens > 0
    ? Number((budget.inputTokens / budget.contextWindowTokens).toFixed(4))
    : 0;
  return {
    baseSystemTokens: budget.baseSystemTokens,
    instructionTokens,
    memoryTokens: clampedMemory,
    toolTokens: budget.toolTokens,
    historyTokens: budget.projectionTokens,
    totalInputTokens: budget.inputTokens,
    availableInputTokens: budget.availableInputTokens,
    contextWindowTokens: budget.contextWindowTokens,
    reservedOutputTokens: budget.reservedOutputTokens,
    safetyMarginTokens: budget.safetyMarginTokens,
    utilizationRatio: ratio,
  };
}

function finalizeTools(run: MutableRun): ToolCallTrace[] {
  const lastFailedByTool = new Map<string, string>();
  const result: ToolCallTrace[] = [];
  for (const id of run.toolOrder) {
    const item = run.toolsById.get(id);
    if (item === undefined) continue;
    const retryOf = lastFailedByTool.get(item.toolName) ?? null;
    const isRetry = retryOf !== null;
    if (item.isError) {
      lastFailedByTool.set(item.toolName, item.toolCallId);
    } else {
      lastFailedByTool.delete(item.toolName);
    }
    const approvalDecision = item.approvalId !== null
      ? (run.approvals.get(item.approvalId) ?? item.approvalDecision)
      : null;
    result.push({
      toolCallId: item.toolCallId,
      parentToolCallId: item.parentToolCallId,
      toolName: item.toolName,
      startedAt: item.startedAt,
      finishedAt: item.finishedAt,
      durationMs: item.startedAt !== null && item.finishedAt !== null
        ? Math.max(0, item.finishedAt - item.startedAt)
        : null,
      approvalId: item.approvalId,
      approvalDecision,
      isError: item.isError,
      isRetry,
      retryOfToolCallId: retryOf,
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
  let cachedSum = 0;
  let hasCachedMetric = false;
  let cachedDenominator = 0;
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
      if (call.cachedPromptTokens !== null) {
        hasCachedMetric = true;
        cachedSum += call.cachedPromptTokens;
        cachedDenominator += call.providerUsage.promptTokens;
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
    if (tool.isError) toolFailures += 1;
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
    providerCachedPromptTokens: hasCachedMetric ? cachedSum : null,
    cacheHitRate: hasCachedMetric && cachedDenominator > 0
      ? Number((cachedSum / cachedDenominator).toFixed(4))
      : null,
    estimatedInputTokens,
    estimatedOutputTokens,
    totalLatencyMs,
    measuredLatencyCalls,
    avgLatencyMs: measuredLatencyCalls > 0 ? Math.round(totalLatencyMs / measuredLatencyCalls) : null,
    toolCalls: tools.length,
    subcalls,
    toolFailures,
    toolRetries,
    compactionCount: compactions.length,
    hookCalls: hooks.length,
    hookBlocked,
    hookDurationMs,
  };
}

export function buildSessionObservability(input: {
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
        toolsById: new Map(),
        toolOrder: [],
        approvals: new Map(),
        compactions: new Map(),
      };
      runsById.set(runId, run);
      runOrder.push(runId);
    }
    return run;
  };

  const memoryInjectedByRun = new Map<string, number>();
  for (const entry of memoryEntries) {
    if (entry.kind === 'injected' && entry.runId !== null) {
      const bytes = numericDetail(entry.detail, 'bytes');
      const explicit = numericDetail(entry.detail, 'estimatedTokens');
      const tokens = explicit > 0 ? explicit : Math.ceil(bytes / 3);
      memoryInjectedByRun.set(entry.runId, Math.max(memoryInjectedByRun.get(entry.runId) ?? 0, tokens));
    }
  }

  for (const record of input.events) {
    const ev = record.event;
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
          const usageSource: UsageProvenance = ev.usage !== null
            ? 'provider'
            : ev.budget !== undefined
              ? 'estimated'
              : 'missing';
          const memTokens = memoryInjectedByRun.get(run.runId) ?? 0;
          const breakdown = ev.budget === undefined ? null : buildBreakdown(ev.budget, memTokens);
          const estimatedOutputTokens = estimateTokens(
            ev.message.content + (ev.message.reasoning ? '\n' + ev.message.reasoning : ''),
          );
          const cachedPromptTokens = ev.usage?.cachedPromptTokens ?? null;
          const cacheMissPromptTokens = ev.usage?.cacheMissPromptTokens ?? null;
          const cacheHitRate = ev.usage !== null && cachedPromptTokens !== null && ev.usage.promptTokens > 0
            ? Number((cachedPromptTokens / ev.usage.promptTokens).toFixed(4))
            : null;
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
            providerUsage: ev.usage,
            estimatedInputTokens: ev.budget?.inputTokens ?? null,
            estimatedOutputTokens,
            cachedPromptTokens,
            cacheMissPromptTokens,
            cacheHitRate,
            contextBreakdown: breakdown,
          });
        }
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
          if (!run.toolsById.has(ev.toolCallId)) {
            run.toolOrder.push(ev.toolCallId);
            run.toolsById.set(ev.toolCallId, {
              toolCallId: ev.toolCallId,
              parentToolCallId,
              toolName: ev.toolName,
              startedAt: ev.at,
              finishedAt: null,
              approvalId: ev.approvalId,
              approvalDecision: null,
              isError: false,
              outputChars: 0,
            });
          }
        }
        break;
      case 'tool.finished':
      case 'tool.subcall.finished':
        if (run !== null) {
          const parentToolCallId = ev.type === 'tool.subcall.finished' ? ev.parentToolCallId : null;
          let tool = run.toolsById.get(ev.message.toolCallId);
          if (tool === undefined) {
            tool = {
              toolCallId: ev.message.toolCallId,
              parentToolCallId,
              toolName: ev.toolName,
              startedAt: null,
              finishedAt: ev.at,
              approvalId: null,
              approvalDecision: null,
              isError: ev.message.isError,
              outputChars: ev.message.content.length,
            };
            run.toolOrder.push(ev.message.toolCallId);
            run.toolsById.set(ev.message.toolCallId, tool);
          } else {
            tool.finishedAt = ev.at;
            tool.isError = ev.message.isError;
            tool.outputChars = ev.message.content.length;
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
      finishReason: run.finishReason,
      error: run.error,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs: run.finishedAt !== null ? Math.max(0, run.finishedAt - run.startedAt) : null,
      totals: computeTotals(run.modelCalls, tools, compactions, runHooks),
      modelCalls: run.modelCalls,
      tools,
      compactions,
      memory: runMemory,
      hooks: runHooks,
    };
  });

  const allModelCalls = runs.flatMap(r => r.modelCalls);
  const allTools = runs.flatMap(r => r.tools);
  const topCompactions = finalizeCompactions(sessionCompactions);
  const allCompactions = [...runs.flatMap(r => r.compactions), ...topCompactions];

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
