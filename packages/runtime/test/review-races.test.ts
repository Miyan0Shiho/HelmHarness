import { expect, it } from 'vitest';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';
import { waitFor } from './support/deferred.js';

it('review: new submission is rejected while the same session is compacting', async () => {
  const store = new MemoryStore();
  store.seed('s', [
    { role: 'user', content: 'important '.repeat(80) },
    { role: 'assistant', content: 'acknowledged '.repeat(80), reasoning: '', toolCalls: [], finishReason: 'stop' },
    { role: 'user', content: 'recent question' },
    { role: 'assistant', content: 'recent answer', reasoning: '', toolCalls: [], finishReason: 'stop' },
  ]);
  const provider = new ScriptedProvider();
  provider.enqueue({ kind: 'wait-for-abort' });
  provider.enqueueEvents(textEvents('new run must not start'));
  const runtime = createRuntime({ store, provider, tools: new ScriptedTools(), config: {
    compaction: { minPrefixTokens: 1, targetRecentTokens: 1, minRecentMessages: 2 },
    cancelTimeoutMs: 100,
  } });
  const compaction = await runtime.compact({ sessionId: 's', requestId: 'compact' });
  await waitFor(() => provider.requests.length === 1, 'compaction provider');
  try {
    await expect(runtime.submit({ sessionId: 's', requestId: 'new', text: 'continue' })).rejects.toMatchObject({ code: 'COMPACTION_BUSY' });
  } finally {
    await runtime.cancelCompaction(compaction.compactionId);
    await runtime.close();
  }
});

it('review: failed terminal persistence cannot report completed', async () => {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  provider.enqueueEvents(textEvents('successful model output'));
  store.failAppendOnce(event => event.type === 'run.status' && event.status === 'completed');
  const runtime = createRuntime({ store, provider, tools: new ScriptedTools() });
  try {
    const handle = await runtime.submit({ sessionId: 's', requestId: 'once', text: 'hello' });
    const outcome = await handle.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('STORE_FAILURE');
  } finally { await runtime.close(); }
});

it('preserves a committed answer but honors a stop before the success transition', async () => {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  provider.enqueueEvents(textEvents('answer'));
  const stops: string[] = [];
  const runtime = createRuntime({ store, provider, tools: new ScriptedTools(),
    hooks: { async onStop({ status }) { stops.push(status); } },
  });
  let stopped: Promise<unknown> | undefined;
  runtime.subscribe(({ event }) => {
    if (event.type === 'message.assistant' && event.runId !== null) stopped = runtime.cancel(event.runId);
  });
  try {
    const handle = await runtime.submit({ sessionId: 's', requestId: 'stop', text: 'question' });
    expect((await handle.done).status).toBe('cancelled');
    await expect(stopped).resolves.toMatchObject({ status: 'cancelled', finishReason: null, error: null });
    expect(store.eventsOfType('message.assistant').map(e => e.message.content)).toEqual(['answer']);
    expect(store.eventsOfType('run.status').map(e => e.status)).toEqual(['running', 'cancelled']);
    expect(stops).toEqual(['cancelled']);
  } finally { await runtime.close(); }
});

it('does not begin prompt hooks after a stop while publishing the user message', async () => {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  const prompts: string[] = [];
  const runtime = createRuntime({ store, provider, tools: new ScriptedTools(),
    hooks: { async beforeUserPrompt({ text }) { prompts.push(text); return { decision: 'allow' }; } },
  });
  runtime.subscribe(({ event }) => {
    if (event.type === 'message.user' && event.runId !== null) void runtime.cancel(event.runId);
  });
  try {
    const handle = await runtime.submit({ sessionId: 's', requestId: 'stop', text: 'question' });
    expect((await handle.done).status).toBe('cancelled');
    expect(prompts).toEqual([]);
    expect(provider.requests).toHaveLength(0);
    expect(store.messagesOf('s')).toEqual([{ role: 'user', content: 'question' }]);
  } finally { await runtime.close(); }
});
