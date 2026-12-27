import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRuntime, type ProviderEvent } from '@helmharness/runtime';
import { openHarnessStore } from '../src/storage/index.ts';
import { createLocalTools } from '../src/tools/index.ts';

test('SQLite confirms a committed checkpoint after an acknowledgement loss without a second terminal event', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmharness-checkpoint-recovery-'));
  const first = await openHarnessStore({ dataDir });
  const { sessionId } = await first.store.createSession({ cwd: dataDir });
  let calls = 0;
  const runtime = createRuntime({
    store: first.store,
    config: { compaction: { minPrefixTokens: 1, targetRecentTokens: 1, minRecentMessages: 2 } },
    tools: {
      list: () => [],
      prepare: async () => { throw new Error('unexpected tool preparation'); },
      execute: async () => { throw new Error('unexpected tool execution'); },
    },
    provider: {
      id: 'controlled-checkpoint-outage',
      async *stream(): AsyncIterable<ProviderEvent> {
        calls++;
        yield { type: 'turn', usage: null, message: {
          role: 'assistant', content: 'answer ' + calls, reasoning: '', finishReason: 'stop', toolCalls: [],
        } };
      },
    },
  });
  const append = first.store.appendEvent.bind(first.store);
  first.store.appendEvent = async event => {
    const saved = await append(event);
    if (event.type === 'compaction.completed') throw new Error('lost acknowledgement');
    return saved;
  };
  try {
    for (const [requestId, text] of [['first', 'old message '.repeat(100)], ['next', 'follow-up']] as const) {
      assert.equal((await (await runtime.submit({ sessionId, requestId, text })).done).status, 'completed');
    }
    const outcome = await (await runtime.compact({ sessionId, requestId: 'cut' })).done;
    assert.ok(outcome.status === 'compacted');
    assert.equal(outcome.checkpoint.cutIndex, 2);
    assert.equal(outcome.checkpoint.summary, 'answer 3');
    assert.equal(calls, 3);
    await runtime.close();
    first.close();
    const reopened = await openHarnessStore({ dataDir });
    try {
      const snapshot = await reopened.store.loadSession(sessionId);
      assert.equal(snapshot.messages.length, 4);
      assert.deepEqual(snapshot.checkpoint, outcome.checkpoint);
      const journal = (await reopened.store.listEvents({ sessionId })).map(r => r.event.type);
      assert.deepEqual(journal.filter(type => type.startsWith('compaction.')), ['compaction.started', 'compaction.completed']);
    } finally { reopened.close(); }
  } finally {
    await runtime.close();
    first.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

for (const failure of ['queue', 'proposal', 'application', 'application-ack'] as const) {
  test('SQLite preserves one correction without executing stale proposals across ' + failure + ' failure', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'helmharness-steer-recovery-'));
    const first = await openHarnessStore({ dataDir });
    const { sessionId } = await first.store.createSession({ cwd: dataDir });
    let calls = 0;
    let executions = 0;
    const proposed = failure === 'proposal';
    const runtime = createRuntime({
      store: first.store,
      tools: {
        list: () => [{ name: 'probe', description: 'controlled probe', inputSchema: { type: 'object' }, requiresApproval: false }],
        prepare: async (call, input) => ({ call, input }),
        execute: async () => { executions++; return { content: 'executed', isError: false }; },
      },
      provider: {
        id: 'controlled-steering-outage',
        async *stream(): AsyncIterable<ProviderEvent> {
          calls++;
          yield { type: 'turn', usage: null, message: {
            role: 'assistant', content: 'draft', reasoning: '', finishReason: proposed ? 'tool_calls' : 'stop',
            toolCalls: proposed ? [{ id: 'a', name: 'probe', argumentsJson: '{}' }] : [],
          } };
        },
      },
    });
    const append = first.store.appendEvent.bind(first.store);
    first.store.appendEvent = async event => {
      const applying = event.type === 'message.user' && event.requestId === 'correction';
      if (applying && failure === 'application') throw new Error('application unavailable');
      const stored = await append(event);
      if (applying && failure === 'application-ack') throw new Error('application acknowledgement lost');
      if (event.type === 'steering.queued' && failure === 'queue') throw new Error('queue acknowledgement lost');
      if (event.type === 'message.assistant' && event.runId !== null) {
        const queued = runtime.steer({ sessionId, runId: event.runId, requestId: 'correction', text: 'stop now' });
        if (failure === 'queue') await assert.rejects(queued, { code: 'STORE_FAILURE' });
        else await queued;
        if (proposed) throw new Error('proposal acknowledgement lost');
      }
      return stored;
    };
    try {
      const run = await runtime.submit({ sessionId, requestId: 'prompt', text: 'draft' });
      assert.equal((await run.done).error?.code, 'STORE_FAILURE');
      const recover = failure !== 'application-ack';
      assert.equal((await first.store.loadSession(sessionId)).activeRun?.runId, recover ? run.runId : undefined);
      if (recover) await assert.rejects(runtime.submit({ sessionId, requestId: 'next', text: 'next' }), { code: 'SESSION_BUSY' });
      await runtime.close();
      first.close();

      const reopened = await openHarnessStore({ dataDir });
      try {
        const snapshot = await reopened.store.loadSession(sessionId);
        assert.equal(snapshot.activeRun, null);
        assert.equal((await reopened.store.getRun(run.runId))?.status, recover ? 'interrupted' : 'failed');
        assert.deepEqual(snapshot.messages.map(m => m.role), proposed
          ? ['user', 'assistant', 'tool', 'user'] : ['user', 'assistant', 'user']);
        assert.equal(snapshot.messages.at(-1)?.content, 'stop now');
        if (proposed) assert.ok(snapshot.messages[2]?.role === 'tool' && snapshot.messages[2].isError);
        await reopened.store.recover();
        assert.deepEqual((await reopened.store.loadSession(sessionId)).messages, snapshot.messages);
        assert.equal(calls, 1);
        assert.equal(executions, 0);
      } finally { reopened.close(); }
    } finally {
      await runtime.close();
      first.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
}

test('a lost file receipt leaves durable ownership with SQLite until restart closes the proposal exactly once', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-result-recovery-'));
  const dataDir = join(directory, '.data');
  const path = join(directory, 'proof.txt');
  const first = await openHarnessStore({ dataDir });
  const { sessionId } = await first.store.createSession({ cwd: directory });
  const tools = createLocalTools({ workspace: directory });
  let calls = 0;
  const runtime = createRuntime({
    store: first.store, tools,
    provider: {
      id: 'controlled-receipt-outage',
      async *stream(): AsyncIterable<ProviderEvent> {
        calls++;
        yield { type: 'turn', usage: null, message: {
          role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
          toolCalls: [{ id: 'proposal', name: 'write_file', argumentsJson: JSON.stringify({ path: 'proof.txt', content: 'saved' }) }],
        } };
      },
    },
  });
  runtime.subscribe(({ event }) => {
    if (event.type === 'approval.requested') void runtime.resolveApproval({ approvalId: event.approvalId, decision: 'approve' });
  });
  const append = first.store.appendEvent.bind(first.store);
  first.store.appendEvent = async event => {
    if (event.type === 'tool.finished') throw new Error('controlled receipt outage');
    return append(event);
  };
  try {
    const run = await runtime.submit({ sessionId, requestId: 'write', text: 'write' });
    assert.equal((await run.done).error?.code, 'STORE_FAILURE');
    assert.equal(readFileSync(path, 'utf8'), 'saved');
    assert.equal((await first.store.loadSession(sessionId)).activeRun?.runId, run.runId);
    await assert.rejects(runtime.submit({ sessionId, requestId: 'next', text: 'again' }), { code: 'SESSION_BUSY' });
    assert.equal(calls, 1);
    await runtime.close();
    first.close();

    writeFileSync(path, 'changed after shutdown');
    const restarted = await openHarnessStore({ dataDir });
    try {
      const snapshot = await restarted.store.loadSession(sessionId);
      assert.equal(snapshot.activeRun, null);
      assert.equal((await restarted.store.getRun(run.runId))?.status, 'interrupted');
      assert.deepEqual(snapshot.messages.map(message => message.role), ['user', 'assistant', 'tool']);
      const receipt = snapshot.messages.at(-1);
      assert.ok(receipt?.role === 'tool' && receipt.isError && receipt.toolCallId === 'proposal');
      assert.deepEqual((await restarted.store.recover()).closedToolCalls, []);
      assert.equal(readFileSync(path, 'utf8'), 'changed after shutdown');
    } finally { restarted.close(); }
  } finally {
    await runtime.close();
    await tools.close();
    first.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
