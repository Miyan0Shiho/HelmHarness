import { describe, expect, it } from 'vitest';
import type { JsonObject } from '../src/domain/json.js';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';

function fixture() {
  const store = new MemoryStore();
  const tools = new ScriptedTools();
  const provider = new ScriptedProvider();
  tools.add('read', { run: (_, ctx) => ({ content: 'receipt:' + ctx.toolCallId, isError: false }) });
  const list = tools.list.bind(tools);
  tools.list = () => list().map(tool => ({ ...tool, concurrency: 'read_only_parallel' }));
  const runtime = createRuntime({ store, tools, provider });
  const start = (requestId = 'first') => runtime.submit({ sessionId: 's', requestId, text: 'try' });
  return { store, tools, provider, runtime, start };
}

describe('tool group recovery', () => {
  it('can compact and continue after every duplicate proposal received its own error', async () => {
    const { store, tools, provider, runtime } = fixture();
    provider.enqueueEvents(toolEvents([toolCall('same', 'read', {}), toolCall('same', 'read', {})]));
    provider.enqueueEvents(textEvents('no action'));
    provider.enqueueEvents(textEvents('recent answer '.repeat(150)));
    provider.enqueueEvents(textEvents('two rejected proposals'));
    provider.enqueueEvents(textEvents('recovered'));
    const submit = async (requestId: string, text: string) =>
      (await runtime.submit({ sessionId: 's', requestId, text })).done;
    try {
      expect((await submit('first', 'old request '.repeat(200))).status).toBe('completed');
      expect(store.eventsOfType('tool.finished').map(e => [e.message.toolCallId, e.message.isError]))
        .toEqual([['same', true], ['same', true]]);
      expect(tools.executions).toEqual([]);
      expect((await submit('recent', 'new request')).status).toBe('completed');
      const cut = await (await runtime.compact({ sessionId: 's', requestId: 'cut' })).done;
      expect(cut).toMatchObject({ status: 'compacted', checkpoint: { cutIndex: 5 } });
      expect((await submit('next', 'continue')).status).toBe('completed');
      expect(provider.requests.at(-1)?.messages[0]?.content).toContain('two rejected proposals');
      expect(provider.requests.at(-1)?.messages.some(m => m.role === 'tool')).toBe(false);
      expect(tools.executions).toEqual([]);
    } finally { await runtime.close(); }
  });

  it.each(['before', 'after'] as const)('fails closed when the proposal append fails %s commit', async stage => {
    const { store, tools, provider, runtime, start } = fixture();
    provider.enqueueEvents(toolEvents([toolCall('a', 'read', {}), toolCall('b', 'read', {})]));
    const append = store.appendEvent.bind(store);
    store.appendEvent = async event => {
      if (event.type !== 'message.assistant') return append(event);
      if (stage === 'after') await append(event);
      throw new Error('proposal acknowledgement lost');
    };
    try {
      const run = await start();
      expect(await run.done).toMatchObject({ status: 'failed', error: { code: 'STORE_FAILURE' } });
      expect(tools.executions).toEqual([]);
      expect(store.eventsOfType('tool.finished')).toEqual([]);
      expect(store.getRun(run.runId)?.status).toBe(stage === 'after' ? 'running' : 'failed');
      if (stage === 'after') await expect(start('next')).rejects.toMatchObject({ code: 'SESSION_BUSY' });
      expect(provider.requests).toHaveLength(1);
    } finally { await runtime.close(); }
  });

  it.each([
    ['invalid', { type: 'not-a-schema-type' }],
    ['asynchronous', { $async: true, type: 'object' }],
  ] as const)('closes every proposal before failing an %s schema', async (_, schema: JsonObject) => {
    const { store, tools, provider, runtime, start } = fixture();
    tools.add('broken', { inputSchema: schema, run: () => ({ content: 'never', isError: false }) });
    provider.enqueueEvents(toolEvents([toolCall('a', 'read', {}), toolCall('b', 'broken', {})]));
    provider.enqueueEvents(textEvents('next request'));
    try {
      expect(await (await start()).done).toMatchObject({ status: 'failed', error: { code: 'TOOL_SCHEMA_INVALID' } });
      expect(tools.executions).toEqual([]);
      expect(store.eventsOfType('tool.finished').map(e => [e.message.toolCallId, e.message.isError]))
        .toEqual([['a', true], ['b', true]]);
      expect((await (await start('next')).done).status).toBe('completed');
      expect(provider.requests[1]?.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
    } finally { await runtime.close(); }
  });

  it.each(['before', 'after'] as const)('preserves parallel results on failure %s the first receipt commit', async stage => {
    const { store, tools, provider, runtime, start } = fixture();
    provider.enqueueEvents(toolEvents([toolCall('a', 'read', {}), toolCall('b', 'read', {})]));
    provider.enqueueEvents(textEvents('next request'));
    const append = store.appendEvent.bind(store);
    let failed = false;
    store.appendEvent = async event => {
      if (event.type === 'tool.finished' && !failed) {
        failed = true;
        if (stage === 'after') await append(event);
        throw new Error('receipt acknowledgement lost');
      }
      return append(event);
    };
    try {
      expect(await (await start()).done).toMatchObject({ status: 'failed', error: { code: 'STORE_FAILURE' } });
      expect(tools.executions).toHaveLength(2);
      expect(store.eventsOfType('tool.finished').map(e => [e.message.toolCallId, e.message.content]))
        .toEqual([['a', 'receipt:a'], ['b', 'receipt:b']]);
      expect((await (await start('next')).done).status).toBe('completed');
      expect(provider.requests[1]?.messages.filter(m => m.role === 'tool').map(m => m.content))
        .toEqual(['receipt:a', 'receipt:b']);
    } finally { await runtime.close(); }
  });

  it.each(['reordered', 'different'] as const)('verifies the entire durable receipt on a %s JSON readback', async mode => {
    const { store, tools, provider, runtime, start } = fixture();
    tools.add('table', { run: () => ({
      content: 'rows', isError: false, structuredContent: { label: 'result', values: [{ id: 'one', selected: true }] },
    }) });
    provider.enqueueEvents(toolEvents([toolCall('rows', 'table', {})]));
    const append = store.appendEvent.bind(store);
    store.appendEvent = async event => {
      if (event.type !== 'tool.finished') return append(event);
      await append({ ...event, message: {
        ...event.message, structuredContent: { values: [{ selected: mode === 'reordered', id: 'one' }], label: 'result' },
      } });
      throw new Error('receipt acknowledgement lost');
    };
    try {
      const run = await start();
      expect(await run.done).toMatchObject({ status: 'failed', error: { code: 'STORE_FAILURE' } });
      expect(store.eventsOfType('tool.finished')).toHaveLength(1);
      expect(store.getRun(run.runId)?.status).toBe(mode === 'reordered' ? 'failed' : 'running');
      expect(tools.executions).toHaveLength(1);
    } finally { await runtime.close(); }
  });

  it('keeps an incomplete tool group reserved for restart recovery if the journal stays unavailable', async () => {
    const { store, tools, provider, runtime, start } = fixture();
    store.failAppends(event => event.type === 'tool.finished', 100);
    provider.enqueueEvents(toolEvents([toolCall('read', 'read', {})]));
    try {
      const run = await start();
      expect(await run.done).toMatchObject({ status: 'failed', error: { code: 'STORE_FAILURE' } });
      expect(tools.executions).toHaveLength(1);
      expect(store.getRun(run.runId)?.status).toBe('running');
      await expect(start('next')).rejects.toMatchObject({ code: 'SESSION_BUSY' });
      expect(provider.requests).toHaveLength(1);
    } finally { await runtime.close(); }
  });

  it('does not describe a dispatched parent as unexecuted if a child journal fails', async () => {
    const { store, tools, provider, runtime, start } = fixture();
    tools.add('run_code', { run: async (_, ctx) => ctx.invokeTool!('read', {}) });
    store.failAppendOnce(event => event.type === 'tool.subcall.finished');
    provider.enqueueEvents(toolEvents([toolCall('parent', 'run_code', {})]));
    try {
      expect(await (await start()).done).toMatchObject({ status: 'failed', error: { code: 'STORE_FAILURE' } });
      expect(tools.executions.map(tool => tool.name)).toEqual(['run_code', 'read']);
      expect(store.eventsOfType('tool.finished')[0]?.message).toMatchObject({
        isError: true, content: expect.stringMatching(/external effect.*unknown/i),
      });
    } finally { await runtime.close(); }
  });
});
