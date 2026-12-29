import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ContextBreakdownTrace } from '../src/api/types.ts';
import { contextParts, hydrateBudget, inputUsagePercent } from '../src/lib/context-budget.ts';

// Same step before and after the collector splits memory and Hook attribution.
const limits = { availableInputTokens: 800, contextWindowTokens: 1000, reservedOutputTokens: 150, safetyMarginTokens: 50 };
const snapshot = {
  ...limits, projectionTokens: 300, instructionTokens: 150, baseSystemTokens: 80,
  additionalInstructionTokens: 70, toolTokens: 50, inputTokens: 500,
};
const breakdown: ContextBreakdownTrace = {
  ...limits, baseSystemTokens: 80, instructionTokens: 130, memorySource: 'step', memoryTokens: 20,
  toolTokens: 50, hookTailTokens: 30, historyTokens: 270, totalInputTokens: 500, utilizationRatio: 0.5,
};

test('the chart counts base system once and restores the exact live budget for the composer', () => {
  const parts = contextParts(breakdown);
  assert.deepEqual(parts, { instructions: 130, memory: 20, tools: 50, hook: 30, history: 270 });
  assert.equal(Object.values(parts).reduce((sum: number, n) => sum + (n ?? 0), 0), breakdown.totalInputTokens);
  const restored = hydrateBudget(breakdown);
  assert.deepEqual(restored, snapshot);
  assert.equal(inputUsagePercent(restored.inputTokens, restored.availableInputTokens), 63);
  assert.equal(inputUsagePercent(breakdown.totalInputTokens, breakdown.availableInputTokens), 63);
});

test('missing attribution preserves the aggregates and distinguishes unknown from a measured zero', () => {
  const unsplit = {
    ...breakdown, memorySource: 'unknown' as const, instructionTokens: 150, memoryTokens: 0, historyTokens: 300, hookTailTokens: 0,
  };
  assert.deepEqual(hydrateBudget(unsplit), snapshot);
  assert.deepEqual(contextParts(unsplit), { instructions: 150, memory: null, tools: 50, hook: null, history: 300 });
  assert.deepEqual(contextParts({ ...unsplit, memorySource: 'step' }),
    { instructions: 150, memory: 0, tools: 50, hook: 0, history: 300 });

  const legacy = { ...breakdown, memorySource: undefined, historyTokens: 300, hookTailTokens: undefined };
  assert.deepEqual(hydrateBudget(legacy), snapshot);
  assert.deepEqual(contextParts(legacy), contextParts(unsplit));
  assert.deepEqual(contextParts({ ...breakdown, hookTailTokens: undefined }),
    { instructions: 130, memory: 20, tools: 50, hook: null, history: 300 });
});

test('inconsistent counts cannot restore a fabricated budget or produce misleading chart segments', () => {
  for (const invalid of [{ historyTokens: 350 }, { memoryTokens: -1 }, { hookTailTokens: -1 }, { toolTokens: NaN }]) {
    assert.equal(hydrateBudget({ ...breakdown, ...invalid }), null);
    assert.equal(contextParts({ ...breakdown, ...invalid }), null);
  }
  assert.equal(inputUsagePercent(500, 0), null);
  assert.equal(inputUsagePercent(500, -1), null);
  assert.equal(inputUsagePercent(NaN, 800), null);
  assert.equal(inputUsagePercent(0, 800), 0);
  assert.equal(inputUsagePercent(29, 200), 15);
  assert.equal(inputUsagePercent(900, 800), 100);
});
