import { expect, it } from 'vitest';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolEvents, toolCall } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';
import { deferred, waitFor } from './support/deferred.js';

it.each([true, false])('orders a same-ID correction after the initial user message (committed=%s)', async committed => {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  provider.enqueueEvents(textEvents('done'));
  const ready = deferred<void>();
  const resume = deferred<void>();
  const append = store.appendEvent.bind(store);
  store.appendEvent = async event => {
    if (event.type === 'message.user' && event.message.content === 'first') {
      ready.resolve();
      await resume.promise;
      if (!committed) throw new Error('initial message unavailable');
    }
    return append(event);
  };
  const runtime = createRuntime({ store, provider, tools: new ScriptedTools() });
  try {
    const run = await runtime.submit({ sessionId: 's', requestId: 'same', text: 'first' });
    await ready.promise;
    const queued = runtime.steer({ sessionId: 's', runId: run.runId, requestId: 'same', text: 'second' });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(store.eventsOfType('steering.queued')).toHaveLength(0);
    resume.resolve();
    if (committed) {
      await queued;
      expect((await run.done).status).toBe('completed');
      expect(store.typesForRun(run.runId).filter(t => t === 'message.user' || t === 'steering.queued'))
        .toEqual(['message.user', 'steering.queued', 'message.user']);
      expect(provider.requests[0]?.messages.map(m => m.content)).toEqual(['first', 'second']);
    } else {
      await expect(queued).rejects.toMatchObject({ code: 'STORE_FAILURE' });
      expect((await run.done).status).toBe('failed');
      expect(store.eventsOfType('steering.queued')).toHaveLength(0);
      expect(provider.requests).toHaveLength(0);
    }
  } finally { resume.resolve(); await runtime.close(); }
});

it.each(['before', 'after', 'persistent', 'unknown', 'queue'] as const)(
  'protects a correction across journal failure (%s)', async mode => {
    const store = new MemoryStore();
    const provider = new ScriptedProvider();
    provider.enqueueEvents(textEvents('should not be sent'));
    const ready = deferred<void>();
    const resume = deferred<void>();
    const runtime = createRuntime({
      store, provider, tools: new ScriptedTools(),
      instructions: { async load() { ready.resolve(); await resume.promise; return ''; } },
    });
    const append = store.appendEvent.bind(store);
    let attempts = 0;
    store.appendEvent = async event => {
      if (mode === 'queue' && event.type === 'steering.queued') {
        await append(event);
        throw new Error('queue acknowledgement lost');
      }
      if (event.type === 'message.user' && event.requestId === 'fix') {
        attempts++;
        if (mode === 'persistent') throw new Error('journal unavailable');
        if (attempts === 1) {
          if (mode === 'after') await append(event);
          if (mode === 'unknown') await append({ ...event, message: { role: 'user', content: 'different' } });
          throw new Error('application acknowledgement lost');
        }
      }
      return append(event);
    };
    try {
      const run = await runtime.submit({ sessionId: 's', requestId: 'start', text: 'Draft a plan' });
      await ready.promise;
      const queued = runtime.steer({ sessionId: 's', runId: run.runId, requestId: 'fix', text: 'Only summarize' });
      if (mode === 'queue') await expect(queued).rejects.toMatchObject({ code: 'STORE_FAILURE' });
      else await queued;
      resume.resolve();
      expect(await run.done).toMatchObject({ status: 'failed', error: { code: 'STORE_FAILURE' } });
      expect(provider.requests).toHaveLength(0);
      expect(store.eventsOfType('steering.queued')).toHaveLength(1);
      const messages = store.eventsOfType('message.user').filter(e => e.requestId === 'fix');
      if (mode === 'before' || mode === 'after') {
        expect(messages.map(e => e.message.content)).toEqual(['Only summarize']);
        expect(attempts).toBe(mode === 'before' ? 2 : 1);
        expect(store.getRun(run.runId)?.status).toBe('failed');
      } else {
        expect(messages).toHaveLength(mode === 'unknown' ? 1 : 0);
        expect(store.getRun(run.runId)?.status).toBe('running');
        await expect(runtime.submit({ sessionId: 's', requestId: 'next', text: 'again' }))
          .rejects.toMatchObject({ code: 'SESSION_BUSY' });
      }
    } finally { resume.resolve(); await runtime.close(); }
  });

it.each(['instructions', 'oversized instructions', 'automatic compaction'] as const)(
  'rebuilds the unsent final step after steering during %s', async during => {
    const store = new MemoryStore();
    const provider = new ScriptedProvider();
    const ready = deferred<void>();
    const resume = deferred<void>();
    const steps: (number | undefined)[] = [];
    const compact = during === 'automatic compaction';
    if (compact) store.seed('s', [
      { role: 'user', content: 'Long task. '.repeat(240) },
      { role: 'assistant', content: 'stored', reasoning: '', toolCalls: [], finishReason: 'stop' },
    ]);
    provider.onRequest = request => {
      provider.enqueueEvents(textEvents(request.instructions === 'summarize' ? 'short summary' : 'updated answer'));
    };
    const runtime = createRuntime({
      store, provider, tools: new ScriptedTools(),
      config: {
        systemPrompt: 'answer', maxSteps: 1,
        contextWindowTokens: 512, reservedOutputTokens: 64, contextSafetyMarginTokens: 16,
        compaction: { summaryInstructions: 'summarize', minPrefixTokens: 1, targetRecentTokens: 1, minRecentMessages: 1 },
      },
      instructions: { async load({ step }) {
        steps.push(step);
        if (steps.length > 1) return 'fresh rules';
        if (!compact) { ready.resolve(); await resume.promise; }
        return during === 'oversized instructions' ? 'outdated '.repeat(600) : 'old rules';
      } },
      hooks: { async afterCompact() { ready.resolve(); await resume.promise; } },
    });
    try {
      const run = await runtime.submit({ sessionId: 's', requestId: 'start', text: 'Draft a plan' });
      await ready.promise;
      await runtime.steer({ sessionId: 's', runId: run.runId, requestId: 'fix', text: 'Only summarize' });
      resume.resolve();
      expect(await run.done).toMatchObject({ status: 'completed' });
      expect(steps).toEqual([0, 0]);
      const answers = provider.requests.filter(r => r.instructions !== 'summarize');
      expect(answers).toHaveLength(1);
      expect(answers[0]?.instructions).toBe('answer\n\nfresh rules');
      expect(answers[0]?.messages.at(-1)).toEqual({ role: 'user', content: 'Only summarize' });
      expect(store.eventsOfType('message.assistant')).toHaveLength(1);
      expect(store.eventsOfType('compaction.completed')).toHaveLength(compact ? 1 : 0);
      if (compact) {
        expect(answers[0]?.messages[0]?.content).toContain('short summary');
        expect(JSON.stringify(answers)).not.toContain('Long task.');
      }
    } finally {
      resume.resolve();
      await runtime.close();
    }
  },
);

it('does not reload instructions if stopped while publishing the correction', async () => {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  const ready = deferred<void>();
  const resume = deferred<void>();
  let loads = 0;
  const runtime = createRuntime({
    store, provider, tools: new ScriptedTools(),
    instructions: { async load() { loads++; ready.resolve(); await resume.promise; return 'rules'; } },
  });
  runtime.subscribe(({ event }) => {
    if (event.type === 'message.user' && event.requestId === 'fix' && event.runId) void runtime.cancel(event.runId);
  });
  try {
    const run = await runtime.submit({ sessionId: 's', requestId: 'start', text: 'Draft' });
    await ready.promise;
    await runtime.steer({ sessionId: 's', runId: run.runId, requestId: 'fix', text: 'Reconsider' });
    resume.resolve();
    expect((await run.done).status).toBe('cancelled');
    expect(store.messagesOf('s').map(m => m.content)).toEqual(['Draft', 'Reconsider']);
    expect(loads).toBe(1);
    expect(provider.requests).toHaveLength(0);
  } finally { resume.resolve(); await runtime.close(); }
});

it('keeps a correction without exceeding the step cap if the last call was already sent', async () => {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  const resume = deferred<void>();
  provider.enqueue({ kind: 'gated-events', gate: resume.promise, events: textEvents('First answer') });
  const runtime = createRuntime({ store, provider, tools: new ScriptedTools(), config: { maxSteps: 1 } });
  try {
    const run = await runtime.submit({ sessionId: 's', requestId: 'start', text: 'Draft' });
    await waitFor(() => provider.requests.length === 1, 'last request');
    await runtime.steer({ sessionId: 's', runId: run.runId, requestId: 'fix', text: 'Reconsider' });
    resume.resolve();
    expect(await run.done).toMatchObject({ status: 'failed', error: { code: 'TOOL_LOOP_LIMIT' } });
    expect(provider.requests).toHaveLength(1);
    expect(store.messagesOf('s').map(m => m.content)).toEqual(['Draft', 'First answer', 'Reconsider']);
  } finally { resume.resolve(); await runtime.close(); }
});

it('applies a durable correction in the same run after closing old tools without executing them', async () => {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  const tools = new ScriptedTools();
  tools.add('write', { requiresApproval: true, run: () => ({ content: 'written', isError: false }) });
  const gate = deferred<void>();
  provider.enqueue({ kind: 'gated-events', gate: gate.promise, events: toolEvents([toolCall('old', 'write', {})]) });
  provider.enqueueEvents(textEvents('followed the correction'));
  const runtime = createRuntime({ store, provider, tools });
  try {
    const run = await runtime.submit({ sessionId: 's', requestId: 'start', text: 'write' });
    await waitFor(() => provider.requests.length === 1, 'provider');
    const input = { sessionId: 's', runId: run.runId, requestId: 'fix', text: 'Only explain; do not write.' };
    expect((await runtime.steer(input)).duplicate).toBe(false);
    expect((await runtime.steer(input)).duplicate).toBe(true);
    await expect(runtime.steer({ ...input, text: 'different' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    gate.resolve();
    expect((await run.done).status).toBe('completed');
    expect(tools.executions).toHaveLength(0);
    expect(provider.requests[1]?.messages.at(-1)).toMatchObject({ role: 'user', content: input.text });
    expect(store.messagesOf('s').map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
    expect(store.eventsOfType('steering.queued')).toHaveLength(1);
    await expect(runtime.steer({ ...input, requestId: 'late' })).rejects.toMatchObject({ code: 'RUN_ALREADY_FINISHED' });
  } finally { await runtime.close(); }
});

it('cancels an old pending approval and continues with the new instruction', async () => {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  const tools = new ScriptedTools();
  tools.add('write', { requiresApproval: true, run: () => ({ content: 'written', isError: false }) });
  provider.enqueueEvents(toolEvents([toolCall('old', 'write', {})]));
  provider.enqueueEvents(textEvents('no writes'));
  const runtime = createRuntime({ store, provider, tools });
  try {
    const run = await runtime.submit({ sessionId: 's', requestId: 'start', text: 'write' });
    await waitFor(() => store.eventsOfType('approval.requested').length === 1, 'approval');
    await expect(runtime.steer({ sessionId: 'other', runId: run.runId, requestId: 'cross', text: 'wrong' })).rejects.toMatchObject({ code: 'RUN_ALREADY_FINISHED' });
    await runtime.steer({ sessionId: 's', runId: run.runId, requestId: 'fix', text: 'Do not write' });
    expect((await run.done).status).toBe('completed');
    expect(tools.executions).toHaveLength(0);
    expect(store.eventsOfType('approval.resolved')[0]?.decision).toBe('cancelled');
  } finally { await runtime.close(); }
});

it.each(['write', 'run_code'])('skips stale approval when steering during prepare via %s', async (entry) => {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  const tools = new ScriptedTools();
  tools.add('write', { requiresApproval: true, run: () => ({ content: 'written', isError: false }) });
  tools.add('run_code', { run: (_, ctx) => ctx.invokeTool!('write', {}) });
  const gate = deferred<void>();
  const prepare = tools.prepare.bind(tools);
  tools.prepare = async (call, input) => {
    const prepared = await prepare(call, input);
    if (call.name === 'write') await gate.promise;
    return prepared;
  };
  provider.enqueueEvents(toolEvents([toolCall('old', entry, {})]));
  provider.enqueueEvents(textEvents('no writes'));
  const runtime = createRuntime({ store, provider, tools });
  try {
    const run = await runtime.submit({ sessionId: 's', requestId: 'start', text: 'write' });
    await waitFor(() => tools.trace.includes('prepare:write'), 'write preparation');
    await runtime.steer({ sessionId: 's', runId: run.runId, requestId: 'fix', text: 'Do not write' });
    gate.resolve();
    await waitFor(() => provider.requests.length > 1 || store.eventsOfType('approval.requested').length > 0, 'next step');
    expect(store.eventsOfType('approval.requested')).toHaveLength(0);
    expect((await run.done).status).toBe('completed');
    expect(tools.trace).not.toContain('execute:write');
    expect(provider.requests[1]?.messages.at(-1)).toMatchObject({ role: 'user', content: 'Do not write' });
  } finally {
    gate.resolve();
    await runtime.close();
  }
});

// A committed tool.started is the intent to execute, not the external effect.
// Stop or steering can arrive before the asynchronous journal call returns.
it.each([
  ['write', 'steer'], ['write', 'stop'], ['run_code', 'steer'], ['run_code', 'stop'], ['run_code', 'child-abort'],
] as const)('rechecks %s after persisting intent when interrupted by %s', async (entry, action) => {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  const tools = new ScriptedTools();
  const child = new AbortController();
  const persisted = deferred<void>();
  const resume = deferred<void>();
  const append = store.appendEvent.bind(store);
  store.appendEvent = async event => {
    const stored = await append(event);
    if ((event.type === 'tool.started' || event.type === 'tool.subcall.started') && event.toolName === 'write') {
      persisted.resolve();
      await resume.promise;
    }
    return stored;
  };
  tools.add('write', { requiresApproval: true, run: () => ({ content: 'written', isError: false }) });
  tools.add('run_code', { run: (_, ctx) => ctx.invokeTool!('write', {}, { signal: child.signal }) });
  provider.enqueueEvents(toolEvents([toolCall('old', entry, {})]));
  provider.enqueueEvents(textEvents('no writes'));
  const runtime = createRuntime({ store, provider, tools });
  runtime.subscribe(({ event }) => {
    if (event.type === 'approval.requested') void runtime.resolveApproval({ approvalId: event.approvalId, decision: 'approve' });
  });
  try {
    const run = await runtime.submit({ sessionId: 's', requestId: 'start', text: 'write' });
    await persisted.promise;
    if (action === 'stop') void runtime.cancel(run.runId);
    if (action === 'steer') await runtime.steer({ sessionId: 's', runId: run.runId, requestId: 'fix', text: 'Do not write' });
    if (action === 'child-abort') child.abort();
    resume.resolve();
    expect((await run.done).status).toBe(action === 'stop' ? 'cancelled' : 'completed');
    expect(store.eventsOfType('approval.resolved').map(e => e.decision)).toEqual(['approved']);
    expect(tools.trace).not.toContain('execute:write');
    const receipts = entry === 'write' ? store.eventsOfType('tool.finished') : store.eventsOfType('tool.subcall.finished');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.message).toMatchObject({ isError: true, content: expect.stringMatching(/before (start|execution)/) });
    if (action === 'steer') {
      expect(provider.requests[1]?.messages.at(-1)).toMatchObject({ role: 'user', content: 'Do not write' });
    }
  } finally {
    resume.resolve();
    await runtime.close();
  }
});
