import { afterEach, describe, expect, it } from 'vitest';
import type { HistoryMessage } from '../src/domain/messages.js';
import { ProviderError } from '../src/domain/errors.js';
import { createRuntime, type RuntimeConfigOverrides } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';
import { waitFor } from './support/deferred.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const SMALL_COMPACTION: NonNullable<RuntimeConfigOverrides['compaction']> = {
  minPrefixTokens: 1,
  targetRecentTokens: 1,
  minRecentMessages: 2,
  maxToolResultChars: 1_000,
};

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
      cancelTimeoutMs: 100,
      compaction: SMALL_COMPACTION,
      ...config,
    },
  });
  cleanups.push(async () => {
    await runtime.close();
  });
  return { store, provider, tools, runtime };
}

const conversation: HistoryMessage[] = [
  {
    role: 'user',
    content: 'Please remember that the project codename is BLUE-WHALE and the token file is /tmp/token.txt.',
  },
  {
    role: 'assistant',
    content: 'Noted, I will store it.',
    reasoning: 'the user wants durable memory',
    toolCalls: [
      {
        id: 'call_memory',
        name: 'memory_write',
        argumentsJson: '{"codename":"BLUE-WHALE"}',
      },
    ],
    finishReason: 'tool_calls',
  },
  {
    role: 'tool',
    toolCallId: 'call_memory',
    content: 'stored codename BLUE-WHALE',
    isError: false,
  },
  {
    role: 'assistant',
    content: 'Saved the codename.',
    reasoning: '',
    toolCalls: [],
    finishReason: 'stop',
  },
  { role: 'user', content: 'What did I ask you to remember?' },
  {
    role: 'assistant',
    content: 'Your project codename is BLUE-WHALE.',
    reasoning: '',
    toolCalls: [],
    finishReason: 'stop',
  },
];

describe('context compaction', () => {
  it('checkpoints old history at a closed tool boundary, keeps everything durable, and continues with summary plus recent turns', async () => {
    const { store, provider, runtime } = setup();
    store.seed('s1', conversation);

    provider.enqueueEvents(
      textEvents('Summary: the project codename is BLUE-WHALE and the token file is /tmp/token.txt.'),
    );
    const compaction = await runtime.compact({ sessionId: 's1', requestId: 'c1' });
    const outcome = await compaction.done;
    expect(outcome.status).toBe('compacted');
    if (outcome.status !== 'compacted') return;

    expect(outcome.checkpoint.cutIndex).toBe(4);
    expect(outcome.checkpoint.coveredMessages).toBe(4);
    expect(outcome.checkpoint.estimatedTokensAfter).toBeLessThan(
      outcome.checkpoint.estimatedTokensBefore,
    );
    expect(store.messagesOf('s1')).toHaveLength(conversation.length);
    expect(store.checkpointOf('s1')).toMatchObject({
      summary: expect.stringContaining('BLUE-WHALE'),
      cutIndex: 4,
    });

    const summaryRequest = provider.requests[0]!;
    expect(summaryRequest.tools).toEqual([]);
    expect(summaryRequest.instructions).toContain('summary');
    const summaryInput = summaryRequest.messages[0];
    expect(summaryInput?.role).toBe('user');
    if (summaryInput?.role === 'user') {
      expect(summaryInput.content).toContain('BLUE-WHALE');
      expect(summaryInput.content).toContain('TOOL RESULT');
      expect(summaryInput.content).toContain('memory_write');
    }

    provider.enqueueEvents(textEvents('Continuing the task.'));
    const handle = await runtime.submit({
      sessionId: 's1',
      requestId: 'r2',
      text: 'Now continue the task.',
    });
    const runOutcome = await handle.done;
    expect(runOutcome.status).toBe('completed');

    const continuation = provider.requests[1]!;
    expect(continuation.messages[0]?.role).toBe('system');
    if (continuation.messages[0]?.role === 'system') {
      expect(continuation.messages[0].content).toContain('BLUE-WHALE');
    }
    const replay = continuation.messages
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .map((message) => message.role === 'user' || message.role === 'assistant' ? message.content : '');
    expect(replay).not.toContain(conversation[0]!.role === 'user' ? conversation[0]!.content : '');
    expect(continuation.messages.some((message) => message.role === 'user' && message.content === 'What did I ask you to remember?')).toBe(true);
    expect(store.messagesOf('s1')).toHaveLength(8);
  });

  it('does not compact across an open tool group', async () => {
    const { store, provider, runtime } = setup();
    store.seed('s1', [
      { role: 'user', content: 'do something' },
      {
        role: 'assistant',
        content: '',
        reasoning: '',
        toolCalls: [{ id: 'open_call', name: 'write_file', argumentsJson: '{}' }],
        finishReason: 'tool_calls',
      },
    ]);

    const outcome = await (await runtime.compact({ sessionId: 's1', requestId: 'c1' })).done;
    expect(outcome.status).toBe('skipped');
    if (outcome.status === 'skipped') expect(outcome.reason).toBe('history_incomplete');
    expect(provider.requests).toHaveLength(0);
    expect(store.checkpointOf('s1')).toBeNull();
    expect(store.messagesOf('s1')).toHaveLength(2);
  });

  it('rejects an empty or non-shrinking summary without replacing context', async () => {
    const { store, provider, runtime } = setup();
    store.seed('s1', conversation);
    provider.enqueueEvents(textEvents('   '));
    const empty = await (await runtime.compact({ sessionId: 's1', requestId: 'c1' })).done;
    expect(empty.status).toBe('skipped');
    if (empty.status === 'skipped') expect(empty.reason).toBe('empty_summary');
    expect(store.checkpointOf('s1')).toBeNull();

    provider.enqueueEvents(textEvents('X'.repeat(2_000)));
    const noShrink = await (await runtime.compact({ sessionId: 's1', requestId: 'c2' })).done;
    expect(noShrink.status).toBe('skipped');
    if (noShrink.status === 'skipped') expect(noShrink.reason).toBe('no_shrink');
    expect(store.checkpointOf('s1')).toBeNull();
    expect(store.messagesOf('s1')).toHaveLength(conversation.length);
  });

  it('keeps the original history when the summary provider fails', async () => {
    const { store, provider, runtime } = setup();
    store.seed('s1', conversation);
    provider.enqueue({ kind: 'error', error: new ProviderError('provider_quota', 'no quota') });

    const outcome = await (await runtime.compact({ sessionId: 's1', requestId: 'c1' })).done;
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') expect(outcome.error.code).toBe('provider_quota');
    expect(store.checkpointOf('s1')).toBeNull();
    expect(store.messagesOf('s1')).toHaveLength(conversation.length);

    provider.enqueueEvents(textEvents('continued on full history'));
    const handle = await runtime.submit({ sessionId: 's1', requestId: 'r2', text: 'continue' });
    expect((await handle.done).status).toBe('completed');
    const replay = provider.requests[1]!;
    expect(replay.messages[0]?.role).toBe('user');
    expect(replay.messages.some((message) => message.role === 'user' && message.content === conversation[0]!.content)).toBe(true);
  });

  it('cancels the summary without touching the original history', async () => {
    const { store, provider, runtime } = setup();
    store.seed('s1', conversation);

    provider.enqueue({ kind: 'wait-for-abort' });
    const handle = await runtime.compact({ sessionId: 's1', requestId: 'c1' });
    await waitFor(() => provider.requests.length === 1, 'summary provider start');
    const outcome = await runtime.cancelCompaction(handle.compactionId);
    expect(outcome.status).toBe('cancelled');
    expect(store.checkpointOf('s1')).toBeNull();
    expect(store.messagesOf('s1')).toHaveLength(conversation.length);

    provider.enqueueEvents(textEvents('continued'));
    const run = await runtime.submit({ sessionId: 's1', requestId: 'r2', text: 'continue' });
    expect((await run.done).status).toBe('completed');
    const replay = provider.requests[1]!;
    expect(replay.messages[0]?.role).toBe('user');
    expect(replay.messages.some((message) => message.role === 'user' && message.content === conversation[0]!.content)).toBe(true);
  });

  it('rejects a new submission while the same session is compacting', async () => {
    const { store, provider, runtime } = setup();
    store.seed('s1', conversation);
    provider.enqueue({ kind: 'wait-for-abort' });

    const compaction = await runtime.compact({ sessionId: 's1', requestId: 'c1' });
    await waitFor(() => provider.requests.length === 1, 'summary provider start');

    await expect(
      runtime.submit({ sessionId: 's1', requestId: 'r2', text: 'continue' }),
    ).rejects.toMatchObject({ code: 'COMPACTION_BUSY' });

    const outcome = await runtime.cancelCompaction(compaction.compactionId);
    expect(outcome.status).toBe('cancelled');

    provider.enqueueEvents(textEvents('after cancel'));
    const run = await runtime.submit({ sessionId: 's1', requestId: 'r2', text: 'continue' });
    expect((await run.done).status).toBe('completed');
  });

  it('rejects compaction while a run is active', async () => {
    const { provider, runtime } = setup();
    provider.enqueue({ kind: 'wait-for-abort' });
    const run = await runtime.submit({ sessionId: 's1', requestId: 'r1', text: 'working' });
    await waitFor(() => provider.requests.length === 1, 'run provider start');
    await expect(
      runtime.compact({ sessionId: 's1', requestId: 'c1' }),
    ).rejects.toMatchObject({ code: 'COMPACTION_BUSY' });
    await runtime.cancel(run.runId);
  });
});
