import { describe, expect, it } from 'vitest';
import { createRuntime } from '../src/runtime.js';
import type { ToolExecutionContext } from '../src/ports/tools.js';
import { deferred, waitFor } from './support/deferred.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';

const input = { sessionId: 's', requestId: 'r', text: 'act' };

it.each([
  { maxSteps: 0 }, { maxSteps: Infinity }, { maxSteps: 1.5 },
  { maxProviderRetries: -1 }, { maxProviderRetries: NaN }, { maxProviderRetries: Infinity },
  { cancelTimeoutMs: -1 }, { cancelTimeoutMs: 0.5 }, { cancelTimeoutMs: 2 ** 31 },
  { compaction: { minPrefixTokens: NaN } }, { compaction: { targetRecentTokens: -1 } },
  { compaction: { minRecentMessages: 0.5 } }, { compaction: { maxToolResultChars: Infinity } },
  { compaction: { maxToolResultChars: -1 } },
])('rejects invalid execution limits before accepting work %o', config => {
  expect(() => createRuntime({
    provider: new ScriptedProvider(), store: new MemoryStore(), tools: new ScriptedTools(), config,
  })).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }));
});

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

  it.each([false, true])('persists accepted progress in order before a receipt (cancel=%s)', async cancel => {
    const provider = new ScriptedProvider();
    const store = new MemoryStore();
    const tools = new ScriptedTools();
    const release = deferred<void>();
    const started = deferred<void>();
    const append = store.appendEvent.bind(store);
    store.appendEvent = async event => {
      if (event.type === 'tool.progress' && event.text === 'first') {
        started.resolve();
        await release.promise;
      }
      return append(event);
    };
    tools.add('stream', { run(_, ctx) {
      ctx.onProgress?.({ text: 'first' });
      ctx.onProgress?.({ stream: 'stderr', text: 'second' });
      return { content: 'real result', isError: false };
    } });
    provider.enqueueEvents(toolEvents([toolCall('c', 'stream', {})]));
    provider.enqueueEvents(textEvents('answer'));
    const runtime = createRuntime({ provider, store, tools, config: { cancelTimeoutMs: 1 } });
    try {
      const run = await runtime.submit(input);
      await started.promise;
      await new Promise(resolve => setImmediate(resolve));
      if (cancel) void runtime.cancel(run.runId);
      expect(store.eventsOfType('tool.progress')).toHaveLength(0);
      expect(store.eventsOfType('tool.finished')).toHaveLength(0);
      expect(provider.requests).toHaveLength(1);
      release.resolve();
      expect((await bounded(run.done)).status).toBe(cancel ? 'cancelled' : 'completed');
      expect(store.eventsOfType('tool.progress').map(e => [e.stream, e.text])).toEqual([
        ['stdout', 'first'], ['stderr', 'second'],
      ]);
      expect(store.eventsOfType('tool.finished')[0]?.message).toMatchObject({ content: 'real result', isError: false });
      expect(store.trace.lastIndexOf('persist:tool.progress')).toBeLessThan(store.trace.indexOf('persist:tool.finished'));
      expect(store.events.at(-1)?.event.type).toBe('run.status');
    } finally { release.resolve(); await runtime.close(); }
  });

  it('reports a lost progress update without discarding later chunks or repeating a tool', async () => {
    const provider = new ScriptedProvider();
    const store = new MemoryStore();
    const tools = new ScriptedTools();
    let gaps = 0;
    store.failAppendOnce(e => e.type === 'tool.progress');
    tools.add('stream', { run(_, ctx) {
      ctx.onProgress?.({ text: 'first' });
      ctx.onProgress?.({ text: 'second' });
      return { content: 'result', isError: false };
    } });
    provider.enqueueEvents(toolEvents([toolCall('c', 'stream', {})]));
    provider.enqueueEvents(textEvents('answer'));
    const runtime = createRuntime({ provider, store, tools,
      diagnostics: { record(_, kind) { if (kind === 'capture.gap') gaps++; } },
    });
    try {
      expect((await (await runtime.submit(input)).done).status).toBe('completed');
      expect(store.eventsOfType('tool.progress').map(e => e.text)).toEqual(['second']);
      expect(tools.executions).toHaveLength(1);
      expect(gaps).toBe(1);
    } finally { await runtime.close(); }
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

describe('manual compaction cancellation', () => {
  function setup(phase: 'pre' | 'provider' | 'post' | 'notification' | 'commit') {
    const provider = new ScriptedProvider();
    const store = new MemoryStore();
    const release = deferred<void>();
    const started = deferred<void>();
    const stall = async () => { started.resolve(); await release.promise; };
    store.seed('s', [
      { role: 'user', content: 'Old task. '.repeat(500) },
      { role: 'assistant', content: 'older answer', toolCalls: [], reasoning: '', finishReason: 'stop' },
      { role: 'user', content: 'recent question' },
      { role: 'assistant', content: 'recent answer', toolCalls: [], reasoning: '', finishReason: 'stop' },
    ]);
    const append = store.appendEvent.bind(store);
    store.appendEvent = async event => {
      if (phase === 'commit' && event.type === 'compaction.completed') await stall();
      return append(event);
    };
    if (phase === 'provider') {
      provider.onRequest = () => started.resolve();
      provider.enqueue({ kind: 'gated-events', gate: release.promise, events: textEvents('late summary') });
    } else provider.enqueueEvents(textEvents('short summary'));
    const runtime = createRuntime({
      provider, store, tools: new ScriptedTools(),
      config: { cancelTimeoutMs: 0, compaction: { minPrefixTokens: 1, targetRecentTokens: 1, minRecentMessages: 2 } },
      hooks: {
        async beforeCompact() { if (phase === 'pre') await stall(); return { decision: 'allow' }; },
        async afterCompact() { if (phase === 'post') await stall(); },
        async onNotification() { if (phase === 'notification') await stall(); },
      },
    });
    return { provider, store, runtime, release, started: started.promise };
  }

  it.each(['pre', 'provider', 'post', 'notification'] as const)('settles a stuck %s according to the durable cut', async phase => {
    const { provider, store, runtime, release, started } = setup(phase);
    try {
      const handle = await runtime.compact(input);
      await started;
      const outcome = await bounded(runtime.cancelCompaction(handle.compactionId));
      const committed = phase === 'post' || phase === 'notification';
      expect(outcome.status).toBe(committed ? 'compacted' : 'cancelled');
      expect(store.eventsOfType('compaction.completed')).toHaveLength(committed ? 1 : 0);
      expect(store.eventsOfType('compaction.cancelled')).toHaveLength(committed ? 0 : 1);
      expect(store.checkpointOf('s')?.summary).toBe(committed ? 'short summary' : undefined);
      expect(provider.requests).toHaveLength(phase === 'pre' ? 0 : 1);
      const count = store.events.length;
      release.resolve();
      await new Promise(resolve => setImmediate(resolve));
      expect(store.events).toHaveLength(count);
    } finally { release.resolve(); await runtime.close(); }
  });

  it('waits for an in-flight checkpoint transaction, without a competing cancellation receipt', async () => {
    const { store, runtime, release, started } = setup('commit');
    try {
      const handle = await runtime.compact(input);
      await started;
      let completed = false;
      const stopped = runtime.cancelCompaction(handle.compactionId).then(result => { completed = true; return result; });
      await new Promise(resolve => setImmediate(resolve));
      expect(completed).toBe(false);
      release.resolve();
      expect((await bounded(stopped)).status).toBe('compacted');
      expect(store.eventsOfType('compaction.completed')).toHaveLength(1);
      expect(store.eventsOfType('compaction.cancelled')).toHaveLength(0);
    } finally { release.resolve(); await runtime.close(); }
  });

  it('shutdown cancels a summary and releases the session without a late checkpoint', async () => {
    const { store, runtime, release, started } = setup('provider');
    try {
      const handle = await runtime.compact(input);
      await started;
      await bounded(runtime.close());
      expect((await handle.done).status).toBe('cancelled');
      release.resolve();
      await new Promise(resolve => setImmediate(resolve));
      expect(store.checkpointOf('s')).toBeNull();
      expect(store.eventsOfType('compaction.cancelled')).toHaveLength(1);
    } finally { release.resolve(); await runtime.close(); }
  });
});

describe('shutdown admission', () => {
  it('cancels a manual reservation crossing shutdown before any summary hook or provider call', async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const store = Object.assign(new MemoryStore(), {
      async reserveCompaction() {
        entered.resolve();
        await release.promise;
        return { kind: 'created' as const };
      },
    });
    store.seed('s', [
      { role: 'user', content: 'Long notes. '.repeat(900) },
      { role: 'assistant', content: 'noted', toolCalls: [], reasoning: '', finishReason: 'stop' },
    ]);
    const provider = new ScriptedProvider();
    let hooks = 0;
    const runtime = createRuntime({
      store, provider, tools: new ScriptedTools(),
      config: { compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 0 } },
      hooks: { async beforeCompact() { hooks++; return { decision: 'allow' }; } },
    });
    try {
      const request = runtime.compact(input);
      await bounded(entered.promise);
      const closing = runtime.close();
      release.resolve();
      await bounded(closing);
      expect((await (await request).done).status).toBe('cancelled');
      expect(store.eventsOfType('compaction.cancelled')).toHaveLength(1);
      expect(provider.requests).toHaveLength(0);
      expect(hooks).toBe(0);
    } finally { release.resolve(); await runtime.close(); }
  });

  it.each(['reserve', 'terminal'] as const)('waits for a %s write and never starts new work after close', async phase => {
    const store = new MemoryStore();
    const provider = new ScriptedProvider();
    const release = deferred<void>();
    const entered = deferred<void>();
    const pause = async () => { entered.resolve(); await release.promise; };
    const reserve = store.reserveRun.bind(store);
    store.reserveRun = async request => {
      const reserved = await reserve(request);
      if (phase === 'reserve') await pause();
      return reserved;
    };
    const append = store.appendEvent.bind(store);
    store.appendEvent = async event => {
      if (phase === 'terminal' && event.type === 'run.status' && event.status === 'completed') await pause();
      return append(event);
    };
    provider.enqueueEvents(textEvents('answer'));
    const runtime = createRuntime({ store, provider, tools: new ScriptedTools(), config: { cancelTimeoutMs: 0 } });
    try {
      const submitting = runtime.submit(input);
      await entered.promise;
      let closed = false;
      const closing = runtime.close().then(() => { closed = true; });
      await new Promise(resolve => setImmediate(resolve));
      expect(closed).toBe(false);
      release.resolve();
      await bounded(closing);
      const run = await submitting;
      expect((await run.done).status).toBe(phase === 'reserve' ? 'cancelled' : 'completed');
      expect(store.getRun(run.runId)?.status).toBe(phase === 'reserve' ? 'cancelled' : 'completed');
      expect(provider.requests).toHaveLength(phase === 'reserve' ? 0 : 1);
      await expect(runtime.submit({ ...input, requestId: 'after' })).rejects.toThrow(/closed/i);
      await expect(runtime.compact({ ...input, requestId: 'compact' })).rejects.toThrow(/closed/i);
    } finally { release.resolve(); await runtime.close(); }
  });

  it.each(['submit', 'compact'] as const)('does not let a pending %s snapshot cross shutdown', async action => {
    const store = new MemoryStore();
    const provider = new ScriptedProvider();
    const release = deferred<void>();
    const entered = deferred<void>();
    const load = store.loadSession.bind(store);
    store.loadSession = async sessionId => {
      entered.resolve();
      await release.promise;
      return load(sessionId);
    };
    const runtime = createRuntime({ store, provider, tools: new ScriptedTools() });
    try {
      const operation = runtime[action](input);
      await entered.promise;
      const closing = runtime.close();
      release.resolve();
      await expect(operation).rejects.toThrow(/closed/i);
      await bounded(closing);
      expect(store.events).toHaveLength(0);
      expect(provider.requests).toHaveLength(0);
    } finally { release.resolve(); await runtime.close(); }
  });
});
