// Synthetic CPU work only. No host, credentials, recordings, database, network or model.
import assert from 'node:assert/strict';
import { DEFAULT_COMPACTION_CONFIG, planCompaction } from '../../packages/runtime/dist/context/compaction.js';
import { summarizeBounded } from '../../packages/runtime/dist/context/summary-budget.js';

async function measure(run) {
  const first = await run();
  const samples = [];
  for (let repeat = 0; repeat < 3; repeat++) {
    const start = performance.now();
    const result = await run();
    samples.push(Number((performance.now() - start).toFixed(3)));
    assert.deepEqual(result, first);
  }
  return { ...first, samplesMs: samples, medianMs: [...samples].sort((a, b) => a - b)[1] };
}

const planner = [];
const segments = [];
const config = { ...DEFAULT_COMPACTION_CONFIG, minPrefixTokens: 50, targetRecentTokens: 120 };
for (const size of [64, 128, 256, 512, 1024]) {
  const text = 'x'.repeat(96) + '测例🌱';
  let reads = 0;
  const messages = Array.from({ length: size }, () => ({
    role: 'user', get content() { reads++; return text; },
  }));
  planner.push(await measure(() => {
    reads = 0;
    const plan = planCompaction(messages, null, config, { allowEmptyTail: true, maxRetainedTokens: 240 });
    assert.ok(plan.ok);
    assert.equal(plan.cutIndex, size - 4);
    assert.equal(plan.estimatedTokensBefore, size * 32);
    assert.equal(plan.estimatedSuffixTokens, 128);
    return { size, reads, cut: plan.cutIndex, before: plan.estimatedTokensBefore, tail: plan.estimatedSuffixTokens };
  }));
}
for (const size of [128, 256, 512, 1024, 2048]) {
  const prefix = Array.from({ length: size }, (_, index) => ({
    role: 'user', content: 'x'.repeat(32) + '测例🌱' + String(index),
  }));
  const signal = new AbortController().signal;
  segments.push(await measure(async () => {
    const parts = [];
    await summarizeBounded({
      prefix, config, priorSummary: null, maxInputTokens: 131_072, signal,
      async summarize([message], part) {
        parts.push({ chars: message.content.length, spans: part.spans.length, measured: part.measured });
        return 'short summary';
      },
    });
    assert.equal(parts.length, 1);
    assert.equal(parts[0].spans, size);
    return { size, ...parts[0] };
  }));
}
console.log(JSON.stringify({ node: process.version, platform: process.platform, planner, segments }, null, 2));
