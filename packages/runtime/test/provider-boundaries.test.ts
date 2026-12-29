import { describe, expect, it } from 'vitest';
import { ProviderError } from '../src/domain/errors.js';
import type { Provider, ProviderEvent } from '../src/ports/provider.js';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';

const input = { sessionId: 's', requestId: 'r', text: 'run' };
const usage = { promptTokens: 10, completionTokens: 3, totalTokens: 13 };
const write = toolEvents([toolCall('call', 'write', {})]);
const answer = textEvents('ok').at(-1)!;

describe('provider stream boundaries', () => {
  it('snapshots a host retry restriction for just one run, independent of the display origin', async () => {
    const provider = new ScriptedProvider(), store = new MemoryStore();
    const failure = new ProviderError('provider_network', 'lost response', { retriable: true });
    const runtime = createRuntime({ store, tools: new ScriptedTools(), provider, config: { maxProviderRetries: 1 } });
    try {
      provider.enqueue({ kind: 'error', error: failure });
      const restricted: typeof input & { disableProviderRetries?: true } = { ...input, disableProviderRetries: true };
      const pending = runtime.submit(restricted);
      delete restricted.disableProviderRetries;
      expect(await (await pending).done).toMatchObject({ status: 'failed', error: { code: 'provider_network' } });
      expect(provider.requests).toHaveLength(1);
      expect(store.eventsOfType('provider.retrying')).toHaveLength(0);

      provider.enqueue({ kind: 'error', error: failure });
      provider.enqueueEvents([answer]);
      const ordinary = await runtime.submit({ ...input, requestId: 'second', origin: { kind: 'automation', label: 'label only' } });
      expect((await ordinary.done).status).toBe('completed');
      expect(provider.requests).toHaveLength(3);
      expect(store.eventsOfType('provider.retrying')).toMatchObject([{ runId: ordinary.runId, maxAttempts: 1 }]);
    } finally { await runtime.close(); }
  });

  it('rebuilds the request when a correction supersedes retry backoff', async () => {
    const provider = new ScriptedProvider();
    provider.enqueue({ kind: 'error', error: new ProviderError('provider_network', 'lost', { retriable: true }) });
    provider.enqueueEvents([answer]);
    const store = new MemoryStore();
    const runtime = createRuntime({ store, tools: new ScriptedTools(), provider, config: { maxProviderRetries: 1 } });
    const correction = 'Do not repeat the original request';
    runtime.subscribe(({ event }) => {
      if (event.type === 'provider.retrying' && event.runId !== null) void runtime.steer({
        sessionId: event.sessionId, runId: event.runId, requestId: 'fix', text: correction,
      });
    });
    try {
      const result = await (await runtime.submit(input)).done;
      expect(provider.requests[1]?.messages.at(-1)).toEqual({ role: 'user', content: correction });
      expect(provider.requests).toHaveLength(2);
      expect(store.eventsOfType('message.assistant').map(e => e.step)).toEqual([1]);
      expect(result.status).toBe('completed');
    } finally { await runtime.close(); }
  });

  it.each([
    { kind: 'usage without deltas', event: { type: 'usage', usage } },
    { kind: 'a complete turn without deltas', event: answer },
    { kind: 'a tool proposal without deltas', event: write[0]! },
  ] satisfies { kind: string; event: ProviderEvent }[])('never retries after $kind', async ({ event }) => {
    let attempts = 0;
    const provider: Provider = {
      id: 'fixture',
      async *stream() {
        if (attempts++ === 0) {
          yield event;
          throw new ProviderError('provider_network', 'lost stream', { retriable: true });
        }
        yield answer;
      },
    };
    const store = new MemoryStore();
    const tools = new ScriptedTools();
    const runtime = createRuntime({ store, tools, provider, config: { maxProviderRetries: 2 } });
    try {
      const result = await (await runtime.submit(input)).done;
      expect(attempts).toBe(1);
      expect(result).toMatchObject({ status: 'failed', error: { code: 'provider_network' } });
      expect(store.eventsOfType('provider.retrying')).toHaveLength(0);
      expect(store.eventsOfType('message.assistant')).toHaveLength(0);
      expect(tools.executions).toHaveLength(0);
    } finally { await runtime.close(); }
  });

  it.each([
    { type: 'content', delta: 'late answer' },
    { type: 'reasoning', delta: 'late reasoning' },
    { type: 'tool_call_delta', index: 0, argumentsDelta: '{}' },
    { type: 'usage', usage },
    answer,
  ] satisfies ProviderEvent[])('rejects a $type event after the terminal tool proposal', async late => {
    const store = new MemoryStore();
    const provider = new ScriptedProvider();
    provider.enqueueEvents([...write, late]);
    provider.enqueueEvents([answer]);
    const tools = new ScriptedTools();
    tools.add('write', { run: () => ({ content: 'written', isError: false }) });
    const runtime = createRuntime({ store, tools, provider, config: { maxProviderRetries: 2 } });
    try {
      const result = await (await runtime.submit(input)).done;
      expect(tools.executions).toHaveLength(0);
      expect(result).toMatchObject({ status: 'failed', error: { code: 'provider_protocol' } });
      expect(store.eventsOfType('assistant.delta')).toHaveLength(0);
      expect(store.eventsOfType('message.assistant')).toHaveLength(0);
      expect(provider.requests).toHaveLength(1);
    } finally { await runtime.close(); }
  });
});
