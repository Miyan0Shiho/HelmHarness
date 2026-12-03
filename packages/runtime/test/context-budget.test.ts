import { afterEach, describe, expect, it } from 'vitest';
import { ProviderError, RuntimeError } from '../src/domain/errors.js';
import type { HistoryMessage } from '../src/domain/messages.js';
import { DEFAULT_RUNTIME_CONFIG, createRuntime, type RuntimeConfigOverrides } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';
import { waitFor } from './support/deferred.js';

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
    config: {
      model: 'fixture-model',
      systemPrompt: 'System.',
      contextWindowTokens: 260,
      reservedOutputTokens: 30,
      contextSafetyMarginTokens: 10,
      compaction: {
        minPrefixTokens: 1,
        targetRecentTokens: 1,
        minRecentMessages: 2,
        maxToolResultChars: 2_000,
      },
      ...config,
    },
  });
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

describe('automatic context budget compaction', () => {
  it('compacts over-budget projection and continues with summary plus a closed recent tail', async () => {
    const { store, provider, runtime } = setup();
    store.seed('s1', longConversation());
    provider.enqueueEvents(
      textEvents('Summary: the old fact is BLUE-WHALE; deployment is at noon.'),
    );
    provider.enqueueEvents(textEvents('Continued after automatic compaction.'));

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'continue',
    });
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(provider.requests).toHaveLength(2);
    const summaryRequest = provider.requests[0]!;
    expect(summaryRequest.tools).toEqual([]);
    expect(summaryRequest.messages).toHaveLength(1);
    const summaryInput = summaryRequest.messages[0];
    expect(summaryInput?.role).toBe('user');
    if (summaryInput?.role === 'user') {
      expect(summaryInput.content).toContain('BLUE-WHALE');
    }

    const continued = provider.requests[1]!;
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
    const { store, provider, tools, runtime } = setup({
      contextWindowTokens: 220,
      reservedOutputTokens: 10,
      contextSafetyMarginTokens: 5,
    });
    const huge = `file contents: KEY=42. ${'x'.repeat(4_000)}`;
    tools.add('read_file', {
      run: () => ({ content: huge, isError: false }),
    });
    provider.enqueueEvents(toolEvents([toolCall('call_1', 'read_file', { path: 'a.txt' })]));
    provider.enqueueEvents(textEvents('Summary: the file key is 42.'));
    provider.enqueueEvents(textEvents('The file key is 42.'));

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'read the file',
    });
    const outcome = await handle.done;

    expect(outcome.status).toBe('completed');
    expect(provider.requests).toHaveLength(3);
    const afterCompaction = provider.requests[2]!;
    expect(afterCompaction.messages).toHaveLength(1);
    expect(afterCompaction.messages[0]?.role).toBe('system');
    if (afterCompaction.messages[0]?.role === 'system') {
      expect(afterCompaction.messages[0].content).toContain('42');
      expect(afterCompaction.messages[0].content).not.toContain(huge);
    }
    expect(store.messagesOf('s1')).toHaveLength(4);
    expect(store.checkpointOf('s1')?.cutIndex).toBe(3);
    expect(store.eventsOfType('compaction.completed')).toHaveLength(1);
  });

  it('fails explicitly and does not send the next request when the summary does not shrink', async () => {
    const { store, provider, runtime } = setup();
    store.seed('s1', longConversation());
    provider.enqueueEvents(textEvents('X'.repeat(3_000)));
    provider.enqueueEvents(textEvents('this turn must never be requested'));

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'continue',
    });
    const outcome = await handle.done;

    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(outcome.error?.details).toMatchObject({ reason: 'no_shrink' });
    expect(provider.requests).toHaveLength(1);
    expect(store.checkpointOf('s1')).toBeNull();
    expect(store.eventsOfType('compaction.skipped')).toHaveLength(1);
    expect(store.eventsOfType('compaction.skipped')[0]?.reason).toBe('no_shrink');
    expect(store.eventsOfType('message.assistant')).toHaveLength(0);
  });

  it('cancels the run and the automatic summary without replacing the checkpoint', async () => {
    const { store, provider, runtime } = setup();
    store.seed('s1', longConversation());
    provider.enqueue({ kind: 'wait-for-abort' });
    provider.enqueueEvents(textEvents('this turn must never be requested'));

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'continue',
    });
    await waitFor(() => provider.requests.length === 1, 'automatic summary start');
    const outcome = await runtime.cancel(handle.runId);

    expect(outcome.status).toBe('cancelled');
    expect(provider.requests).toHaveLength(1);
    expect(store.checkpointOf('s1')).toBeNull();
    expect(store.eventsOfType('compaction.cancelled')).toHaveLength(1);
    expect(store.eventsOfType('run.status').at(-1)?.status).toBe('cancelled');
  });

  it('fails before the provider when history contains an open tool group', async () => {
    const { store, provider, runtime } = setup({
      contextWindowTokens: 120,
      reservedOutputTokens: 30,
      contextSafetyMarginTokens: 10,
    });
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
    const { store, provider, tools, runtime } = setup({
      contextWindowTokens: 40,
      reservedOutputTokens: 5,
      contextSafetyMarginTokens: 5,
      systemPrompt: 'System.',
    });
    tools.add('huge_tool', {
      description: 'D'.repeat(400),
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'E'.repeat(400) } },
      },
      run: () => ({ content: 'unused', isError: false }),
    });
    provider.enqueueEvents(textEvents('must not be requested'));

    const handle = await runtime.submit({ sessionId: 's1', requestId: 'r1', text: 'hi' });
    const outcome = await handle.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(outcome.error?.details).toMatchObject({ reason: 'no_projection_budget' });
    expect(provider.requests).toHaveLength(0);
    expect(store.checkpointOf('s1')).toBeNull();
  });

  it('fails explicitly when the automatic summary provider fails', async () => {
    const { store, provider, runtime } = setup();
    store.seed('s1', longConversation());
    provider.enqueue({ kind: 'error', error: new ProviderError('provider_quota', 'no quota') });
    provider.enqueueEvents(textEvents('this turn must never be requested'));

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
      providerCode: 'provider_quota',
    });
    expect(provider.requests).toHaveLength(1);
    expect(store.checkpointOf('s1')).toBeNull();
    expect(store.eventsOfType('compaction.failed')).toHaveLength(1);
    expect(store.eventsOfType('message.assistant')).toHaveLength(0);
  });

  it('fails after a completed compaction that is still over budget, without a second attempt', async () => {
    const { store, provider, runtime } = setup({
      contextWindowTokens: 60,
      reservedOutputTokens: 10,
      contextSafetyMarginTokens: 5,
    });
    store.seed('s1', longConversation());
    provider.enqueueEvents(textEvents('S'.repeat(300)));
    provider.enqueueEvents(textEvents('this turn must never be requested'));

    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r1',
      text: 'continue',
    });
    const outcome = await handle.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(outcome.error?.details).toMatchObject({ reason: 'still_over' });
    expect(provider.requests).toHaveLength(1);
    expect(store.eventsOfType('compaction.completed')).toHaveLength(1);
    expect(store.checkpointOf('s1')).not.toBeNull();
    expect(store.eventsOfType('message.assistant')).toHaveLength(0);
  });

  it('uses deepseek-flash and a 1M/8192/512 budget by default and rejects impossible budgets', async () => {
    expect(DEFAULT_RUNTIME_CONFIG.model).toBe('deepseek-flash');
    expect(DEFAULT_RUNTIME_CONFIG.contextWindowTokens).toBe(1_048_576);
    expect(DEFAULT_RUNTIME_CONFIG.reservedOutputTokens).toBe(8_192);
    expect(DEFAULT_RUNTIME_CONFIG.contextSafetyMarginTokens).toBe(512);

    expect(() =>
      createRuntime({
        store: new MemoryStore(),
        provider: new ScriptedProvider(),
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
        provider: new ScriptedProvider(),
        tools: new ScriptedTools(),
        config: { contextWindowTokens: -1 },
      }),
    ).toThrow(RuntimeError);
  });
});
