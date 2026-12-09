import { describe, expect, it } from 'vitest';
import { UserMessageOriginSchema } from '../src/domain/messages.js';
import { createRuntime } from '../src/runtime.js';
import { estimateMessageTokens } from '../src/internal/estimate.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';

describe('host-supplied user message origin', () => {
  it('budgets the full automation instructions independently of the display label', () => {
    const content = 'Long original instructions must remain in the context budget. '.repeat(100);
    expect(estimateMessageTokens({ role: 'user', content, origin: { kind: 'automation', label: '继续目标' } }))
      .toBe(estimateMessageTokens({ role: 'user', content }));
    expect(estimateMessageTokens({ role: 'user', content }))
      .toBeGreaterThan(estimateMessageTokens({ role: 'user', content: '继续目标' }));
  });

  it('persists bounded cloned metadata while the provider receives the full original content', async () => {
    const store = new MemoryStore();
    const provider = new ScriptedProvider();
    const runtime = createRuntime({ store, provider, tools: new ScriptedTools() });
    const origin: { kind: 'automation'; label: string } = { kind: 'automation', label: '继续目标' };
    const text = 'Full internal instructions: CANARY_FULL_ORIGIN_CONTENT and exact revision 19.';
    try {
      provider.enqueueEvents(textEvents('done'));
      const pending = runtime.submit({ sessionId: 's1', requestId: 'host-request', text, origin });
      origin.label = 'mutated after admission';
      await (await pending).done;
      expect(store.eventsOfType('message.user')[0]?.message).toEqual({ role: 'user', content: text,
        origin: { kind: 'automation', label: '继续目标' } });
      expect(provider.requests[0]?.messages.at(-1)).toMatchObject({ role: 'user', content: text });
      provider.enqueueEvents(textEvents('ordinary answer'));
      await (await runtime.submit({ sessionId: 's1', requestId: 'goal:looks-internal:r1', text })).done;
      expect(store.eventsOfType('message.user')[1]?.message).toEqual({ role: 'user', content: text });
    } finally { await runtime.close(); }
  });

  it('rejects invalid labels before reserving or executing a run', async () => {
    const store = new MemoryStore();
    const provider = new ScriptedProvider();
    const runtime = createRuntime({ store, provider, tools: new ScriptedTools() });
    try {
      for (const label of ['', ' '.repeat(3), 'x'.repeat(121), 'bad\u0000label', 'line\nlabel']) {
        await expect(runtime.submit({ sessionId: 's1', requestId: 'bad', text: 'full',
          origin: { kind: 'automation', label } })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      }
      expect(UserMessageOriginSchema.safeParse({ kind: 'user', label: 'spoof' }).success).toBe(false);
      expect(UserMessageOriginSchema.safeParse({ kind: 'automation', label: 'ok', extra: true }).success).toBe(false);
      expect(store.events).toEqual([]);
      expect(provider.requests).toEqual([]);
    } finally { await runtime.close(); }
  });

  it('summarizes original automation instructions and leaves the full history intact', async () => {
    const store = new MemoryStore();
    const provider = new ScriptedProvider();
    const raw = 'CANARY_ORIGINAL_AUTOMATION: verify the actual output and exact input. '.repeat(20);
    store.seed('s1', [
      { role: 'user', content: raw, origin: { kind: 'automation', label: 'short display' } },
      { role: 'assistant', content: 'old answer '.repeat(20), reasoning: '', toolCalls: [], finishReason: 'stop' },
      { role: 'user', content: 'recent question' },
      { role: 'assistant', content: 'recent answer', reasoning: '', toolCalls: [], finishReason: 'stop' },
    ]);
    const runtime = createRuntime({ store, provider, tools: new ScriptedTools(), config: {
      compaction: { minPrefixTokens: 1, targetRecentTokens: 1, minRecentMessages: 2 },
    } });
    try {
      provider.enqueueEvents(textEvents('Verified summary.'));
      expect((await (await runtime.compact({ sessionId: 's1', requestId: 'compact' })).done).status).toBe('compacted');
      expect(provider.requests[0]?.messages.some(message => message.role === 'user' && message.content.includes(raw))).toBe(true);
      expect(store.messagesOf('s1')[0]).toMatchObject({ content: raw, origin: { label: 'short display' } });
    } finally { await runtime.close(); }
  });
});
