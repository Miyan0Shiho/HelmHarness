import { expect, it } from 'vitest';
import { DEFAULT_COMPACTION_CONFIG, findClosedBoundaries, planCompaction } from '../src/context/compaction.js';
import { buildModelMessages } from '../src/context/projection.js';
import type { HistoryMessage } from '../src/domain/messages.js';
import { estimateHistoryTokens, estimateMessagesTokens } from '../src/internal/estimate.js';

it('allows only complete, rejected duplicate slots within a closed tool group', () => {
  const proposal: HistoryMessage = {
    role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
    toolCalls: ['x', 'y', 'x'].map((id, i) => ({ id, name: 'read' + i, argumentsJson: '{}' })),
  };
  const receipt = (toolCallId: string, isError: boolean): HistoryMessage => ({
    role: 'tool', content: isError ? 'rejected' : 'ok', toolCallId, isError,
  });
  const closed = [proposal, receipt('x', true), receipt('y', false), receipt('x', true)];
  expect(findClosedBoundaries(closed, 0)).toEqual({ boundaries: [0, 4], incomplete: false });
  for (const bad of [
    closed.slice(0, 3), [...closed, receipt('x', true)],
    [proposal, receipt('x', false), ...closed.slice(2)], [...closed.slice(0, 3), receipt('x', false)],
    [...closed.slice(0, 3), proposal, receipt('x', true)],
  ]) {
    expect(findClosedBoundaries(bad, 0).incomplete).toBe(true);
    expect(planCompaction(bad, null, DEFAULT_COMPACTION_CONFIG, { allowEmptyTail: true }))
      .toEqual({ ok: false, reason: 'history_incomplete' });
  }
});

it('stops before subtracting an unsafe aggregate even when each image charge is valid', () => {
  const history: HistoryMessage[] = ['one', 'two'].map(content => ({
    role: 'user', content, contentBlocks: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }],
  }));
  const options = { imageTokensPerImage: 2 ** 52, allowEmptyTail: true };
  expect(() => estimateHistoryTokens(history.slice(0, 1), options)).not.toThrow();
  expect(() => estimateHistoryTokens(history, options)).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
  expect(() => planCompaction(history, null, DEFAULT_COMPACTION_CONFIG, options))
    .toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
});

it.each([240, 0])('reads each visible body once across many candidates with tail budget %i', limit => {
  const counts = Array<number>(256).fill(0);
  const history: HistoryMessage[] = counts.map((_, i) => ({
    role: 'user', get content() { counts[i] = counts[i]! + 1; return 'x'.repeat(96) + '测例🌱'; },
  }));
  const prior = { checkpointId: 'cp', sessionId: 's', cutIndex: 16, coveredMessages: 16,
    estimatedTokensBefore: 512, estimatedTokensAfter: 80, summary: 'short note', createdAt: 1 };
  const plan = planCompaction(history, prior, {
    ...DEFAULT_COMPACTION_CONFIG, minPrefixTokens: 50, targetRecentTokens: 120,
  }, { allowEmptyTail: true, maxRetainedTokens: limit });
  expect(plan.ok && plan.cutIndex).toBe(limit === 0 ? 256 : 252);
  expect(counts.slice(0, prior.cutIndex).reduce((sum, n) => sum + n, 0)).toBe(0);
  expect(Math.max(...counts)).toBe(1);
  expect(counts.reduce((sum, n) => sum + n, 0)).toBe(history.length - prior.cutIndex);
});

it('agrees with independent whole-slice estimates for closed cuts, rich content, prior summaries and exact thresholds', () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'AAAA' } as const;
  const history: HistoryMessage[] = [
    { role: 'user', content: 'older context' },
    { role: 'assistant', content: 'ack', reasoning: 'first reasoning', toolCalls: [], finishReason: 'stop' },
    { role: 'user', content: '检查', contentBlocks: [image] },
    { role: 'assistant', content: 'plan', reasoning: 'calling tools', finishReason: 'tool_calls',
      toolCalls: ['a', 'b'].map(id => ({ id, name: 'inspect', argumentsJson: '{}' })) },
    { role: 'tool', content: 'one', toolCallId: 'b', isError: false, structuredContent: { data: [1, '🌱'] } },
    { role: 'tool', content: 'two', toolCallId: 'a', isError: false, contentBlocks: [image, { type: 'text', text: 'longer result' }] },
    { role: 'assistant', content: 'ready', reasoning: 'r'.repeat(97), toolCalls: [], finishReason: 'stop' },
    { role: 'user', content: 'continue' },
  ];
  for (const from of [0, 2, 6]) {
    const prior = from ? { checkpointId: 'cp', sessionId: 's', cutIndex: from, coveredMessages: from,
      estimatedTokensBefore: 512, estimatedTokensAfter: 80, summary: 'TOOL RESULT x\nASSISTANT: old', createdAt: 1 } : null;
    for (const includeAllReasoning of [false, true]) for (const imageTokensPerImage of [0, 1024]) {
      const measure = (slice: HistoryMessage[]) => estimateHistoryTokens(slice, { includeAllReasoning, imageTokensPerImage });
      const cuts = [1, 2, 3, 6, 7, 8].filter(c => c > from).map(cutIndex => ({
        cutIndex, prefix: measure(history.slice(from, cutIndex)), suffix: measure(history.slice(cutIndex)),
      }));
      const before = estimateMessagesTokens(buildModelMessages(history, prior), { includeAllReasoning, imageTokensPerImage });
      for (const allowEmptyTail of [false, true]) for (const minRecentMessages of [0, 2]) {
        for (const { prefix, suffix } of cuts) for (const offset of [-1, 0, 1]) {
          const minPrefixTokens = prefix + offset;
          const targetRecentTokens = Math.max(0, suffix + offset);
          const maxRetainedTokens = suffix;
          const options = { allowEmptyTail, includeAllReasoning, imageTokensPerImage, maxRetainedTokens };
          const config = { ...DEFAULT_COMPACTION_CONFIG, minRecentMessages, minPrefixTokens, targetRecentTokens };
          const eligible = cuts.filter(c => c.prefix >= minPrefixTokens);
          const expected = eligible.filter(c => history.length - c.cutIndex >= minRecentMessages
            && c.suffix >= targetRecentTokens && c.suffix <= maxRetainedTokens).at(-1)
            ?? (allowEmptyTail ? eligible.at(-1) : undefined);
          const plan = planCompaction(history, prior, config, options);
          if (expected === undefined) {
            expect(plan).toEqual({ ok: false, reason: 'not_enough_history' });
          } else {
            expect(plan.ok && [plan.cutIndex, plan.estimatedTokensBefore, plan.estimatedSuffixTokens,
              plan.estimatedTokensAfterSummaryPlaceholder]).toEqual([expected.cutIndex, before, expected.suffix, expected.suffix]);
          }
        }
      }
    }
  }
});
