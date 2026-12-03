import { expect, it } from 'vitest';
import { z } from 'zod';
import { createDeepSeekProvider } from '../src/provider/deepseek.js';
import { startChatFixture, contentChunk, finishChunk } from './support/chat-fixture.js';

it('review: tool-enabled replay preserves reasoning on an assistant turn without tool calls', async () => {
  const fixture = await startChatFixture();
  fixture.enqueue({ chunks: [contentChunk('ok'), finishChunk('stop')] });
  try {
    const provider = createDeepSeekProvider({ apiKey: 'fixture-only', baseURL: fixture.baseURL });
    for await (const _event of provider.stream({
      model: 'deepseek-flash', instructions: 'fixture',
      messages: [{ role: 'assistant', content: 'earlier answer', reasoning: 'earlier thought', toolCalls: [], finishReason: 'stop' }],
      tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' }, requiresApproval: false }],
    }, { signal: new AbortController().signal })) { /* consume the real loopback SDK stream */ }
    const messages = z.array(z.object({ role: z.string(), reasoning_content: z.string().optional() })).parse(fixture.requests[0]?.body.messages);
    expect(messages.find(message => message.role === 'assistant')?.reasoning_content).toBe('earlier thought');
  } finally { await fixture.close(); }
});

it('review: outgoing requests have explicit reasoning effort and a bounded output budget', async () => {
  const fixture = await startChatFixture();
  fixture.enqueue({ chunks: [contentChunk('ok'), finishChunk('stop')] });
  try {
    const provider = createDeepSeekProvider({ apiKey: 'fixture-only', baseURL: fixture.baseURL });
    for await (const _event of provider.stream({ model: 'deepseek-flash', instructions: '', messages: [{ role: 'user', content: 'hello' }], tools: [] }, { signal: new AbortController().signal })) {}
    expect(fixture.requests[0]?.body.reasoning_effort).toBe('low');
    expect(fixture.requests[0]?.body.max_tokens).toBe(8192);
  } finally { await fixture.close(); }
});
