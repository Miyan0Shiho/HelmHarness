import { expect, it } from 'vitest';
import { createRuntime, estimateMessagesTokens, estimateTokens, type Provider, type ProviderEvent, type ProviderRequest } from '../src/index.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedTools } from './support/scripted-tools.js';

it('independent: automatic summary requests also fit the configured context budget', async () => {
  const store = new MemoryStore();
  store.seed('bounded', [
    { role: 'user', content: 'Keep the objective BLUE-WHALE. '.repeat(200) },
    { role: 'assistant', content: 'Acknowledged. '.repeat(200), reasoning: '', toolCalls: [], finishReason: 'stop' },
    { role: 'user', content: 'Recent request.' },
    { role: 'assistant', content: 'Recent answer.', reasoning: '', toolCalls: [], finishReason: 'stop' },
  ]);
  const requests: ProviderRequest[] = [];
  const available = 512 - 32 - 16;
  const provider: Provider = {
    id: 'bounded-provider',
    async *stream(request): AsyncIterable<ProviderEvent> {
      requests.push(request);
      const measured = estimateMessagesTokens(request.messages) + estimateTokens(request.instructions);
      if (measured > available) throw new Error('Provider rejected oversized input');
      const summary = request.instructions.includes('compact, factual summary');
      yield { type: 'turn', message: { role: 'assistant', content: summary ? 'Goal BLUE-WHALE.' : 'Continued.', reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
    },
  };
  const runtime = createRuntime({ store, provider, tools: new ScriptedTools(), config: {
    systemPrompt: 'System.', contextWindowTokens: 512, reservedOutputTokens: 32, contextSafetyMarginTokens: 16,
    compaction: { minPrefixTokens: 1, minRecentMessages: 2, targetRecentTokens: 1 },
  } });
  try {
    const result = await (await runtime.submit({ sessionId: 'bounded', requestId: 'one', text: 'Continue' })).done;
    expect(result.status).toBe('completed');
    expect(requests.every(request => estimateMessagesTokens(request.messages) + estimateTokens(request.instructions) <= available)).toBe(true);
  } finally { await runtime.close(); }
});
