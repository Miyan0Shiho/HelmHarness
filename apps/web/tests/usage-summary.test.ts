import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTokens, summarizeUsage } from '../src/lib/usage-summary.ts';

const metered = { usageSource: 'provider' as const, providerUsage: { totalTokens: 123 }, estimatedInputTokens: 800, estimatedOutputTokens: 100 };
const estimate = { usageSource: 'estimated' as const, providerUsage: null, estimatedInputTokens: 200, estimatedOutputTokens: 5 };
const unknown = { usageSource: 'missing' as const, providerUsage: null, estimatedInputTokens: null, estimatedOutputTokens: 27 };

test('one measured and one estimated call give the same mixed total at session and run level', () => {
  const run = { modelCalls: [metered, estimate] };
  const usage = summarizeUsage([run]);
  assert.equal(usage.tokens, 328);
  assert.equal(usage.label, '实测 1 次 · 估算 1 次');
  assert.equal(usage.estimated, true);
  assert.equal(usage.partial, false);
  assert.deepEqual(summarizeUsage([{ ...run, inherited: true }, run]), usage);
});

test('unknown input cannot be replaced with zero or an output-only token count', () => {
  assert.equal(callTokens(unknown), null);
  assert.equal(summarizeUsage([{ modelCalls: [unknown] }]).tokens, null);
  const partial = summarizeUsage([{ modelCalls: [unknown, metered] }]);
  assert.equal(partial.tokens, 123);
  assert.equal(partial.partial, true);
  assert.equal(partial.label, '实测 1 次 · 未知 1 次');
  assert.equal(summarizeUsage([]).tokens, 0);
});
