import { afterEach, describe, expect, it } from 'vitest';
import { buildModelMessages } from '../src/context/projection.js';
import { estimateMessagesTokens } from '../src/internal/estimate.js';
import type { HistoryMessage } from '../src/domain/messages.js';
import { ProviderError } from '../src/domain/errors.js';
import { DEFAULT_COMPACTION_CONFIG } from '../src/context/compaction.js';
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
  it('fails closed before the hook or model if a manual reservation is not acknowledged', async () => {
    const store = Object.assign(new MemoryStore(), {
      async reserveCompaction() { throw new Error('no durable acknowledgement'); },
    });
    store.seed('s', conversation);
    const provider = new ScriptedProvider();
    let hooks = 0;
    const runtime = createRuntime({
      store, provider, tools: new ScriptedTools(), config: { compaction: SMALL_COMPACTION },
      hooks: { async beforeCompact() { hooks++; return { decision: 'allow' }; } },
    });
    cleanups.push(() => runtime.close());
    await expect(runtime.compact({ sessionId: 's', requestId: 'lost' })).rejects.toMatchObject({ code: 'STORE_FAILURE' });
    expect(hooks).toBe(0);
    expect(provider.requests).toHaveLength(0);
    expect(store.events).toHaveLength(0);
  });

  it.each(['before', 'after', 'cancel', 'conflict', 'unavailable', 'skip'] as const)(
    'does not contradict a terminal compaction journal entry after a lost acknowledgement (%s)', async mode => {
      const { store, runtime, provider } = setup();
      if (mode !== 'skip') store.seed('s', conversation);
      provider.enqueueEvents(textEvents('BLUE-WHALE'));
      const append = store.appendEvent.bind(store);
      store.appendEvent = async event => {
        if (event.type === 'compaction.skipped' && mode === 'skip') {
          await append(event);
          throw new Error('skip acknowledgement lost');
        }
        if (event.type !== 'compaction.completed') return append(event);
        if (mode === 'before') throw new Error('checkpoint was not committed');
        await append(mode === 'conflict' ? { ...event, checkpoint: { ...event.checkpoint, summary: 'other' } } : event);
        if (mode === 'cancel') void runtime.cancelCompaction(event.compactionId);
        if (mode === 'unavailable') store.loadSession = async () => { throw new Error('readback unavailable'); };
        throw new Error('checkpoint acknowledgement lost');
      };
      const result = await (await runtime.compact({ sessionId: 's', requestId: 'c' })).done;
      if (mode === 'after' || mode === 'cancel') {
        expect(result).toMatchObject({ status: 'compacted', checkpoint: { summary: 'BLUE-WHALE' } });
        expect(result.status === 'compacted' && result.checkpoint).toEqual(store.checkpointOf('s'));
      } else {
        expect(result).toMatchObject({ status: 'failed', error: { code: 'STORE_FAILURE' } });
      }
      expect(store.eventsOfType('compaction.cancelled')).toHaveLength(0);
      expect(store.eventsOfType('compaction.failed')).toHaveLength(mode === 'before' ? 1 : 0);
      expect(store.eventsOfType('compaction.skipped')).toHaveLength(mode === 'skip' ? 1 : 0);
      expect(store.eventsOfType('compaction.completed')).toHaveLength(mode === 'skip' || mode === 'before' ? 0 : 1);
      expect(provider.requests).toHaveLength(mode === 'skip' ? 0 : 1);
    });

  it.each(['before', 'after', 'hook', 'subscriber'] as const)(
    'uses the durable summary for the next answer without ever resending the cut (%s)', async mode => {
      const store = new MemoryStore();
      store.seed('s', [{ role: 'user', content: 'old message '.repeat(240) },
        { role: 'assistant', content: 'old answer', reasoning: '', toolCalls: [], finishReason: 'stop' }]);
      const provider = new ScriptedProvider();
      provider.onRequest = request => provider.enqueueEvents(textEvents(request.instructions === 'summarize' ? 'verified' : 'done'));
      const append = store.appendEvent.bind(store);
      store.appendEvent = async event => {
        if (event.type === 'compaction.completed' && (mode === 'before' || mode === 'after')) {
          if (mode === 'after') await append(event);
          throw new Error('checkpoint unavailable');
        }
        return append(event);
      };
      let gaps = 0;
      let post = 0;
      const runtime = createRuntime({
        store, provider, tools: new ScriptedTools(),
        config: { systemPrompt: 'answer', contextWindowTokens: 512, reservedOutputTokens: 64, contextSafetyMarginTokens: 16,
          compaction: { ...SMALL_COMPACTION, summaryInstructions: 'summarize' } },
        diagnostics: { record(_, kind) { if (kind === 'capture.gap') gaps++; } },
        hooks: { async afterCompact({ checkpoint }) {
          post++;
          if (mode === 'hook' && checkpoint) Object.assign(checkpoint, { summary: 'untrusted', cutIndex: 0 });
        } },
      });
      cleanups.push(() => runtime.close());
      runtime.subscribe(({ event }) => {
        if (mode === 'subscriber' && event.type === 'compaction.completed') {
          Object.assign(event.checkpoint, { summary: 'untrusted', cutIndex: 0 });
        }
      });
      const result = await (await runtime.submit({ sessionId: 's', requestId: 'r', text: 'continue' })).done;
      const answers = provider.requests.filter(r => r.instructions === 'answer');
      expect(store.eventsOfType('compaction.started')).toHaveLength(1);
      if (mode === 'before') {
        expect(result).toMatchObject({ status: 'failed', error: { code: 'STORE_FAILURE' } });
        expect(answers).toEqual([]);
        expect(post).toBe(0);
        expect(store.checkpointOf('s')).toBeNull();
        expect(store.eventsOfType('compaction.failed')).toHaveLength(1);
      } else {
        expect(result.status).toBe('completed');
        expect(answers).toHaveLength(1);
        expect(answers[0]?.messages[0]?.content).toContain('verified');
        expect(JSON.stringify(answers)).not.toContain('old message');
        expect(post).toBe(1);
        expect(store.checkpointOf('s')?.summary).toBe('verified');
        expect(store.eventsOfType('compaction.completed')).toHaveLength(1);
      }
      expect(gaps).toBe(mode === 'before' || mode === 'after' ? 1 : 0);
    });

  it('ignores a non-adjacent usage conflict when calibrating the next prompt', async () => {
    const { runtime, provider } = setup({ systemPrompt: 's', contextWindowTokens: 1000, reservedOutputTokens: 260,
      contextSafetyMarginTokens: 40, calibrateInputTokens: true,
      compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 1 } });
    const usage = { promptTokens: 640, completionTokens: 5, totalTokens: 645 };
    provider.enqueueEvents([
      { type: 'usage', usage: { ...usage, cachedPromptTokens: 10 } },
      { type: 'usage', usage },
      { type: 'usage', usage: { ...usage, cachedPromptTokens: 20 } },
      ...textEvents('done'),
    ]);
    provider.enqueueEvents(textEvents('end'));
    for (const [requestId, text] of [['a', 'A'.repeat(1600)], ['b', 'B'.repeat(360)]] as const) {
      const result = await (await runtime.submit({ sessionId: 'cal', requestId, text })).done;
      expect(result.status).toBe('completed');
    }
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests.at(-1)?.messages.at(-1)?.content).toBe('B'.repeat(360));
  });

  it('rejects a summary with trailing provider output after the terminal turn', async () => {
    const { runtime, provider, store } = setup();
    store.seed('s', conversation);
    provider.enqueueEvents([...textEvents('BLUE-WHALE'), { type: 'content', delta: 'late' }]);
    const result = await (await runtime.compact({ sessionId: 's', requestId: 'c' })).done;
    expect(result).toMatchObject({ status: 'failed', error: { code: 'provider_protocol' } });
    expect(store.checkpointOf('s')).toBeNull();
    expect(store.eventsOfType('compaction.completed')).toHaveLength(0);
    expect(provider.requests).toHaveLength(1);
  });

  it.each([true, false])('applies measured pressure before sending the second request (calibration %s)', async enabled => {
    const { runtime, provider } = setup({ systemPrompt: 's', contextWindowTokens: 1000, reservedOutputTokens: 260,
      contextSafetyMarginTokens: 40, calibrateInputTokens: enabled,
      compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 1 } });
    const usage = { promptTokens: 640, completionTokens: 5, totalTokens: 645 };
    provider.enqueueEvents([{ type: 'usage', usage }, ...textEvents('done')]);
    if (enabled) provider.enqueueEvents(textEvents('Summary of the earlier task.'));
    provider.enqueueEvents(textEvents('end'));
    for (const [requestId, text] of [['a', 'A'.repeat(1600)], ['b', 'B'.repeat(360)]] as const) {
      const result = await (await runtime.submit({ sessionId: 'cal', requestId, text })).done;
      expect(result.status).toBe('completed');
    }
    expect(provider.requests).toHaveLength(enabled ? 3 : 2);
    expect(provider.requests.at(-1)?.messages.at(-1)?.content).toBe('B'.repeat(360));
    expect(provider.requests.at(-1)?.messages[0]?.role).toBe(enabled ? 'system' : 'user');
  });

  it.each([0, 256, 512, 513, 8192])('selects summary guidance using %i reserved output tokens', async reservedOutputTokens => {
    const { store, provider, runtime } = setup({ reservedOutputTokens });
    store.seed('short', conversation);
    provider.enqueueEvents(textEvents('Project BLUE-WHALE, saved.'));
    const outcome = await (await runtime.compact({ sessionId: 'short', requestId: 'c' })).done;
    expect(outcome.status).toBe('compacted');
    const prompt = provider.requests[0]!.instructions;
    if (reservedOutputTokens > 0 && reservedOutputTokens <= 512) {
      expect(prompt).toContain('1-3 short lines');
      expect(prompt).toContain('exact');
      expect(prompt.length).toBeLessThanOrEqual(DEFAULT_COMPACTION_CONFIG.summaryInstructions.length);
    } else {
      expect(prompt).toBe(DEFAULT_COMPACTION_CONFIG.summaryInstructions);
      expect(prompt).toContain('only this prefix');
      expect(prompt).toContain('exact IDs, even those deferred');
      expect(prompt).toContain('Do not solve tasks');
    }
  });

  it('keeps an explicit summary policy even for small output budgets', async () => {
    const { store, provider, runtime } = setup({
      reservedOutputTokens: 512, compaction: { ...SMALL_COMPACTION, summaryInstructions: 'Use the custom policy.' },
    });
    store.seed('short', conversation);
    provider.enqueueEvents(textEvents('Project BLUE-WHALE.'));
    await (await runtime.compact({ sessionId: 'short', requestId: 'c' })).done;
    expect(provider.requests[0]!.instructions).toBe('Use the custom policy.');
  });

  it('refuses to install a short answer when its system wrapper grows the projection', async () => {
    const { store, provider, runtime } = setup();
    store.seed('tiny', [
      { role: 'user', content: 'a'.repeat(48) },
      { role: 'assistant', content: 'ok', finishReason: 'stop', reasoning: '', toolCalls: [] },
      ...conversation.slice(-2),
    ]);
    provider.enqueueEvents(textEvents('ok'));
    const result = await (await runtime.compact({ sessionId: 'tiny', requestId: 'compact' })).done;
    expect(result).toMatchObject({ status: 'skipped', reason: 'no_shrink' });
    expect(store.checkpointOf('tiny')).toBeNull();
  });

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

    expect(outcome.checkpoint.estimatedTokensAfter).toBe(
      estimateMessagesTokens(buildModelMessages(conversation, outcome.checkpoint)),
    );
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

  it.each(['length', 'content_filter', 'unknown'] as const)(
    'rejects a nonempty but unfinished %s summary and keeps the previous checkpoint',
    async finishReason => {
      const { store, provider, runtime } = setup();
      const old = {
        checkpointId: 'keep', sessionId: 's1', summary: 'Original fact.', cutIndex: 2,
        coveredMessages: 2, createdAt: 1, estimatedTokensBefore: 80, estimatedTokensAfter: 12,
      };
      const history = [...conversation.slice(-2), ...conversation];
      store.seed('s1', history, old);
      provider.enqueueEvents(textEvents('The deadline is', { finishReason }));
      const outcome = await (await runtime.compact({ sessionId: 's1', requestId: 'partial' })).done;
      expect(outcome).toMatchObject({
        status: 'failed', error: { code: 'provider_protocol',
          message: 'Summary did not finish normally (' + finishReason + '). Previous context retained.', details: { finishReason } },
      });
      expect(provider.requests).toHaveLength(1);
      expect(store.eventsOfType('compaction.completed')).toHaveLength(0);
      expect(store.checkpointOf('s1')).toEqual(old);
      expect(store.messagesOf('s1')).toEqual(history);
    },
  );

  it('stops automatic compaction at a reasoning-only length limit without requesting the next chunk', async () => {
    const { store, provider, runtime } = setup({
      contextWindowTokens: 512, reservedOutputTokens: 64, contextSafetyMarginTokens: 16,
    });
    const history: HistoryMessage[] = [{ role: 'user', content: 'Long task. '.repeat(900) }, ...conversation];
    store.seed('s1', history);
    provider.enqueueEvents(textEvents('', { finishReason: 'length', reasoning: 'budget exhausted' }));
    const outcome = await (await runtime.submit({ sessionId: 's1', requestId: 'r1', text: 'Continue.' })).done;
    expect(outcome).toMatchObject({
      status: 'failed', error: { code: 'CONTEXT_BUDGET_EXCEEDED', details: { reason: 'summary_failed', summaryCode: 'provider_protocol' } },
    });
    expect(provider.requests).toHaveLength(1);
    expect(store.checkpointOf('s1')).toBeNull();
    expect(store.messagesOf('s1').slice(0, history.length)).toEqual(history);
    expect(store.eventsOfType('compaction.completed')).toHaveLength(0);
  });

  it.each([1, 10])('rejects an unrecorded leading exchange of %i call(s) even on stop', async count => {
    const { store, provider, runtime } = setup();
    const old = {
      checkpointId: 'keep', sessionId: 's1', summary: 'Original fact.', cutIndex: 2,
      coveredMessages: 2, createdAt: 1, estimatedTokensBefore: 80, estimatedTokensAfter: 12,
    };
    const history = [...conversation.slice(-2), ...conversation];
    store.seed('s1', history, old);
    const batch = Array.from({ length: count }, (_, n) => 'TOOL CALL read_file({"path":"missing' + n + '"})');
    provider.enqueueEvents(textEvents(batch.join('\n') + '\nTOOL RESULT (ok):\nnever observed'));
    const outcome = await (await runtime.compact({ sessionId: 's1', requestId: 'invented' })).done;
    expect(outcome).toMatchObject({
      status: 'failed', error: { code: 'provider_protocol', details: { reason: 'unverified_exchange' } },
    });
    expect(provider.requests).toHaveLength(1);
    expect(store.checkpointOf('s1')).toEqual(old);
    expect(store.messagesOf('s1')).toEqual(history);
    expect(store.eventsOfType('compaction.completed')).toHaveLength(0);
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
