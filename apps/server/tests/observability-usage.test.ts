import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StoredRuntimeEvent, TokenUsage } from '@helmharness/runtime';
import { buildSessionObservability } from '../src/observability/collector.ts';

function view(reports: readonly TokenUsage[], model = 'deepseek-flash') {
  const events: StoredRuntimeEvent[] = reports.map((usage, index) => ({
    seq: index + 1,
    event: { type: 'message.assistant', step: index, id: 'e' + index, at: index, sessionId: 's', runId: 'r',
      message: { role: 'assistant', finishReason: 'stop', content: 'answer', reasoning: '', toolCalls: [] },
      model, usage },
  }));
  return buildSessionObservability({ sessionId: 's', events, memoryAudit: null, lastPipelineReport: null, hooks: [] });
}

test('legacy assistant history cannot charge invalid counters or produce a cache rate above 100%', () => {
  const basic = { promptTokens: 30, completionTokens: 10, totalTokens: 40 };
  const { totals, runs } = view([
    { ...basic, totalTokens: 39 }, { ...basic, reasoningTokens: 11 }, { ...basic, cachedPromptTokens: 31 },
    { ...basic, cachedPromptTokens: 20, cacheMissPromptTokens: 9 },
  ]);
  assert.equal(totals.missingUsageCalls, 4);
  assert.equal(totals.providerReportedCalls, 0);
  assert.equal(totals.providerTotalTokens, 0);
  assert.equal(totals.cacheHitRate, null);
  assert.equal(totals.estimatedCostUsd, null);
  for (const call of runs[0]!.modelCalls) {
    assert.equal(call.providerUsage, null);
    assert.equal(call.usageSource, 'missing');
  }
});

test('tiny cached calls keep the catalog estimate at both the run and session levels', () => {
  const report = { promptTokens: 1, completionTokens: 0, totalTokens: 1, cachedPromptTokens: 1 };
  const { totals, runs } = view(Array.from({ length: 1000 }, () => report));
  assert.equal(runs[0]!.modelCalls[0]!.estimatedCostUsd, 0.00000003);
  for (const summary of [runs[0]!.totals, totals]) {
    assert.equal(summary.providerTotalTokens, 1000);
    assert.equal(summary.estimatedCostUsd, 0.00003);
    assert.equal(summary.estimatedCostCny, 0.0002175);
    assert.equal(summary.cacheSavingsUsd, 0.00027);
  }
});

test('a reported miss count determines the cache split for pricing, while an absent split is unknown', () => {
  const basic = { promptTokens: 1000, completionTokens: 0, totalTokens: 1000 };
  const { totals } = view([{ ...basic, cacheMissPromptTokens: 200 }]);
  assert.equal(totals.estimatedCostUsd, 0.000084);
  assert.equal(totals.cacheSavingsUsd, 0.000216);
  const unreported = view([basic]);
  assert.equal(unreported.totals.cacheSavingsUsd, null);
  assert.equal(unreported.totals.estimatedCostUsd, 0.0003);
});

test('a custom model containing a catalog substring cannot inherit DeepSeek pricing', () => {
  for (const id of ['local-chatbot', 'another-flash', 'local-r1']) {
    const { totals } = view([{ promptTokens: 1000, completionTokens: 0, totalTokens: 1000 }], id);
    assert.equal(totals.providerTotalTokens, 1000);
    assert.equal(totals.estimatedCostUsd, null);
    assert.equal(totals.estimatedCostCny, null);
  }
});

test('tool-only output estimates include the generated name and arguments', () => {
  const events: StoredRuntimeEvent[] = [{ seq: 1, event: {
    type: 'message.assistant', id: 'e', at: 0, sessionId: 's', runId: 'r', usage: null,
    message: { role: 'assistant', finishReason: 'tool_calls', content: '', reasoning: '',
      toolCalls: [{ id: 'c', name: 'write_file', argumentsJson: JSON.stringify({ content: 'A'.repeat(1000) }) }] },
  } }];
  const { totals } = buildSessionObservability({ sessionId: 's', events, memoryAudit: null, lastPipelineReport: null, hooks: [] });
  assert.ok(totals.estimatedOutputTokens > 250);
  assert.equal(totals.providerTotalTokens, 0);
  assert.equal(totals.estimatedCostUsd, null);
});
