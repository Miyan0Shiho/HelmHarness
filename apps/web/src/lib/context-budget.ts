import type { ContextBreakdownTrace, ContextBudgetSnapshot } from '../api/types.ts';

const tokenCount = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** The composer and the chart both show input against the space left after reserves. */
export function inputUsagePercent(input: number, available: number): number | null {
  if (!tokenCount(input) || !tokenCount(available) || available === 0) return null;
  return Math.min(100, Math.round((input * 100) / available));
}

/** Undo the collector's two splits. Base system tokens are already part of instructions. */
export function hydrateBudget(cb: ContextBreakdownTrace): ContextBudgetSnapshot | null {
  const instructionTokens = cb.instructionTokens + cb.memoryTokens;
  // Older reports have no separate Hook field. Only the projection total is recoverable.
  const projectionTokens = cb.hookTailTokens === undefined
    ? cb.totalInputTokens - instructionTokens - cb.toolTokens
    : cb.historyTokens + cb.hookTailTokens;
  const counts = [
    cb.instructionTokens, cb.memoryTokens, cb.baseSystemTokens, cb.historyTokens, projectionTokens,
    cb.toolTokens, cb.totalInputTokens, cb.availableInputTokens, cb.contextWindowTokens,
    cb.reservedOutputTokens, cb.safetyMarginTokens,
  ];
  if (!counts.every(tokenCount) || projectionTokens < cb.historyTokens
    || projectionTokens + instructionTokens + cb.toolTokens !== cb.totalInputTokens) return null;
  return {
    projectionTokens, instructionTokens,
    baseSystemTokens: cb.baseSystemTokens,
    additionalInstructionTokens: Math.max(0, instructionTokens - cb.baseSystemTokens),
    toolTokens: cb.toolTokens,
    inputTokens: cb.totalInputTokens,
    availableInputTokens: cb.availableInputTokens,
    contextWindowTokens: cb.contextWindowTokens,
    reservedOutputTokens: cb.reservedOutputTokens,
    safetyMarginTokens: cb.safetyMarginTokens,
  };
}

export function contextParts(cb: ContextBreakdownTrace) {
  const budget = hydrateBudget(cb);
  if (!budget) return null;
  const memory = cb.memorySource === 'step' ? cb.memoryTokens : null;
  const hook = cb.memorySource === 'step' ? cb.hookTailTokens ?? null : null;
  return {
    instructions: memory === null ? budget.instructionTokens : cb.instructionTokens,
    memory,
    tools: budget.toolTokens,
    hook,
    history: hook === null ? budget.projectionTokens : cb.historyTokens,
  };
}
