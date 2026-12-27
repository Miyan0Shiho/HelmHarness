import { describe, expect, it } from 'vitest';
import { createRuntime } from '../src/runtime.js';
import type { ToolExecutionContext } from '../src/ports/tools.js';
import { deferred, waitFor } from './support/deferred.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';

const input = { sessionId: 's', requestId: 'r', text: 'act' };

// The production grace period is zero or one millisecond in these fixtures.
// Keep a separate watchdog only to expose a deadlock on an ignored signal.
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const watchdog = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Runtime waited indefinitely for an adapter')), 1000);
  });
  try { return await Promise.race([promise, watchdog]); }
  finally { clearTimeout(timer); }
}

describe('forced stop', () => {
  it.each(['prompt', 'instructions', 'provider', 'summary'] as const)('close settles even if %s ignores abort', async phase => {
    const provider = new ScriptedProvider();
    const store = new MemoryStore();
    const started = deferred<void>();
    const release = deferred<void>();
    const stall = async () => { started.resolve(); await release.promise; };
    if (phase === 'summary') {
      store.seed('s', [
        { role: 'user', content: 'Long task. '.repeat(900) },
        { role: 'assistant', content: 'stored', toolCalls: [], reasoning: '', finishReason: 'stop' },
      ]);
    }
    provider.onRequest = () => started.resolve();
    provider.enqueue({ kind: 'gated-events', gate: release.promise, events: textEvents('late') });
    const runtime = createRuntime({
      store, provider, tools: new ScriptedTools(),
      config: {
        cancelTimeoutMs: 1, contextWindowTokens: 512, reservedOutputTokens: 64, contextSafetyMarginTokens: 16,
        compaction: { minPrefixTokens: 1, targetRecentTokens: 1, minRecentMessages: 1 },
      },
      hooks: { async beforeUserPrompt() { if (phase === 'prompt') await stall(); return { decision: 'allow' }; } },
      instructions: { async load() { if (phase === 'instructions') await stall(); return ''; } },
    });
    try {
      const run = await runtime.submit(input);
      await started.promise;
      await bounded(runtime.close());
      expect((await run.done).status).toBe('cancelled');
      if (phase === 'summary') {
        expect(store.eventsOfType('compaction.cancelled')).toHaveLength(1);
        expect(store.checkpointOf('s')).toBeNull();
      }
      const count = store.events.length;
      release.resolve();
      await new Promise(resolve => setImmediate(resolve));
      expect(store.events).toHaveLength(count);
      expect(provider.requests).toHaveLength(phase === 'provider' || phase === 'summary' ? 1 : 0);
    } finally { release.resolve(); await runtime.close(); }
  });

  it.each(['write', 'run_code'] as const)('closes an uncooperative %s before a queued correction and terminal event', async entry => {
    const store = new MemoryStore();
    const provider = new ScriptedProvider();
    const tools = new ScriptedTools();
    const started = deferred<void>();
    const release = deferred<void>();
    const returned = deferred<void>();
    tools.add('write', { async run(_, ctx) {
      started.resolve();
      await release.promise;
      ctx.onProgress?.({ text: 'late progress' });
      returned.resolve();
      return { content: 'late success', isError: false };
    } });
    tools.add('run_code', { run: (_, ctx) => ctx.invokeTool!('write', {}) });
    provider.enqueueEvents(toolEvents([toolCall('slow', entry, {}), toolCall('later', 'write', {})]));
    provider.enqueueEvents(textEvents('next'));
    const runtime = createRuntime({ provider, store, tools, config: { cancelTimeoutMs: 1 } });
    try {
      const run = await runtime.submit(input);
      await started.promise;
      await runtime.steer({ sessionId: 's', runId: run.runId, requestId: 'fix', text: 'Only read' });
      expect((await bounded(runtime.cancel(run.runId))).status).toBe('cancelled');
      expect(store.eventsOfType('tool.finished').map(e => e.message.toolCallId)).toEqual(['slow', 'later']);
      expect(store.eventsOfType('tool.finished')[0]?.message).toMatchObject({
        isError: true, content: expect.stringMatching(/external effect.*unknown/i),
      });
      expect(store.eventsOfType('tool.subcall.finished')).toHaveLength(entry === 'run_code' ? 1 : 0);
      expect(store.messagesOf('s').map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
      expect(store.events.at(-1)?.event).toMatchObject({
        type: 'run.status', status: 'cancelled', reason: 'cancelled_after_timeout',
      });
      expect(tools.executions.filter(tool => tool.name === 'write')).toHaveLength(1);
      const settled = store.events.length;
      release.resolve();
      await returned.promise;
      await new Promise(resolve => setImmediate(resolve));
      expect(store.events).toHaveLength(settled);
      const next = await runtime.submit({ ...input, requestId: 'next' });
      expect((await next.done).status).toBe('completed');
      expect(JSON.stringify(provider.requests[1])).not.toContain('late success');
    } finally { release.resolve(); await runtime.close(); }
  });

  it.each(['hook', 'permission', 'prepare', 'post'] as const)('closes one proposal even if %s never returns', async phase => {
    const provider = new ScriptedProvider();
    const store = new MemoryStore();
    const tools = new ScriptedTools();
    const started = deferred<void>();
    const release = deferred<void>();
    const stall = async () => { started.resolve(); await release.promise; };
    tools.add('read', { run: () => ({ content: 'real result', isError: false }) });
    const prepare = tools.prepare.bind(tools);
    tools.prepare = async (call, value) => {
      if (phase === 'prepare') await stall();
      return prepare(call, value);
    };
    provider.enqueueEvents(toolEvents([toolCall('c', 'read', {})]));
    const runtime = createRuntime({
      provider, store, tools, config: { cancelTimeoutMs: 0 },
      hooks: {
        async beforeToolUse() { if (phase === 'hook') await stall(); return { decision: 'allow' }; },
        async afterToolUse() { if (phase === 'post') await stall(); return {}; },
      },
      permissions: { async evaluate() { if (phase === 'permission') await stall(); return { kind: 'allow' }; } },
    });
    try {
      const run = await runtime.submit(input);
      await started.promise;
      expect((await bounded(runtime.cancel(run.runId))).status).toBe('cancelled');
      expect(tools.executions).toHaveLength(phase === 'post' ? 1 : 0);
      const receipts = store.eventsOfType('tool.finished');
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.message.isError).toBe(phase !== 'post');
      if (phase === 'post') expect(receipts[0]?.message.content).toBe('real result');
    } finally { release.resolve(); await runtime.close(); }
  });

  it('does not emit progress after the tool has returned', async () => {
    const provider = new ScriptedProvider();
    const store = new MemoryStore();
    const tools = new ScriptedTools();
    const release = deferred<void>();
    let progress: ToolExecutionContext['onProgress'];
    tools.add('stream', { run(_, ctx) {
      progress = ctx.onProgress;
      progress?.({ text: 'during' });
      return { content: 'finished', isError: false };
    } });
    provider.enqueueEvents(toolEvents([toolCall('c', 'stream', {})]));
    provider.enqueue({ kind: 'gated-events', gate: release.promise, events: textEvents('answer') });
    const runtime = createRuntime({ provider, store, tools });
    try {
      const run = await runtime.submit(input);
      await waitFor(() => provider.requests.length === 2, 'second request');
      progress?.({ text: 'after' });
      release.resolve();
      await run.done;
      expect(store.eventsOfType('tool.progress').map(event => event.text)).toEqual(['during']);
    } finally { release.resolve(); await runtime.close(); }
  });

  it('retains an already returned parallel result when another tool ignores cancellation', async () => {
    const provider = new ScriptedProvider();
    const store = new MemoryStore();
    const tools = new ScriptedTools();
    const release = deferred<void>();
    const completed = deferred<void>();
    tools.add('read', { async run(_, ctx) {
      if (ctx.toolCallId === 'slow') await release.promise;
      return { content: ctx.toolCallId, isError: false };
    } });
    const list = tools.list.bind(tools);
    tools.list = () => list().map(tool => ({ ...tool, concurrency: 'read_only_parallel' }));
    provider.enqueueEvents(toolEvents([toolCall('slow', 'read', {}), toolCall('fast', 'read', {})]));
    const runtime = createRuntime({
      provider, store, tools, config: { cancelTimeoutMs: 1 },
      hooks: { async afterToolUse(ctx) { if (ctx.toolCallId === 'fast') completed.resolve(); return {}; } },
    });
    try {
      const run = await runtime.submit(input);
      await completed.promise;
      await new Promise(resolve => setImmediate(resolve));
      await bounded(runtime.cancel(run.runId));
      expect(store.eventsOfType('tool.finished').map(({ message }) => [message.toolCallId, message.isError]))
        .toEqual([['slow', true], ['fast', false]]);
    } finally { release.resolve(); await runtime.close(); }
  });
});
