import { afterEach, describe, expect, it } from 'vitest';
import { closingReminder } from '../src/context/active-request.js';
import { ProviderError, RuntimeError } from '../src/domain/errors.js';
import type { HistoryMessage } from '../src/domain/messages.js';
import { DEFAULT_RUNTIME_CONFIG, createRuntime, type RuntimeConfigOverrides } from '../src/runtime.js';
import {
  BoundedProvider,
  assistantText,
  assistantToolCall,
  type BoundedProviderOptions,
} from './support/bounded-provider.js';
import { MemoryStore } from './support/memory-store.js';
import { waitForAbort } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';
import { waitFor } from './support/deferred.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

interface ProviderBehavior {
  readonly summary?: BoundedProviderOptions['summary'];
  readonly main?: BoundedProviderOptions['main'];
}

const BASE_COMPACTION = {
  minPrefixTokens: 1,
  targetRecentTokens: 1,
  minRecentMessages: 2,
  maxToolResultChars: 2_000,
};

function setup(config: RuntimeConfigOverrides = {}, behavior: ProviderBehavior = {}) {
  const store = new MemoryStore();
  const tools = new ScriptedTools();
  const resolved: RuntimeConfigOverrides = {
    model: 'fixture-model',
    systemPrompt: 'System.',
    contextWindowTokens: 260,
    reservedOutputTokens: 30,
    contextSafetyMarginTokens: 10,
    ...config,
    compaction: { ...BASE_COMPACTION, ...config.compaction },
  };
  const availableTokens =
    (resolved.contextWindowTokens ?? 260)
    - (resolved.reservedOutputTokens ?? 30)
    - (resolved.contextSafetyMarginTokens ?? 10);
  const provider = new BoundedProvider({
    availableTokens,
    summary: behavior.summary ?? (() => 'Summary.'),
    main: behavior.main ?? (() => assistantText('Continued.')),
  });
  const runtime = createRuntime({ store, provider, tools, config: resolved });
  cleanups.push(async () => {
    await runtime.close();
  });
  return { store, provider, tools, runtime };
}

const OLD_FACT = 'old fact BLUE-WHALE. '.repeat(30);

function longConversation(): HistoryMessage[] {
  return [
    { role: 'user', content: OLD_FACT },
    {
      role: 'assistant',
      content: `Acknowledged. ${OLD_FACT}`,
      reasoning: '',
      toolCalls: [],
      finishReason: 'stop',
    },
    { role: 'user', content: 'recent question about deploy' },
    {
      role: 'assistant',
      content: 'recent answer: deploy at noon',
      reasoning: '',
      toolCalls: [],
      finishReason: 'stop',
    },
  ];
}

describe('optional last-step handoff', () => {
  const submit = { sessionId: 's1', requestId: 'r1', text: 'Review the log.' };
  const read = () => assistantToolCall('read-1', 'read_file', { path: 'log' });
  const config = { contextWindowTokens: 800, maxSteps: 2, reserveFinalReport: true };

  it.each([false, true])('exposes one measured guide without a false success (compressed=%s)', async (large) => {
    const { runtime, tools, store, provider } = setup(config, {
      main: i => !i ? read() : assistantText('Read one file. The rest is unverified.'),
    });
    tools.add('read_file', { run: () => ({ content: 'x'.repeat(large ? 5000 : 20), isError: false }) });
    const result = await (await runtime.submit(submit)).done;
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('TOOL_LOOP_LIMIT');
    expect(result.finishReason).toBe('stop');
    expect(provider.mainCalls).toBe(2);
    expect(provider.summaryCalls > 0).toBe(large);
    const request = provider.requests.at(-1)!;
    expect(request.tools).toEqual([]);
    expect(request.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual([submit.text]);
    const guide = request.messages.filter(m => m.role === 'system' && m.content.includes('last available response'));
    expect(guide).toHaveLength(1);
    expect(guide[0]?.content.includes('Do not repeat')).toBe(large);
    expect(request.messages.at(-1)?.content.includes('Tools are closed')).toBe(!large);
    expect(JSON.stringify(store.messagesOf('s1'))).not.toContain('End of recorded actions');
    expect(store.messagesOf('s1')).toHaveLength(4);
    expect(store.messagesOf('s1').at(-1)?.content).toContain('unverified');
    expect(store.eventsOfType('message.assistant').at(-1)?.budget?.toolTokens).toBe(0);
    const next = await runtime.submit({ ...submit, requestId: 'r2', text: 'Another task.' });
    expect((await next.done).status).toBe('completed');
    expect(provider.requests.at(-1)?.tools).toHaveLength(1);
    expect(JSON.stringify(provider.requests.at(-1))).not.toContain('last available response');
  });

  it('keeps the original projection without the optional closing reminder on replay or with no room', async () => {
    const reminder = closingReminder(10_000);
    expect(reminder.state).toBe('included');
    expect(closingReminder(reminder.tokens + 31)).toEqual({ state:'no_room', tokens:0 });
    expect(closingReminder(reminder.tokens + 32)).toEqual(reminder);
    const { runtime, tools, provider } = setup({ ...config, remindAfterTools:false }, {
      main:i => !i ? read() : assistantText('Only the log was inspected.'),
    });
    tools.add('read_file', { run:() => ({ content:'receipt', isError:false }) });
    expect((await (await runtime.submit(submit)).done).error?.code).toBe('TOOL_LOOP_LIMIT');
    const req = provider.requests.at(-1)!;
    expect(req.messages.at(-1)?.role).toBe('tool');
    expect(req.messages[0]?.content).toContain('last available response');
    expect(req.tools).toEqual([]);
  });

  it('closes unsolicited proposals with error receipts and never prepares a second operation', async () => {
    let runs = 0;
    const { runtime, tools, store, provider } = setup(config, {
      main: i => !i ? read() : assistantToolCall('write-2', 'write_file', { path: 'out' }),
    });
    for (const name of ['read_file', 'write_file']) tools.add(name, {
      run: () => { runs++; return { content: 'done', isError: false }; },
    });
    expect((await (await runtime.submit(submit)).done).error?.code).toBe('TOOL_LOOP_LIMIT');
    expect(runs).toBe(1);
    expect(tools.prepares).toHaveLength(1);
    expect(provider.mainCalls).toBe(2);
    expect(store.eventsOfType('tool.started')).toHaveLength(1);
    expect(store.messagesOf('s1').at(-1)).toMatchObject({ role: 'tool', toolCallId: 'write-2', isError: true });
  });

  it('fails locally instead of commissioning a summary just for the guide', async () => {
    const { runtime, tools, provider } = setup({ ...config, contextWindowTokens: 137 }, {
      main: () => read(),
    });
    tools.add('read_file', { run: () => ({ content: 'ok', isError: false }) });
    const result = await (await runtime.submit(submit)).done;
    expect(result.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(provider.requests).toHaveLength(1);
    expect(provider.summaryCalls).toBe(0);
  });

  it('can cancel the reserved request without reporting a limit or retrying', async () => {
    const { runtime, tools, provider, store } = setup(config, { main: () => read() });
    tools.add('read_file', { run: () => ({ content: 'ok', isError: false }) });
    const initial = provider.stream.bind(provider);
    let inReport = false;
    provider.stream = async function* (request, options) {
      if (request.tools.length) yield* initial(request, options);
      else {
        inReport = true;
        await waitForAbort(options.signal);
      }
    };
    const handle = await runtime.submit(submit);
    await waitFor(() => inReport, 'waiting for the handoff');
    expect((await runtime.cancel(handle.runId)).status).toBe('cancelled');
    expect(store.eventsOfType('message.assistant')).toHaveLength(1);
    expect(store.eventsOfType('run.status').at(-1)?.status).toBe('cancelled');
  });

  it('never retries the reserved answer on a transient failure', async () => {
    const { runtime, tools, provider } = setup({ ...config, maxProviderRetries: 2 }, {
      main: i => {
        if (!i) return read();
        throw new ProviderError('provider_network', 'lost', { retriable: true });
      },
    });
    tools.add('read_file', { run: () => ({ content: 'ok', isError: false }) });
    expect((await (await runtime.submit(submit)).done).status).toBe('failed');
    expect(provider.mainCalls).toBe(2);
  });

  it('retains the actual truncation reason on the last response', async () => {
    const { runtime, tools } = setup(config, { main: i => !i ? read() : assistantText('unfinished', 'length') });
    tools.add('read_file', { run: () => ({ content: 'ok', isError: false }) });
    const result = await (await runtime.submit(submit)).done;
    expect(result.error?.code).toBe('INCOMPLETE_RESPONSE');
    expect(result.finishReason).toBe('length');
  });

  it('does not reserve the only step, or affect the ordinary last step by default', async () => {
    for (const maxSteps of [1, 2]) {
      const { runtime, tools, provider } = setup(
        { contextWindowTokens: 800, maxSteps, ...(maxSteps === 1 ? { reserveFinalReport: true } : {}) },
        { main: i => i + 1 < maxSteps ? read() : assistantText('done') });
      tools.add('read_file', { run: () => ({ content: 'ok', isError: false }) });
      expect((await (await runtime.submit(submit)).done).status).toBe('completed');
      expect(provider.mainCalls).toBe(maxSteps);
      expect(provider.requests.at(-1)?.tools).toHaveLength(1);
      expect(JSON.stringify(provider.requests)).not.toContain('last available response');
    }
  });
});

describe('automatic context budget compaction', () => {
  it('compacts over-budget projection and continues with summary plus a closed recent tail', async () => {
    const { store, provider, runtime } = setup({}, {
      summary: () => 'Summary: the old fact is BLUE-WHALE; deployment is at noon.',
      main: () => assistantText('Continued after automatic compaction.'),
    });
    store.seed('s1', longConversation());

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'continue',
    });
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(provider.mainCalls).toBe(1);
    const summaryRequests = provider.requests.filter((request) =>
      request.instructions.includes('compact, factual summary'),
    );
    expect(summaryRequests.length).toBeGreaterThan(0);
    expect(provider.requests).toHaveLength(summaryRequests.length + 1);
    expect(JSON.stringify(summaryRequests)).toContain('BLUE-WHALE');

    const continued = provider.requests.at(-1)!;
    expect(continued.messages[0]?.role).toBe('system');
    if (continued.messages[0]?.role === 'system') {
      expect(continued.messages[0].content).toContain('BLUE-WHALE');
    }
    expect(
      continued.messages.some(
        (message) => message.role === 'assistant' && message.content.includes('deploy at noon'),
      ),
    ).toBe(true);
    expect(
      continued.messages.some((message) => message.role === 'user' && message.content === 'continue'),
    ).toBe(true);
    expect(
      continued.messages.some((message) => message.role === 'user' && message.content === OLD_FACT),
    ).toBe(false);

    expect(store.messagesOf('s1')).toHaveLength(6);
    const checkpoint = store.checkpointOf('s1');
    expect(checkpoint).not.toBeNull();
    expect(checkpoint!.cutIndex).toBeLessThan(store.messagesOf('s1').length);
    expect(store.eventsOfType('compaction.started')).toHaveLength(1);
    expect(store.eventsOfType('compaction.completed')).toHaveLength(1);
  });

  it('covers a single huge tool result by compacting to the closed end boundary', async () => {
    const { store, provider, tools, runtime } = setup(
      {
        contextWindowTokens: 220,
        reservedOutputTokens: 10,
        contextSafetyMarginTokens: 5,
        compaction: { ...BASE_COMPACTION, maxToolResultChars: 300 },
      },
      {
        summary: () => 'Summary: the file key is 42.',
        main: (index) =>
          index === 0
            ? assistantToolCall('call_1', 'read_file', { path: 'a.txt' })
            : assistantText('The file key is 42.'),
      },
    );
    const huge = `file contents: KEY=42. ${'x'.repeat(4_000)}`;
    tools.add('read_file', {
      run: () => ({ content: huge, isError: false }),
    });

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'read the file',
    });
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(provider.mainCalls).toBe(2);
    expect(provider.summaryCalls).toBeGreaterThanOrEqual(1);
    const afterCompaction = provider.requests.at(-1)!;
    expect(afterCompaction.messages.map(m => m.role)).toEqual(['system','system','user']);
    expect(afterCompaction.messages[1]?.content).toContain('Do not repeat');
    expect(afterCompaction.messages[2]).toEqual({ role: 'user', content: 'read the file' });
    expect(afterCompaction.messages[0]?.role).toBe('system');
    if (afterCompaction.messages[0]?.role === 'system') {
      expect(afterCompaction.messages[0].content).toContain('42');
      expect(afterCompaction.messages[0].content).not.toContain(huge);
    }
    expect(store.messagesOf('s1')).toHaveLength(4);
    expect(store.checkpointOf('s1')?.cutIndex).toBe(3);
    expect(store.eventsOfType('compaction.completed')).toHaveLength(1);
  });

  it('carries the current request across consecutive cuts and never into the next user run', async () => {
    const { store, provider, runtime, tools } = setup(
      { contextWindowTokens: 360, compaction: { ...BASE_COMPACTION, maxToolResultChars: 180 } }, {
        summary: () => 'Two reported states.',
        main: index => index < 2 ? assistantToolCall('a_' + index, 'read_file', { path: 'part' + index })
          : assistantText('A response.'),
      });
    let executed = 0;
    tools.add('read_file', { run: () => { executed++; return { content: 'b'.repeat(4500), isError: false }; } });
    const start = await runtime.submit({ sessionId: 's1', requestId: 'r1', text: 'Only check both states. No writes.' });
    expect((await start.done).status).toBe('completed');
    expect(store.eventsOfType('compaction.completed')).toHaveLength(2);
    const answers = provider.requests.filter(r => !r.instructions.includes('compact, factual summary'));
    expect(answers).toHaveLength(3);
    for (const r of answers) {
      expect(r.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual(['Only check both states. No writes.']);
    }
    expect(executed).toBe(2);
    expect(store.eventsOfType('message.user')).toHaveLength(1);
    const next = await runtime.submit({ sessionId: 's1', requestId: 'r2', text: 'New task.' });
    expect((await next.done).status).toBe('completed');
    expect(provider.requests.at(-1)!.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual(['New task.']);
    expect(store.eventsOfType('message.user')).toHaveLength(2);
  });

  it('fails explicitly and does not send the next request when the summary does not shrink', async () => {
    const { store, provider, runtime } = setup({}, {
      summary: () => 'X'.repeat(3_000),
      main: () => assistantText('this turn must never be requested'),
    });
    store.seed('s1', longConversation());

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'continue',
    });
    const outcome = await handle.done;

    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(outcome.error?.details).toMatchObject({ reason: 'no_shrink' });
    expect(provider.mainCalls).toBe(0);
    expect(provider.summaryCalls).toBeGreaterThan(0);
    expect(store.checkpointOf('s1')).toBeNull();
    expect(store.eventsOfType('compaction.skipped')).toHaveLength(1);
    expect(store.eventsOfType('compaction.skipped')[0]?.reason).toBe('no_shrink');
    expect(store.eventsOfType('message.assistant')).toHaveLength(0);
  });

  it('cancels the run and the automatic summary without replacing the checkpoint', async () => {
    const { store, provider, runtime } = setup({}, {
      summary: (_index, _request, signal) => waitForAbort(signal),
      main: () => assistantText('this turn must never be requested'),
    });
    store.seed('s1', longConversation());

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'continue',
    });
    await waitFor(() => provider.requests.length === 1, 'automatic summary start');
    const outcome = await runtime.cancel(handle.runId);

    expect(outcome.status).toBe('cancelled');
    expect(provider.mainCalls).toBe(0);
    expect(store.checkpointOf('s1')).toBeNull();
    expect(store.eventsOfType('compaction.cancelled')).toHaveLength(1);
    expect(store.eventsOfType('run.status').at(-1)?.status).toBe('cancelled');
  });

  it('fails before the provider when history contains an open tool group', async () => {
    const { store, provider, runtime } = setup(
      { contextWindowTokens: 120, reservedOutputTokens: 30, contextSafetyMarginTokens: 10 },
      { main: () => assistantText('this turn must never be requested') },
    );
    store.seed('s1', [
      { role: 'user', content: OLD_FACT },
      {
        role: 'assistant',
        content: '',
        reasoning: 'need a tool',
        toolCalls: [{ id: 'open_call', name: 'write_file', argumentsJson: '{}' }],
        finishReason: 'tool_calls',
      },
    ]);

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'continue',
    });
    const outcome = await handle.done;

    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(outcome.error?.details).toMatchObject({
      reason: 'compaction_unavailable',
      planReason: 'history_incomplete',
    });
    expect(provider.requests).toHaveLength(0);
    expect(store.checkpointOf('s1')).toBeNull();
    expect(store.eventsOfType('compaction.skipped')[0]?.reason).toBe('history_incomplete');
  });

  it('counts system instructions and tool definitions in the budget', async () => {
    const { store, provider, tools, runtime } = setup(
      {
        contextWindowTokens: 40,
        reservedOutputTokens: 5,
        contextSafetyMarginTokens: 5,
        systemPrompt: 'System.',
      },
      { main: () => assistantText('this turn must never be requested') },
    );
    tools.add('huge_tool', {
      description: 'D'.repeat(400),
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'E'.repeat(400) } },
      },
      run: () => ({ content: 'unused', isError: false }),
    });

    const handle = await runtime.submit({ sessionId: 's1', requestId: 'r1', text: 'hi' });
    const outcome = await handle.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(outcome.error?.details).toMatchObject({ reason: 'no_projection_budget' });
    expect(provider.requests).toHaveLength(0);
    expect(store.checkpointOf('s1')).toBeNull();
  });

  it('fails explicitly when the automatic summary provider fails', async () => {
    const { store, provider, runtime } = setup({}, {
      summary: () => {
        throw new ProviderError('provider_quota', 'no quota');
      },
      main: () => assistantText('this turn must never be requested'),
    });
    store.seed('s1', longConversation());

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'continue',
    });
    const outcome = await handle.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(outcome.error?.details).toMatchObject({
      reason: 'summary_failed',
      summaryCode: 'provider_quota',
    });
    expect(provider.summaryCalls).toBe(1);
    expect(provider.mainCalls).toBe(0);
    expect(store.checkpointOf('s1')).toBeNull();
    expect(store.eventsOfType('compaction.failed')).toHaveLength(1);
    expect(store.eventsOfType('message.assistant')).toHaveLength(0);
  });

  it('fails with a summary budget error before sending an oversized summary request', async () => {
    const { store, provider, runtime } = setup(
      { contextWindowTokens: 60, reservedOutputTokens: 10, contextSafetyMarginTokens: 5 },
      { main: () => assistantText('this turn must never be requested') },
    );
    store.seed('s1', longConversation());

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'continue',
    });
    const outcome = await handle.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(outcome.error?.details).toMatchObject({ reason: 'summary_budget' });
    expect(provider.requests).toHaveLength(0);
    expect(store.checkpointOf('s1')).toBeNull();
  });

  it('fails after a completed compaction that is still over budget, without a second attempt', async () => {
    const { store, provider, runtime } = setup(
      { contextWindowTokens: 200, reservedOutputTokens: 10, contextSafetyMarginTokens: 5 },
      { summary: () => 'S'.repeat(600), main: () => assistantText('this turn must never be requested') },
    );
    store.seed('s1', longConversation());

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'continue',
    });
    const outcome = await handle.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(outcome.error?.details).toMatchObject({ reason: 'still_over' });
    expect(provider.mainCalls).toBe(0);
    expect(store.eventsOfType('compaction.completed')).toHaveLength(1);
    expect(store.checkpointOf('s1')).not.toBeNull();
    expect(store.eventsOfType('message.assistant')).toHaveLength(0);
  });

  it('chunks a huge single message in manual compaction without exceeding summary budget', async () => {
    const { store, provider, runtime } = setup(
      { contextWindowTokens: 512, reservedOutputTokens: 32, contextSafetyMarginTokens: 16 },
      { summary: () => 'Goal BLUE-WHALE.', main: () => assistantText('unused') },
    );
    store.seed('s1', [
      { role: 'user', content: 'BLUE-WHALE '.repeat(2_000) },
      {
        role: 'assistant',
        content: 'Acknowledged.',
        reasoning: '',
        toolCalls: [],
        finishReason: 'stop',
      },
      { role: 'user', content: 'recent request' },
      {
        role: 'assistant',
        content: 'recent answer',
        reasoning: '',
        toolCalls: [],
        finishReason: 'stop',
      },
    ]);

    const outcome = await (await runtime.compact({ sessionId: 's1', requestId: 'c1' })).done;
    expect(outcome.status).toBe('compacted');
    expect(provider.summaryCalls).toBeGreaterThan(1);
    expect(provider.mainCalls).toBe(0);
    expect(
      provider.requests.every((request) =>
        request.instructions.includes('compact, factual summary'),
      ),
    ).toBe(true);
    expect(JSON.stringify(provider.requests)).toContain('message continues');
    expect(store.checkpointOf('s1')).not.toBeNull();
  });

  it('bounds an existing huge checkpoint summary when building the next summary request', async () => {
    const { store, provider, runtime } = setup(
      { contextWindowTokens: 512, reservedOutputTokens: 32, contextSafetyMarginTokens: 16 },
      { summary: () => 'Short summary.', main: () => assistantText('unused') },
    );
    const hugeSummary = 'S'.repeat(20_000);
    store.seed(
      's1',
      [
        { role: 'user', content: 'covered question' },
        {
          role: 'assistant',
          content: 'covered answer',
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
        },
        { role: 'user', content: 'recent question one' },
        {
          role: 'assistant',
          content: 'recent answer one',
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
        },
        { role: 'user', content: 'recent question two' },
        {
          role: 'assistant',
          content: 'recent answer two',
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
      {
        checkpointId: 'huge-checkpoint',
        sessionId: 's1',
        summary: hugeSummary,
        cutIndex: 2,
        coveredMessages: 2,
        createdAt: 1,
        estimatedTokensBefore: 10_000,
        estimatedTokensAfter: 5_000,
      },
    );

    const outcome = await (await runtime.compact({ sessionId: 's1', requestId: 'c1' })).done;
    expect(outcome.status).toBe('compacted');
    expect(provider.summaryCalls).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(provider.requests)).toContain('earlier summary omitted');
    expect(store.checkpointOf('s1')?.summary).toBe('Short summary.');
  });

  it('keeps the previous checkpoint when manual compaction fails mid-summary', async () => {
    const { store, provider, runtime } = setup(
      { contextWindowTokens: 512, reservedOutputTokens: 32, contextSafetyMarginTokens: 16 },
      {
        summary: (index) => {
          if (index === 1) throw new Error('second summary chunk failed');
          return 'Partial summary.';
        },
        main: () => assistantText('unused'),
      },
    );
    const oldCheckpoint = {
      checkpointId: 'old-checkpoint',
      sessionId: 's1',
      summary: 'OLD SUMMARY',
      cutIndex: 2,
      coveredMessages: 2,
      createdAt: 1,
      estimatedTokensBefore: 10,
      estimatedTokensAfter: 5,
    };
    store.seed(
      's1',
      [
        { role: 'user', content: 'covered question' },
        {
          role: 'assistant',
          content: 'covered answer',
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
        },
        { role: 'user', content: 'BLUE-WHALE '.repeat(2_000) },
        {
          role: 'assistant',
          content: 'Acknowledged.',
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
        },
        { role: 'user', content: 'recent request' },
        {
          role: 'assistant',
          content: 'recent answer',
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
      oldCheckpoint,
    );

    const outcome = await (await runtime.compact({ sessionId: 's1', requestId: 'c1' })).done;
    expect(outcome.status).toBe('failed');
    expect(provider.summaryCalls).toBe(2);
    const checkpoint = store.checkpointOf('s1');
    expect(checkpoint?.checkpointId).toBe('old-checkpoint');
    expect(checkpoint?.summary).toBe('OLD SUMMARY');
    expect(store.eventsOfType('compaction.completed')).toHaveLength(0);
    expect(store.eventsOfType('compaction.failed')).toHaveLength(1);
  });

  it('keeps the previous checkpoint when automatic compaction fails mid-summary', async () => {
    const { store, provider, runtime } = setup(
      { contextWindowTokens: 512, reservedOutputTokens: 32, contextSafetyMarginTokens: 16 },
      {
        summary: (index) => {
          if (index === 1) throw new Error('second summary chunk failed');
          return 'Partial summary.';
        },
        main: () => assistantText('this turn must never be requested'),
      },
    );
    const oldCheckpoint = {
      checkpointId: 'old-auto-checkpoint',
      sessionId: 's1',
      summary: 'OLD AUTO SUMMARY',
      cutIndex: 2,
      coveredMessages: 2,
      createdAt: 1,
      estimatedTokensBefore: 10,
      estimatedTokensAfter: 5,
    };
    store.seed(
      's1',
      [
        { role: 'user', content: 'covered question' },
        {
          role: 'assistant',
          content: 'covered answer',
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
        },
        { role: 'user', content: 'BLUE-WHALE '.repeat(2_000) },
        {
          role: 'assistant',
          content: 'Acknowledged.',
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
        },
        { role: 'user', content: 'recent request' },
        {
          role: 'assistant',
          content: 'recent answer',
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
      oldCheckpoint,
    );

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'continue the task',
    });
    const outcome = await handle.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(outcome.error?.details).toMatchObject({ reason: 'summary_failed' });
    expect(provider.summaryCalls).toBe(2);
    expect(provider.mainCalls).toBe(0);
    expect(store.checkpointOf('s1')?.checkpointId).toBe('old-auto-checkpoint');
    expect(store.eventsOfType('compaction.failed')).toHaveLength(1);
    expect(store.eventsOfType('compaction.completed')).toHaveLength(0);
  });

  it('uses deepseek-flash and a 1M/8192/512 budget by default and rejects impossible budgets', async () => {
    expect(DEFAULT_RUNTIME_CONFIG.model).toBe('deepseek-flash');
    expect(DEFAULT_RUNTIME_CONFIG.contextWindowTokens).toBe(1_048_576);
    expect(DEFAULT_RUNTIME_CONFIG.reservedOutputTokens).toBe(8_192);
    expect(DEFAULT_RUNTIME_CONFIG.contextSafetyMarginTokens).toBe(512);

    expect(() =>
      createRuntime({
        store: new MemoryStore(),
        provider: new BoundedProvider({
          availableTokens: 1,
          summary: () => 'unused',
          main: () => assistantText('unused'),
        }),
        tools: new ScriptedTools(),
        config: {
          contextWindowTokens: 100,
          reservedOutputTokens: 50,
          contextSafetyMarginTokens: 50,
        },
      }),
    ).toThrow(RuntimeError);

    expect(() =>
      createRuntime({
        store: new MemoryStore(),
        provider: new BoundedProvider({
          availableTokens: 1,
          summary: () => 'unused',
          main: () => assistantText('unused'),
        }),
        tools: new ScriptedTools(),
        config: { contextWindowTokens: -1 },
      }),
    ).toThrow(RuntimeError);
  });
});
