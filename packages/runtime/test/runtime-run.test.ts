import { afterEach, describe, expect, it } from 'vitest';
import { ProviderError } from '../src/domain/errors.js';
import type { RuntimeEvent } from '../src/domain/events.js';
import type { AssistantMessage } from '../src/domain/messages.js';
import type { ProviderEvent } from '../src/ports/provider.js';
import { createRuntime, type RuntimeConfigOverrides, type RunHandle } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';
import { deferred, waitFor } from './support/deferred.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function setup(config: RuntimeConfigOverrides = {}) {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  const tools = new ScriptedTools();
  const runtime = createRuntime({
    store,
    provider,
    tools,
    config: { model: 'fixture-model', cancelTimeoutMs: 200, ...config },
  });
  cleanups.push(async () => {
    await runtime.close();
  });
  return { store, provider, tools, runtime };
}

async function start(
  runtime: ReturnType<typeof setup>['runtime'],
  sessionId: string,
  requestId: string,
  text = 'hello',
): Promise<RunHandle> {
  return runtime.submit({ sessionId, requestId, text });
}

function publishedInto(store: MemoryStore, runtime: ReturnType<typeof setup>['runtime']) {
  return runtime.subscribe((stored) => {
    store.trace.push(`publish:${stored.event.type}`);
  });
}

function eventsOfType<T extends RuntimeEvent['type']>(
  store: MemoryStore,
  type: T,
): Array<Extract<RuntimeEvent, { type: T }>> {
  return store.eventsOfType(type);
}

describe('runtime agent loop', () => {
  it('persists a full assistant turn before publishing it and completes the run', async () => {
    const { store, provider, runtime } = setup();
    publishedInto(store, runtime);
    provider.enqueueEvents(textEvents('hello there', { reasoning: 'a private thought' }));

    const handle = await start(runtime, 's1', 'r1');
    const outcome = await handle.done;

    expect(outcome).toMatchObject({ status: 'completed', finishReason: 'stop' });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]!.messages).toEqual([{ role: 'user', content: 'hello' }]);

    const messages = store.messagesOf('s1');
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'hello there',
      reasoning: 'a private thought',
      finishReason: 'stop',
    });

    const userEvent = eventsOfType(store, 'message.user')[0];
    expect(userEvent?.requestId).toBe('r1');

    const assistantEvent = eventsOfType(store, 'message.assistant')[0];
    expect(assistantEvent).toBeDefined();
    expect(assistantEvent!.runId).toBe(handle.runId);
    expect(assistantEvent!.model).toBe('fixture-model');
    expect(assistantEvent!.providerId).toBe('scripted');
    expect(store.trace.indexOf('persist:message.assistant')).toBeGreaterThanOrEqual(0);
    expect(store.trace.indexOf('persist:message.assistant')).toBeLessThan(
      store.trace.indexOf('publish:message.assistant'),
    );
    expect(eventsOfType(store, 'run.status').at(-1)).toMatchObject({
      status: 'completed',
      reason: 'completed',
    });
    expect(runtime.getRun(handle.runId)?.status).toBe('completed');
  });

  it.each([
    { finishReason: 'length', content: '' },
    { finishReason: 'length', content: 'unfinished' },
    { finishReason: 'content_filter', content: 'partial' },
    { finishReason: 'unknown', content: '' },
  ] as const)('retains an incomplete $finishReason response without declaring success or retrying ($content)', async ({ finishReason, content }) => {
    const { store, provider, runtime } = setup({ maxProviderRetries: 2 });
    provider.enqueueEvents(textEvents(content, { finishReason, reasoning: 'fixture' }));
    provider.enqueueEvents(textEvents('recovered'));
    const first = await start(runtime, 'limited', 'first');
    const expected = {
      status: 'failed', finishReason,
      error: { code: 'INCOMPLETE_RESPONSE', details: { finishReason, outputEmpty: !content } },
    };
    expect(await first.done).toMatchObject(expected);
    expect(runtime.getRun(first.runId)).toMatchObject(expected);
    expect(eventsOfType(store, 'run.status').at(-1)).toMatchObject(expected);
    expect(store.messagesOf('limited').at(-1)).toMatchObject({ role: 'assistant', content, finishReason });
    expect(eventsOfType(store, 'provider.retrying')).toHaveLength(0);
    expect(provider.requests).toHaveLength(1);
    const reopened = createRuntime({ store, provider, tools: new ScriptedTools(), config: { model: 'fixture-model' } });
    cleanups.push(() => reopened.close());
    const replay = await start(reopened, 'limited', 'first');
    expect(replay.duplicate).toBe(true);
    expect(await replay.done).toMatchObject(expected);
    expect(provider.requests).toHaveLength(1);
    const next = await start(runtime, 'limited', 'next', 'continue');
    expect(await next.done).toMatchObject({ status: 'completed', finishReason: 'stop' });
    expect(provider.requests).toHaveLength(2);
  });

  it('deduplicates a requestId and allows only one active run per session', async () => {
    const { store, provider, runtime } = setup();
    provider.enqueueEvents(textEvents('once'));

    const input = { sessionId: 's1', requestId: 'same', text: 'hello' };
    const [first, second] = await Promise.all([runtime.submit(input), runtime.submit(input)]);
    expect(first.runId).toBe(second.runId);
    expect([first.duplicate, second.duplicate]).toContain(true);
    await Promise.all([first.done, second.done]);
    expect(provider.requests).toHaveLength(1);

    provider.enqueue({ kind: 'wait-for-abort' });
    const active = await start(runtime, 's2', 'long');
    await waitFor(() => provider.requests.length === 2, 'the long provider call');
    await expect(start(runtime, 's2', 'other')).rejects.toMatchObject({ code: 'SESSION_BUSY' });

    const cancelled = await runtime.cancel(active.runId);
    expect(cancelled.status).toBe('cancelled');
    expect(store.typesForRun(active.runId)).toContain('run.status');
  });

  it('validates schema, JSON, names and ids before execution, then closes the tool group', async () => {
    const { store, provider, tools, runtime } = setup();
    tools.add('write_file', {
      requiresApproval: true,
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
      run: () => ({ content: 'wrote', isError: false }),
    });

    provider.enqueueEvents(
      toolEvents([
        { id: 'bad-json', name: 'write_file', argumentsJson: '{"path":' },
        { id: 'unknown', name: 'not_a_tool', argumentsJson: '{}' },
        { id: 'schema', name: 'write_file', argumentsJson: '{"count":1}' },
        toolCall('dup', 'write_file', { path: 'a' }),
        toolCall('dup', 'write_file', { path: 'b' }),
      ]),
    );
    provider.enqueueEvents(textEvents('recovered'));

    const handle = await start(runtime, 's1', 'r1');
    const outcome = await handle.done;
    expect(outcome.status).toBe('completed');
    expect(tools.executions).toHaveLength(0);
    expect(eventsOfType(store, 'approval.requested')).toHaveLength(0);

    const finished = eventsOfType(store, 'tool.finished');
    expect(finished).toHaveLength(5);
    expect(finished.every((event) => event.message.isError)).toBe(true);
    expect(finished.map((event) => event.message.toolCallId).sort()).toEqual([
      'bad-json',
      'dup',
      'dup',
      'schema',
      'unknown',
    ]);
    expect(finished.some((event) => event.message.content.includes('complete JSON'))).toBe(true);
    expect(finished.some((event) => event.message.content.includes('unknown tool'))).toBe(true);
    expect(finished.some((event) => event.message.content.includes('do not match the schema'))).toBe(
      true,
    );

    const secondRequest = provider.requests[1]!;
    const toolMessages = secondRequest.messages.filter((message) => message.role === 'tool');
    expect(toolMessages).toHaveLength(5);
    expect(toolMessages.every((message) => message.role === 'tool' && message.isError)).toBe(true);
  });

  it('executes an approved tool only after the started event is durable', async () => {
    const { store, provider, tools, runtime } = setup();
    const sideEffects: string[] = [];
    let traceAtExecute: string[] = [];
    tools.add('write_file', {
      requiresApproval: true,
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      run: () => {
        traceAtExecute = [...store.trace];
        sideEffects.push('write');
        return { content: 'wrote a.txt', isError: false };
      },
    });
    provider.enqueueEvents(toolEvents([toolCall('call_1', 'write_file', { path: 'a.txt' })]));
    provider.enqueueEvents(textEvents('all done'));

    const handle = await start(runtime, 's1', 'r1');
    await waitFor(
      () => eventsOfType(store, 'approval.requested').length === 1,
      'approval request',
    );
    expect(runtime.getRun(handle.runId)?.status).toBe('awaiting_approval');
    expect(sideEffects).toHaveLength(0);

    const approval = eventsOfType(store, 'approval.requested')[0]!;
    await runtime.resolveApproval({ approvalId: approval.approvalId, decision: 'approve' });
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(sideEffects).toEqual(['write']);
    expect(traceAtExecute).toContain('persist:approval.requested');
    expect(traceAtExecute).toContain('persist:tool.started');
    expect(traceAtExecute).not.toContain('persist:tool.finished');
    expect(eventsOfType(store, 'approval.resolved')[0]).toMatchObject({ decision: 'approved' });
    expect(store.messagesOf('s1').map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ]);
  });

  it('turns a denied approval into an explicit tool result and continues the run', async () => {
    const { store, provider, tools, runtime } = setup();
    const sideEffects: string[] = [];
    tools.add('run_shell', {
      requiresApproval: true,
      run: () => {
        sideEffects.push('shell');
        return { content: 'ran', isError: false };
      },
    });
    provider.enqueueEvents(toolEvents([toolCall('call_1', 'run_shell', { command: 'rm -rf x' })]));
    provider.enqueueEvents(textEvents('I will not run that.'));

    const handle = await start(runtime, 's1', 'r1');
    await waitFor(() => eventsOfType(store, 'approval.requested').length === 1, 'approval');
    const approval = eventsOfType(store, 'approval.requested')[0]!;
    await runtime.resolveApproval({
      approvalId: approval.approvalId,
      decision: 'deny',
      reason: 'too destructive',
    });

    const outcome = await handle.done;
    expect(outcome.status).toBe('completed');
    expect(sideEffects).toHaveLength(0);
    const result = eventsOfType(store, 'tool.finished')[0]!;
    expect(result.message.isError).toBe(true);
    expect(result.message.content).toContain('denied by the user');
    expect(result.message.content).toContain('too destructive');

    const secondRequest = provider.requests[1]!;
    const toolMessage = secondRequest.messages.find((message) => message.role === 'tool');
    expect(toolMessage).toMatchObject({ role: 'tool', isError: true });
  });

  it('cancels an in-flight provider call and ignores a late turn', async () => {
    const { store, provider, runtime } = setup({ cancelTimeoutMs: 50 });
    const gate = deferred<void>();
    provider.enqueue({
      kind: 'gated-events',
      gate: gate.promise,
      events: textEvents('late answer'),
    });

    const handle = await start(runtime, 's1', 'r1');
    await waitFor(() => provider.requests.length === 1, 'provider start');
    const outcome = await runtime.cancel(handle.runId);
    expect(outcome.status).toBe('cancelled');

    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runtime.getRun(handle.runId)?.status).toBe('cancelled');
    expect(eventsOfType(store, 'message.assistant')).toHaveLength(0);
    expect(store.messagesOf('s1')).toHaveLength(1);
    expect(eventsOfType(store, 'run.status').at(-1)).toMatchObject({
      status: 'cancelled',
      reason: 'cancelled_after_timeout',
    });
  });

  it('passes cancellation to a running tool and records a cancelled result', async () => {
    const { store, provider, tools, runtime } = setup();
    tools.add('slow_tool', {
      run: async (_input, context) => {
        await new Promise<never>((_, reject) => {
          if (context.signal.aborted) {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            return;
          }
          context.signal.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
        return { content: 'unreachable', isError: false };
      },
    });
    provider.enqueueEvents(toolEvents([toolCall('call_1', 'slow_tool', {})]));

    const handle = await start(runtime, 's1', 'r1');
    await waitFor(() => tools.executions.length === 1, 'tool start');
    const outcome = await runtime.cancel(handle.runId);
    expect(outcome.status).toBe('cancelled');

    const toolResults = eventsOfType(store, 'tool.finished');
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]!.message.content).toContain('cancelled');
    expect(toolResults[0]!.message.isError).toBe(true);
    const assistant = eventsOfType(store, 'message.assistant')[0]!;
    expect(assistant.message.toolCalls).toHaveLength(1);
    expect(assistant.message.content).toBe('');
    expect(eventsOfType(store, 'run.status').at(-1)?.status).toBe('cancelled');
  });

  it('fails the run when the provider fails, and continues after a tool crash', async () => {
    const { store, provider, tools, runtime } = setup();
    provider.enqueue({ kind: 'error', error: new ProviderError('provider_quota', 'no quota') });
    const failed = await start(runtime, 's1', 'r1');
    const failedOutcome = await failed.done;
    expect(failedOutcome.status).toBe('failed');
    expect(failedOutcome.error?.code).toBe('provider_quota');
    expect(store.getRun(failed.runId)?.status).toBe('failed');
    expect(eventsOfType(store, 'message.assistant')).toHaveLength(0);

    tools.add('crash', {
      run: () => {
        throw new Error('boom');
      },
    });
    provider.enqueueEvents(toolEvents([toolCall('call_1', 'crash', {})]));
    provider.enqueueEvents(textEvents('recovered after crash'));
    const recovered = await start(runtime, 's2', 'r2');
    const recoveredOutcome = await recovered.done;
    expect(recoveredOutcome.status).toBe('completed');
    const result = eventsOfType(store, 'tool.finished').at(-1)!;
    expect(result.message.isError).toBe(true);
    expect(result.message.content).toContain('boom');
  });

  it('releases in-memory ownership when the first persistence fails', async () => {
    const { store, provider, runtime } = setup();
    store.failAppendOnce((event) => event.type === 'message.user');
    provider.enqueueEvents(textEvents('should never be used'));

    const first = await start(runtime, 's1', 'r1');
    const outcome = await first.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('STORE_FAILURE');
    expect(provider.requests).toHaveLength(0);
    expect(store.getRun(first.runId)?.status).toBe('failed');

    provider.enqueueEvents(textEvents('second attempt works'));
    const second = await start(runtime, 's1', 'r2', 'retry');
    expect((await second.done).status).toBe('completed');
    expect(provider.requests).toHaveLength(1);
  });

  it('does not execute a tool when the started event cannot be persisted', async () => {
    const { store, provider, tools, runtime } = setup();
    tools.add('write_file', { run: () => ({ content: 'wrote', isError: false }) });
    provider.enqueueEvents(toolEvents([toolCall('call_1', 'write_file', { path: 'a' })]));
    store.failAppendOnce((event) => event.type === 'tool.started');

    const handle = await start(runtime, 's1', 'r1');
    const outcome = await handle.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('STORE_FAILURE');
    expect(tools.executions).toHaveLength(0);
    const finished = eventsOfType(store, 'tool.finished');
    expect(finished.length).toBeGreaterThanOrEqual(1);
    expect(finished[0]!.message.isError).toBe(true);
  });

  it('isolates listener exceptions from the run loop', async () => {
    const { provider, runtime } = setup();
    runtime.subscribe(() => {
      throw new Error('listener exploded');
    });
    provider.enqueueEvents(textEvents('still fine'));
    const handle = await start(runtime, 's1', 'r1');
    expect((await handle.done).status).toBe('completed');
  });

  it('rejects a provider turn whose tool calls contradict its finish reason', async () => {
    const { store, provider, tools, runtime } = setup();
    tools.add('read_file', { run: () => ({ content: 'body', isError: false }) });
    const message: AssistantMessage = {
      role: 'assistant',
      content: '',
      reasoning: '',
      toolCalls: [toolCall('call_1', 'read_file', {})],
      finishReason: 'stop',
    };
    const turn: ProviderEvent = { type: 'turn', message, usage: null };
    provider.enqueueEvents([turn]);

    const handle = await start(runtime, 's1', 'r1');
    const outcome = await handle.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('provider_protocol');
    expect(tools.executions).toHaveLength(0);
    expect(eventsOfType(store, 'message.assistant')).toHaveLength(0);
  });

  it('treats an active run reported by the store as foreign ownership', async () => {
    const { store, provider, runtime } = setup();
    store.seedActiveRun({
      runId: 'foreign-run',
      sessionId: 's1',
      requestId: 'foreign-request',
      status: 'running',
      createdAt: 1,
      updatedAt: 1,
      error: null,
    });

    const duplicate = await runtime.submit({
      sessionId: 's1',
      requestId: 'foreign-request',
      text: 'retry',
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.owned).toBe(false);
    expect(duplicate.runId).toBe('foreign-run');
    expect((await duplicate.done).status).toBe('running');

    await expect(
      runtime.submit({ sessionId: 's1', requestId: 'other', text: 'x' }),
    ).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    await expect(
      runtime.compact({ sessionId: 's1', requestId: 'compact' }),
    ).rejects.toMatchObject({ code: 'COMPACTION_BUSY' });
    expect(provider.requests).toHaveLength(0);
  });

  it('reports STORE_FAILURE and leaves the store run recoverable when the terminal event fails', async () => {
    const { store, provider, runtime } = setup();
    provider.enqueueEvents(textEvents('successful model output'));
    store.failAppendOnce(
      (event) => event.type === 'run.status' && event.status === 'completed',
    );

    const handle = await start(runtime, 's1', 'r1');
    const outcome = await handle.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('STORE_FAILURE');
    expect(outcome.error?.details).toMatchObject({ intendedStatus: 'completed' });
    expect(runtime.getRun(handle.runId)?.status).toBe('failed');
    expect(store.getRun(handle.runId)?.status).toBe('running');
    expect(
      store.eventsOfType('run.status').some((event) => event.status === 'completed'),
    ).toBe(false);

    const snapshot = await store.loadSession('s1');
    expect(snapshot.activeRun?.runId).toBe(handle.runId);
    await expect(
      runtime.submit({ sessionId: 's1', requestId: 'retry', text: 'retry' }),
    ).rejects.toMatchObject({ code: 'SESSION_BUSY' });
  });

  it('rejects empty submit input without reserving a run', async () => {
    const { runtime } = setup();
    await expect(runtime.submit({ sessionId: 's1', requestId: 'r1', text: '   ' })).rejects.toMatchObject(
      { code: 'INVALID_INPUT' },
    );
  });
});
