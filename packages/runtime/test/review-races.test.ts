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
