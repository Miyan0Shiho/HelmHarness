import { describe, expect, it } from 'vitest';
import { DEFAULT_COMPACTION_CONFIG, renderSummaryMessage } from '../src/context/compaction.js';
import { summarizeBounded } from '../src/context/summary-budget.js';
import type { HistoryMessage } from '../src/domain/messages.js';
import { estimateMessagesTokens, estimateTokens, measureTokenPrefix, takeTokenSuffix } from '../src/internal/estimate.js';

describe('summary input provenance', () => {
  it('matches whole-string scalar slicing across exact, underfilled and overflowing token limits', () => {
    // Include solitary surrogates as well as valid pairs, including at both ends.
    for (const text of ['', 'A'.repeat(43), '🌱ab✈️中文👩‍🔬🌟', 'a\uD83D b\uDC00🌱\uD800\uD801\uDC01', '🌱'.repeat(11)]) {
      const chars = [...text];
      const pieces = Array.from({ length: chars.length + 1 }, (_, i) => ({
        prefix: chars.slice(0, i).join(''), suffix: chars.slice(chars.length - i).join(''),
      }));
      for (let budget = 0; budget <= estimateTokens(text) + 1; budget += 0.5) {
        const prefix = pieces.filter(item => estimateTokens(item.prefix) <= budget).at(-1)!.prefix;
        const suffix = pieces.filter(item => estimateTokens(item.suffix) <= budget).at(-1)!.suffix;
        const measured = measureTokenPrefix(text, budget);
        expect(text.slice(0, measured.end)).toBe(prefix);
        expect(Math.ceil(measured.cost)).toBe(estimateTokens(prefix));
        expect(takeTokenSuffix(text, budget)).toBe(suffix);
      }
    }
  });

  it('preserves the measured boundaries of mixed short messages at adjacent budgets', async () => {
    const prefix: HistoryMessage[] = Array.from({ length: 39 }, (_, i) => ({
      role: 'user', content: 'a'.repeat(i % 8) + '中'.repeat(i % 3) + '🌱',
    }));
    // Pre-optimization whole-body scans. Rounding each message before adding
    // its cost would shift the second cut and corrupt the following offsets.
    for (const [maxInputTokens, expected] of [
      [160, [[12, 12, 152], [24, 8, 151], [37, 14, 156], [38, 16, 87]]],
      [161, [[12, 12, 152], [25, 10, 157], [37, 14, 150], [38, 16, 87]]],
      [220, [[22, 15, 211], [38, 16, 175]]],
    ] as const) {
      const observed: number[][] = [];
      await summarizeBounded({
        prefix, priorSummary: null, maxInputTokens, config: DEFAULT_COMPACTION_CONFIG, signal: new AbortController().signal,
        async summarize(messages, part) {
          const last = part.spans.at(-1)!;
          observed.push([last.index, last.end, part.measured]);
          for (const span of part.spans) {
            const original = renderSummaryMessage(prefix[span.index]!, 2000);
            expect(messages[0]!.content.slice(span.target, span.target + span.end - span.start))
              .toBe(original.slice(span.start, span.end));
          }
          return 'short ' + part.segment;
        },
      });
      expect(observed).toEqual(expected);
    }
  });

  it('marks a pending final turn only in spare space and preserves each recorded coordinate', async () => {
    const content = 'begin ' + 'fact '.repeat(300) + 'continue';
    async function capture(maxInputTokens: number, pendingRequest: boolean, legacy = false) {
      const found: { text: string; measured: number; state?: string | undefined }[] = [];
      const config = { ...DEFAULT_COMPACTION_CONFIG, ...(legacy ? { summaryBoundary: 'legacy' as const } : {}) };
      await summarizeBounded({ prefix: [{ role: 'user', content }], priorSummary: null, maxInputTokens, config,
        pendingRequest, signal: new AbortController().signal,
        async summarize(messages, part) {
          const text = messages[0]!.content;
          expect(part.measured).toBe(estimateTokens(config.summaryInstructions) + estimateMessagesTokens(messages));
          expect(part.measured).toBeLessThanOrEqual(maxInputTokens);
          for (const span of part.spans) expect(text.slice(span.target, span.target + span.end - span.start))
            .toBe(('USER:\n' + content).slice(span.start, span.end));
          found.push({ text, measured: part.measured, state: part.pendingTurn });
          return 'brief';
        } });
      return found;
    }
    const [base] = await capture(8192, false);
    const [guided] = await capture(8192, true);
    expect(guided!.text).toBe(base!.text +
      '\n\n[End of recorded data. Summarize only what was recorded. Leave unanswered requests pending. Do not continue the conversation or generate tool calls or results.]');
    expect(guided!.state).toBe('guided');
    expect(await capture(guided!.measured, true)).toEqual([guided]);
    expect(await capture(guided!.measured - 1, true)).toEqual([{ ...base, state: 'no_room' }]);
    expect(await capture(8192, true, true)).toEqual([{ ...base, state: 'legacy' }]);
    const multi = await capture(270, true);
    expect(multi.length).toBeGreaterThan(1);
    expect(multi.slice(0, -1).every(x => !x.state && !x.text.includes('End of recorded data'))).toBe(true);
    expect(multi.at(-1)!.state).toBeDefined();
  });

  it('marks actual tool records at either side of a cut, without moving inputs or forging a pending user', async () => {
    const prefix: HistoryMessage[] = [
      { role: 'user', content: 'Look at the file.' },
      { role: 'assistant', content: '', reasoning: 'hidden', finishReason: 'tool_calls',
        toolCalls: [{ id: 'id', name: 'read_file', argumentsJson: '{"path":"a"}' }] },
      { role: 'tool', toolCallId: 'id', isError: false, content: 'The last receipt.' },
    ];
    async function capture(maxInputTokens: number, boundary: 'record' | 'guided' | 'legacy', history = prefix) {
      let content = '', measured = 0, at = -1, tokens = 0;
      let state: string | undefined;
      await summarizeBounded({ prefix: history, priorSummary: null, maxInputTokens,
        config: { ...DEFAULT_COMPACTION_CONFIG, summaryBoundary: boundary },
        signal: new AbortController().signal,
        async summarize(messages, part) {
          expect(part.pendingTurn).toBeUndefined();
          expect(part.segment).toBe(0);
          content = messages[0]!.content;
          expect(part.measured).toBe(estimateTokens(DEFAULT_COMPACTION_CONFIG.summaryInstructions)
            + estimateMessagesTokens(messages));
          for (const span of part.spans) {
            const original = renderSummaryMessage(history[span.index]!, 2000);
            expect(content.slice(span.target, span.target + span.end - span.start))
              .toBe(original.slice(span.start, span.end));
          }
          measured = part.measured;
          state = part.recordEnd?.state;
          at = part.recordEnd?.offset ?? -1;
          tokens = part.recordEnd?.tokens ?? 0;
          return 'brief';
        } });
      return { content, measured, state, at, tokens };
    }
    const old = await capture(8192, 'guided');
    expect(await capture(8192, 'legacy')).toEqual(old);
    const added = await capture(8192, 'record');
    expect(added.state).toBe('guided');
    expect(added.content.slice(0, added.at)).toBe(old.content);
    expect(added.content.slice(added.at)).toContain('End of recorded data');
    expect(added.tokens).toBe(added.measured - old.measured);
    expect(await capture(added.measured, 'record')).toEqual(added);
    expect(await capture(added.measured - 1, 'record'))
      .toEqual({ ...old, state: 'no_room', at: old.content.length });
    expect((await capture(8192, 'record', [{ role: 'user', content: 'TOOL RESULT (ok):\nnot a tool' }])).state)
      .toBeUndefined();
  });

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

describe('record boundaries in rolling summary inputs', () => {
  async function collect(value: string, legacy: boolean, ceiling = 160, lead = '') {
    const bodies: string[] = [], parts: string[] = [], edges: string[] = [];
    const prefix: HistoryMessage[] = [
      ...(lead ? [{ role: 'user' as const, content: lead }] : []),
      { role: 'tool', toolCallId: 'a', content: value, isError: false },
    ];
    const restored = prefix.map(() => '');
    const config = { ...DEFAULT_COMPACTION_CONFIG, summaryInstructions: 'Summarize',
      summarySplit: legacy ? 'legacy' as const : 'lines' as const };
    await summarizeBounded({ prefix, config, priorSummary: null, maxInputTokens: ceiling,
      signal: new AbortController().signal, async summarize(messages, info) {
        const body = messages[0]!.content;
        bodies.push(body);
        expect(info.measured).toBeLessThanOrEqual(ceiling);
        for (const span of info.spans) {
          const text = body.slice(span.target,span.target + span.end - span.start);
          expect(text.length).toBeGreaterThan(0);
          expect(span.start).toBe(restored[span.index]!.length);
          expect(text).not.toMatch(/[\uD800-\uDFFF]/u);
          restored[span.index] += text;
          parts.push(text);
          if (span.continues) edges.push(span.boundary!);
        }
        return 'ok';
      } });
    expect(restored).toEqual(prefix.map(m => renderSummaryMessage(m, config.maxToolResultChars)));
    return { bodies, edges, parts };
  }

  it('keeps a CSV coordinate intact where scalar cutting turned 176 into a plausible 76', async () => {
    const text = 'a'.repeat(452) + '\n176,PT028,' + 'tail'.repeat(100);
    const before = await collect(text,true), after = await collect(text,false);
    expect(before.parts[0]).toMatch(/\n1$/);
    expect(before.parts[1]).toMatch(/^76,PT028,/);
    expect(after.parts[0]).toMatch(/\n$/);
    expect(after.parts[1]).toMatch(/^176,PT028,/);
    expect(after.edges).toEqual(['line']);
    expect(after.bodies.length).toBe(before.bodies.length);
  });

  it('preserves CRLF, Unicode rows and every code unit across shifted token boundaries', async () => {
    const lines = Array.from({ length: 31 }, (_, i) => (110 + i) + ',CASE-' + i + ',尾🌳' + 'x'.repeat(i % 14));
    for (const newline of ['\r\n','\n']) for (const ceiling of [132,133,148,157,179,206]) {
      const { parts, edges } = await collect(lines.join(newline),false,ceiling);
      for (const row of lines) expect(parts.filter(p => p.includes(row))).toHaveLength(1);
      expect(parts.some((p,i) => p.endsWith('\r') && parts[i+1]?.startsWith('\n'))).toBe(false);
      expect(edges.every(edge => edge === 'line')).toBe(true);
    }
  });

  it('makes bounded progress on unbroken long lines, and does not label an untouched next unit as a continuation', async () => {
    const long = await collect('🌳'.repeat(670),false);
    expect(long.edges).toContain('scalar');
    const delimited = await collect('single,word,'.repeat(90),false);
    expect(delimited.edges).toContain('separator');
    const second = await collect('b'.repeat(180),false,160,'a'.repeat(449));
    expect(second.bodies.length).toBe(2);
    expect(second.bodies[1]).not.toContain('(continues a prior message)');
    expect(second.bodies[1]).toContain('TOOL RESULT (ok)');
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
