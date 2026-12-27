import { expect, it } from 'vitest';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolEvents, toolCall } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';
import { deferred, waitFor } from './support/deferred.js';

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
