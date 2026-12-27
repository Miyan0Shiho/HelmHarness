import { describe, expect, it } from 'vitest';
import { createRuntime } from '../src/runtime.js';
import { deferred } from './support/deferred.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';

function fixture(entry: 'write' | 'run_code') {
  const provider = new ScriptedProvider();
  const store = new MemoryStore();
  const tools = new ScriptedTools();
  const child = new AbortController();
  const policy = { denied: false };
  const order: string[] = [];
  tools.add('write', {
    requiresApproval: true,
    run() { order.push('executed'); return { content: 'ok', isError: false }; },
  });
  tools.add('run_code', { run: (_, ctx) => ctx.invokeTool!('write', {}, { signal: child.signal }) });
  provider.enqueueEvents(toolEvents([toolCall('c', entry, {})]));
  provider.enqueueEvents(textEvents('acknowledged'));
  const runtime = createRuntime({
    provider, store, tools,
    permissions: {
      evaluate: ({ toolName }) => ({ kind: toolName === 'write' ? 'ask' : 'allow' }),
      recheck: ({ toolName }) => toolName === 'write' && policy.denied
        ? { kind: 'deny', reason: 'changed policy' } : { kind: 'allow' },
    },
  });
  const start = () => runtime.submit({ sessionId: 's', requestId: 'req', text: 'write' });
  const requested = deferred<string>();
  runtime.subscribe(({ event }) => {
    if (event.type === 'approval.requested') requested.resolve(event.approvalId);
    if (event.type === 'approval.resolved') order.push('receipt');
  });
  const approve = (approvalId: string, onAccepted = () => { order.push('grant'); }) =>
    runtime.resolveApproval({ approvalId, decision: 'approve' }, onAccepted);
  return { runtime, store, order, start, child, policy, approve, requested: requested.promise };
}

describe.each(['write', 'run_code'] as const)('durable approval via %s', entry => {
  it('lets an immediate subscriber grant once after journaling and before execution', async () => {
    const { runtime, order, start, approve } = fixture(entry);
    let submitted: Promise<void> | undefined;
    runtime.subscribe(({ event }) => {
      if (event.type === 'approval.requested') submitted = approve(event.approvalId);
    });
    try {
      expect((await (await start()).done).status).toBe('completed');
      await expect(submitted).resolves.toBeUndefined();
      expect(order).toEqual(['receipt', 'grant', 'executed']);
    } finally { await runtime.close(); }
  });

  it('does not grant when a concurrent denial wins', async () => {
    const { runtime, order, start, requested, approve } = fixture(entry);
    try {
      const run = await start();
      const approvalId = await requested;
      const results = await Promise.allSettled([
        runtime.resolveApproval({ approvalId, decision: 'deny' }), approve(approvalId),
      ]);
      expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
      expect((await run.done).status).toBe('completed');
      expect(order).toEqual(['receipt']);
    } finally { await runtime.close(); }
  });

  it('rejects the caller and prevents dispatch on a receipt persistence error', async () => {
    const { runtime, order, store, start, requested, approve } = fixture(entry);
    store.failAppendOnce(event => event.type === 'approval.resolved');
    try {
      const run = await start();
      await expect(approve(await requested)).rejects.toMatchObject({ code: 'STORE_FAILURE' });
      expect(await run.done).toMatchObject({ status: 'failed', error: { code: 'STORE_FAILURE' } });
      expect(order).toEqual([]);
    } finally { await runtime.close(); }
  });

  it('propagates a synchronous grant failure without executing the approved tool', async () => {
    const { runtime, order, store, start, requested, approve } = fixture(entry);
    try {
      const run = await start();
      const failure = new Error('rule store read only');
      await expect(approve(await requested, () => {
        order.push('grant');
        throw failure;
      })).rejects.toBe(failure);
      await run.done;
      expect(order).toEqual(['receipt', 'grant']);
      expect(store.eventsOfType('approval.resolved')).toHaveLength(1);
      const receipt = entry === 'write' ? store.eventsOfType('tool.finished') : store.eventsOfType('tool.subcall.finished');
      expect(receipt).toHaveLength(1);
      expect(receipt[0]?.message.isError).toBe(true);
    } finally { await runtime.close(); }
  });

  it.each(['stop', 'steer', 'deny'] as const)('does not grant after a %s during receipt persistence', async action => {
    const { runtime, order, start, requested, store, approve, policy } = fixture(entry);
    const resume = deferred<void>();
    const persisting = deferred<void>();
    const append = store.appendEvent.bind(store);
    store.appendEvent = async event => {
      if (event.type === 'approval.resolved') { persisting.resolve(); await resume.promise; }
      return append(event);
    };
    try {
      const run = await start();
      const vote = Promise.allSettled([approve(await requested)]);
      await persisting.promise;
      if (action === 'stop') void runtime.cancel(run.runId);
      if (action === 'steer') await runtime.steer({ sessionId: 's', runId: run.runId, requestId: 'fix', text: 'only read' });
      if (action === 'deny') policy.denied = true;
      resume.resolve();
      expect((await vote)[0]?.status).toBe('rejected');
      expect((await run.done).status).toBe(action === 'stop' ? 'cancelled' : 'completed');
      expect(order).toEqual(['receipt']);
    } finally { resume.resolve(); await runtime.close(); }
  });

  it('rechecks a new denial before accepting a pending grant', async () => {
    const { runtime, order, start, requested, approve, policy, store } = fixture(entry);
    try {
      const run = await start();
      const approvalId = await requested;
      policy.denied = true;
      await expect(approve(approvalId)).rejects.toThrow();
      expect((await run.done).status).toBe('completed');
      expect(store.eventsOfType('approval.resolved')[0]?.decision).toBe('cancelled');
      expect(order).toEqual(['receipt']);
    } finally { await runtime.close(); }
  });
});

it.each(['ask', 'deny', 'unavailable'] as const)('rechecks an unprompted dispatch if the gate changes to %s', async mode => {
  const provider = new ScriptedProvider();
  const store = new MemoryStore();
  const tools = new ScriptedTools();
  let changed = false;
  tools.add('write', { requiresApproval: true, run: () => ({ content: 'written', isError: false }) });
  provider.enqueueEvents(toolEvents([toolCall('c', 'write', {})]));
  provider.enqueueEvents(textEvents('acknowledged'));
  const runtime = createRuntime({
    store, provider, tools,
    permissions: {
      evaluate: () => ({ kind: 'allow' }),
      recheck() {
        if (!changed) return { kind: 'allow' };
        if (mode === 'unavailable') throw new Error('policy store down');
        return mode === 'ask' ? { kind: 'ask' } : { kind: 'deny', reason: 'new denial' };
      },
    },
  });
  runtime.subscribe(({ event }) => {
    if (event.type === 'tool.started') changed = true;
  });
  try {
    const run = await runtime.submit({ sessionId: 's', requestId: 'q', text: 'write' });
    expect((await run.done).status).toBe('completed');
    expect(changed).toBe(true);
    expect(tools.executions).toEqual([]);
    expect(store.eventsOfType('tool.finished')[0]?.message.isError).toBe(true);
  } finally { await runtime.close(); }
});

it('honors a fresh user-only policy at dispatch even after a hook allowed preparation', async () => {
  const provider = new ScriptedProvider();
  const store = new MemoryStore();
  const tools = new ScriptedTools();
  tools.add('propose', { run: () => ({ content: 'started', isError: false }) });
  provider.enqueueEvents(toolEvents([toolCall('p', 'propose', {})]));
  provider.enqueueEvents(textEvents('ok'));
  const runtime = createRuntime({
    provider, store, tools,
    hooks: { async beforeToolUse() { return { decision: 'allow', permissionDecision: 'allow' }; } },
    permissions: {
      evaluate: () => ({ kind: 'allow' }),
      recheck: () => ({ kind: 'ask', userOnly: true }),
    },
  });
  try {
    const run = await runtime.submit({ sessionId: 's', requestId: 'q', text: 'one turn' });
    expect((await run.done).status).toBe('completed');
    expect(tools.executions).toEqual([]);
    expect(store.eventsOfType('tool.finished')[0]?.message.isError).toBe(true);
  } finally { await runtime.close(); }
});

it('a trusted hook cannot substitute for a required user decision', async () => {
  const provider = new ScriptedProvider();
  const store = new MemoryStore();
  const tools = new ScriptedTools();
  tools.add('propose', { run: () => ({ content: 'started', isError: false }) });
  provider.enqueueEvents(toolEvents([toolCall('p', 'propose', {})]));
  provider.enqueueEvents(textEvents('ok'));
  const runtime = createRuntime({
    provider, store, tools,
    hooks: { async beforeToolUse() { return { decision: 'allow', permissionDecision: 'allow' }; } },
    permissions: { evaluate: () => ({ kind: 'ask', userOnly: true }) },
  });
  const prompt = deferred<string>();
  runtime.subscribe(({ event }) => {
    if (event.type === 'approval.requested') prompt.resolve(event.approvalId);
  });
  try {
    const run = await runtime.submit({ sessionId: 's', requestId: 'q', text: 'one turn' });
    const approvalId = await Promise.race([prompt.promise, run.done.then(() => '')]);
    expect(approvalId).not.toBe('');
    await runtime.resolveApproval({ approvalId, decision: 'deny' });
    expect((await run.done).status).toBe('completed');
    expect(tools.executions).toEqual([]);
  } finally { await runtime.close(); }
});

it('does not grant after a child expires during approval publication', async () => {
  const { runtime, child, order, start, requested, approve } = fixture('run_code');
  runtime.subscribe(({ event }) => {
    if (event.type === 'approval.resolved') child.abort();
  });
  try {
    const run = await start();
    await expect(approve(await requested)).rejects.toThrow();
    expect((await run.done).status).toBe('completed');
    expect(order).toEqual(['receipt']);
  } finally { await runtime.close(); }
});
