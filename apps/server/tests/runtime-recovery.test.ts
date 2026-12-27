import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRuntime, type ProviderEvent } from '@helmharness/runtime';
import { openHarnessStore } from '../src/storage/index.ts';
import { createLocalTools } from '../src/tools/index.ts';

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
