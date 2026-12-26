import { describe, expect, it } from 'vitest';
import { recentReads } from '../src/context/recent-reads.js';
import type { AssistantMessage, HistoryMessage, ToolMessage } from '../src/domain/messages.js';

const user = { role: 'user', content: 'Follow the two data files.' } as const;
const call = (id: string, name = 'read_file') => ({ id, name, argumentsJson: JSON.stringify({ path: id }) });
const tool = (id: string): ToolMessage => ({ role: 'tool', toolCallId: id, content: 'text ' + id, isError: false });
const pair: AssistantMessage = {
  role: 'assistant', reasoning: 'x'.repeat(3000), content: '',
  toolCalls: [call('a'), call('b')], finishReason: 'tool_calls',
};
const group = [user, pair, tool('a'), tool('b')];
const result = (rows: readonly HistoryMessage[]) => recentReads(rows, 0, rows.length, 6000);

describe('recent read-only exchange after an automatic cut', () => {
  it('charges the full exchange including prior reasoning, preserving original order and additional safety headroom', () => {
    const usage = result(group);
    expect(usage).toMatchObject({ state: 'carried', start: 1, end: 4 });
    expect(usage.tokens).toBeGreaterThan(result([user, { ...pair, reasoning: '' }, ...group.slice(2)]).tokens + 700);
    expect(usage.allowance).toBeGreaterThanOrEqual(128);
    const exact = usage.tokens + usage.allowance;
    expect(recentReads(group, 0, group.length, exact).state).toBe('carried');
    expect(recentReads(group, 0, group.length, exact - 1).state).toBe('no_room');
    expect(recentReads(group, 0, group.length, -1).state).toBe('no_room');
  });

  it('never crosses the current request, an existing suffix, later steering or a mismatched group', () => {
    expect(recentReads(group, 1, 4, 6000).state).toBe('ineligible');
    expect(recentReads(group, 0, 3, 6000).state).toBe('ineligible');
    expect(recentReads([...group,user], 4, 5, 6000).state).toBe('ineligible');
    expect(recentReads(group, 0, 4, Number.NaN).state).toBe('ineligible');
    for (const rows of [[...group, user], group.slice(0,3), [user,pair,tool('b'),tool('b')],
      [user,pair,tool('a'),tool('c')], [user,pair,tool('a'),user,tool('b')], [...group,tool('c')]])
      expect(result(rows).state).toBe('ineligible');
  });

  it('withholds mixed, rejected, structured, unclosed and oversized batches as a unit', () => {
    for (const change of [{ isError: true }, { structuredContent: {} },
      { contentBlocks: [{ type: 'text' as const, text: 'attachment' }] }]) {
      expect(result([user,pair,tool('a'),{ ...tool('b'), ...change }]).state).toBe('ineligible');
    }
    for (const change of [{ finishReason: 'length' as const }, { toolCalls: [call('a'),call('a')] },
      { toolCalls: [call('a'),call('b','write_file')] }, { toolCalls: [call(''),call('b')] }])
      expect(result([user,{ ...pair, ...change },tool('a'),tool('b')]).state).toBe('ineligible');
    const long = (n: number) => {
      const keys = Array.from({ length: n }, (_, i) => 'file' + i);
      return result([user, { ...pair, toolCalls: keys.map(k => call(k)) }, ...keys.map(tool)]);
    };
    expect(long(32).state).toBe('carried');
    expect(long(33).state).toBe('ineligible');
  });
});
