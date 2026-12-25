import { describe, expect, it } from 'vitest';
import { DEFAULT_COMPACTION_CONFIG, renderSummaryMessage } from '../src/context/compaction.js';
import { summarizeBounded } from '../src/context/summary-budget.js';
import type { HistoryMessage } from '../src/domain/messages.js';
import { estimateMessagesTokens, estimateTokens } from '../src/internal/estimate.js';

describe('summary input provenance', () => {
  it('round-trips every included code unit, including split astral characters and a bounded prior summary', async () => {
    const prefix: HistoryMessage[] = [
      { role: 'user', content: '第一个'.repeat(390) + '🌳'.repeat(403) },
      { role: 'assistant', content: 'start', reasoning: 'PRIVATE', finishReason: 'tool_calls',
        toolCalls: [{ id: 't', name: 'read_file', argumentsJson: '{"path":"input"}' },
          { id: 't2', name: 'read_file', argumentsJson: '{"path":"input"}' }] },
      { role: 'tool', toolCallId: 't', isError: false, content: '🌊'.repeat(1500) + 'not-in-input' },
    ];
    const config = { ...DEFAULT_COMPACTION_CONFIG, summaryInstructions: 'Summarize only the evidence.' };
    const units = prefix.map(m => renderSummaryMessage(m, config.maxToolResultChars));
    const restored = ['', '', ''];
    let count = 0;
    const final = await summarizeBounded({
      prefix, config, priorSummary: 'First-' + '早😀'.repeat(700) + '-Last', signal: new AbortController().signal,
      maxInputTokens: 1056,
      onRender(rendered, ranges) {
        expect(rendered).toEqual(units);
        for (const [i, message] of prefix.entries()) {
          const unit = rendered[i]!;
          expect(unit.slice(...ranges[i]!.contentRange)).toBe(message.role === 'tool'
            ? message.content.slice(0, config.maxToolResultChars) : message.content);
          if (message.role === 'assistant') expect(ranges[i]!.argumentRanges.map(range => unit.slice(...range)))
            .toEqual(message.toolCalls.map(call => call.argumentsJson));
        }
      },
      async summarize(messages, part) {
        const body = messages[0]!.content;
        expect(part.segment).toEqual(count++);
        expect(body).not.toContain('PRIVATE');
        expect(body).not.toContain('not-in-input');
        expect(part.measured).toBe(estimateMessagesTokens(messages) + estimateTokens(config.summaryInstructions));
        expect(part.measured).toBeLessThanOrEqual(1056);
        expect(part.rolling.omitted.length).toEqual(1);
        const { kept, omitted, text } = part.rolling;
        expect([...kept, ...omitted].reduce((n, [start, end]) => n + end - start, 0)).toBe(part.prior.length);
        for (const [start, end] of kept) expect(text).toContain(part.prior.slice(start, end));
        for (const span of part.spans) {
          const got = body.slice(span.target, span.target + span.end - span.start);
          expect(got).toBe(units[span.index]!.slice(span.start, span.end));
          expect(span.start).toBe(restored[span.index]!.length);
          expect(got).not.toMatch(/[\uD800-\uDFFF]/u);
          restored[span.index] += got;
        }
        return 'result ' + part.segment + '重'.repeat(610);
      },
    });
    expect(restored).toEqual(units);
    expect(count).toBeGreaterThan(3);
    expect(final.startsWith('result ' + (count - 1))).toBe(true);
  });
});

describe('fitting complete tool receipts in a single summary', () => {
  const input = (content: string): HistoryMessage => ({ role: 'tool', isError: false, content, toolCallId: 'read' });
  async function trial(contents: string[], budget: number, fitShortTails: boolean, priorSummary?: string) {
    const sent: string[] = [];
    let limit = -1;
    await summarizeBounded({
      prefix: contents.map(input), config: DEFAULT_COMPACTION_CONFIG, maxInputTokens: budget, fitShortTails,
      signal: new AbortController().signal, priorSummary: priorSummary ?? null,
      onRender(units, ranges, cap) {
        limit = cap;
        for (const [i, unit] of units.entries()) {
          const body = unit.slice(...ranges[i]!.contentRange);
          expect(body).toBe(contents[i]!.slice(0, body.length));
          expect(body).not.toMatch(/[\uD800-\uDFFF]/u);
        }
      },
      async summarize(messages, segment) {
        expect(segment.measured).toBeLessThanOrEqual(budget);
        sent.push(messages[0]!.content);
        return 'ok';
      },
    });
    return { sent, limit };
  }

  it('preserves the whole receipt when a near-tail ID fits, while explicit caps remain hard', async () => {
    const receipt = 'x'.repeat(2707) + 'VOL-T9Q4\n';
    const before = await trial([receipt], 6144, false);
    const after = await trial([receipt], 6144, true);
    expect(before.sent).toHaveLength(1);
    expect(before.sent[0]).not.toContain('VOL-T9Q4');
    expect(after.sent).toHaveLength(1);
    expect(after.limit).toBe(2716);
    expect(after.sent[0]).toContain(receipt);
    expect(after.sent[0]).not.toContain('[result truncated]');
  });
  it('accounts for current instructions, prior notes and all receipts without introducing a second request', async () => {
    const results = ['a'.repeat(2400), 'b'.repeat(2400)];
    expect((await trial(results, 1600, true)).limit).toBe(2400);
    const constrained = await trial(results, 1200, true);
    expect(constrained.limit).toBe(2000);
    expect(constrained.sent).toHaveLength(1);
    expect((await trial(results, 1600, true, '存'.repeat(450))).limit).toBe(2000);
    expect((await trial(['y'.repeat(3500), 'z'.repeat(3000)], 9000, true)).limit).toBe(2000);
  });
  it('uses full Unicode scalars at a hard clipping boundary', async () => {
    const output = await trial(['a'.repeat(1999) + '🌿Z'], 1200, false);
    expect(output.sent[0]).toContain('aa\n[result truncated]');
    expect(output.sent[0]).not.toContain('🌿');
  });
});
