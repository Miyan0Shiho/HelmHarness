import { describe, expect, it } from 'vitest';
import { activeRequest } from '../src/context/active-request.js';
import type { HistoryMessage } from '../src/domain/messages.js';
import { estimateMessagesTokens } from '../src/internal/estimate.js';
import { assistantText } from './support/bounded-provider.js';

const input = (content: string) => ({ role: 'user', content } as const);
const history: HistoryMessage[] = [input('PREVIOUS'), assistantText('older reply'),
  input('first'), assistantText('report'), input('correction'), assistantText('reply'), input('stop')];

describe('active run user messages after a checkpoint', () => {
  it('carries only covered messages of this run in order, without changing the durable records', () => {
    const before = structuredClone(history);
    const r = activeRequest(history, 2, 6, 1000, true);
    expect(r.state).toBe('carried');
    expect(r.positions).toEqual([2,4]);
    expect(r.messages.slice(1)).toEqual([input('first'), input('correction')]);
    expect(r.messages[0]?.role).toBe('system');
    expect(r.tokens).toBe(estimateMessagesTokens(r.messages));
    expect(history).toEqual(before);
    expect(activeRequest(history, 2, 2, 1000, true).state).toBe('retained');
    expect(activeRequest(history, 2, 6, 1000, false).state).toBe('disabled');
    expect(activeRequest(history, 6, 6, 1000, true).messages).toEqual([]);
    expect(() => activeRequest(history, 1, 4, 1000, true)).toThrow(/boundary/);
  });
  it('omits the whole group when the correction is oversized or attached, with no partial text or media', () => {
    const attached: HistoryMessage = { ...input('instead'), contentBlocks: [{ type: 'text', text: 'file' }] };
    const r = activeRequest([input('first'), attached], 0, 2, 50000, true);
    expect(r).toMatchObject({ state: 'attachments', messages: [], positions: [], tokens: 0 });
    const tooLarge = activeRequest([input('first'), input('界'.repeat(2048))], 0, 2, 50000, true);
    expect(tooLarge).toMatchObject({ state: 'over_limit', limit: 2048, messages: [], positions: [], tokens: 0 });
    const sample = activeRequest(history, 2, 6, 1000, true);
    expect(activeRequest(history, 2, 6, sample.tokens * 4 - 1, true).state).toBe('over_limit');
    expect(activeRequest(history, 2, 6, sample.tokens * 4, true).state).toBe('carried');
  });
});
