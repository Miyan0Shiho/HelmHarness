import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createDatabaseHandle } from '../src/storage/database.ts';
import { SqliteStore } from '../src/storage/sqlite-store.ts';

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hh-fork-snapshot-'));
  const filePath = join(root, 'state.sqlite');
  const store = SqliteStore.open({ filePath });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const sessionId of ['a', 'b']) {
    await store.createSession({ sessionId, cwd: root });
    const base = { sessionId, runId: 'run-' + sessionId };
    await store.reserveRun({ ...base, requestId: sessionId, at: 1 });
    await store.appendEvent({ ...base, type: 'message.user', id: 'prompt-' + sessionId,
      message: { role: 'user', content: 'private to ' + sessionId }, at: 2 });
    await store.appendEvent({ ...base, type: 'message.assistant', id: 'propose-' + sessionId, at: 3, usage: null,
      message: { role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
        toolCalls: [{ id: 'read', name: 'read_file', argumentsJson: '{}' }] } });
    await store.appendEvent({ ...base, type: 'tool.started', id: 'start-' + sessionId, at: 4, approvalId: 'old',
      input: { path: sessionId }, toolCallId: 'read', toolName: 'read_file' });
    await store.appendEvent({ ...base, type: 'tool.finished', id: 'result-' + sessionId, at: 5, toolName: 'read_file',
      message: { role: 'tool', toolCallId: 'read', content: 'result in ' + sessionId, isError: false } });
    await store.appendEvent({ ...base, type: 'assistant.delta', id: 'stream-' + sessionId, at: 6, text: 'future', channel: 'content' });
    await store.appendEvent({ ...base, type: 'message.assistant', id: 'final-' + sessionId, at: 7, usage: null,
      message: { role: 'assistant', content: 'future', reasoning: '', finishReason: 'length', toolCalls: [] } });
    await store.appendEvent({ ...base, type: 'run.status', id: 'terminal-' + sessionId, at: 8, status: 'failed',
      reason: null, finishReason: 'length', error: { code: 'TEST', message: 'future error', details: null, status: null } });
  }
  const change = (sql: string) => {
    const db = createDatabaseHandle(filePath);
    try { assert.equal(db.prepare(sql).run().changes, 1); } finally { db.close(); }
  };
  const fork = (messageCount = 3) => store.forkSession({ sourceSessionId: 'a', sessionId: 'child', messageCount });
  const events = async () => (await store.listEvents({ sessionId: 'child' })).map(item => item.event);
  return { store, fork, change, events };
}

test('a partial fork cannot report errors or finish reasons beyond its message boundary', async t => {
  const { store, fork, events } = await setup(t);
  await fork();
  const copy = await events();
  const end = copy.at(-1);
  assert.ok(end?.type === 'run.status');
  assert.equal(end.status, 'interrupted');
  assert.equal(end.error, null);
  assert.equal(end.finishReason, null);
  assert.equal(JSON.stringify(copy).includes('future'), false);
  const start = copy.find(event => event.type === 'tool.started');
  assert.deepEqual(start?.input, { path: 'a' });
  assert.equal(start?.at, 4);
  assert.equal(start?.approvalId, null);
  assert.deepEqual((await store.loadSession('child')).messages, (await store.loadSession('a')).messages.slice(0, 3));
});

test('a complete fork preserves the actual terminal result and clears live grant identities', async t => {
  const { fork, events } = await setup(t);
  await fork(4);
  const copy = await events();
  const end = copy.at(-1);
  assert.ok(end?.type === 'run.status');
  assert.equal(end.status, 'failed');
  assert.equal(end.finishReason, 'length');
  assert.equal(end.error?.message, 'future error');
  assert.equal(copy.find(event => event.type === 'tool.started')?.approvalId, null);
  assert.equal(copy.some(event => event.type === 'assistant.delta'), false);
});

for (const [label, sql] of [
  ['foreign journal reference', "UPDATE messages SET event_id='prompt-b' WHERE event_id='prompt-a'"],
  ['mismatched message body', "UPDATE messages SET payload_json='{\"role\":\"user\",\"content\":\"unrelated\"}' WHERE event_id='prompt-a'"],
  ['inconsistent event identity', "UPDATE events SET payload_json=json_set(payload_json, '$.runId', 'run-b') WHERE event_id='prompt-a'"],
  ['missing message position', "UPDATE messages SET position=20 WHERE event_id='prompt-a'"],
] as const) {
  test('fork rejects ' + label + ' without leaving a child', async t => {
    const { store, change, fork } = await setup(t);
    change(sql);
    await assert.rejects(fork(), { code: 'STORE_FAILURE' });
    assert.equal(await store.getSession('child'), null);
    assert.equal(await store.getSessionLineage('child'), null);
  });
}

for (const id of ['stream-a', 'final-a']) {
  test('a prefix fork never decodes unselected payload ' + id, async t => {
    const { change, fork, events } = await setup(t);
    change("UPDATE events SET payload_json='invalid' WHERE event_id='" + id + "'");
    await fork();
    assert.equal((await events()).filter(event => event.type === 'tool.finished').length, 1);
  });
}

for (const outcome of ['rejected', 'started', 'succeeded'] as const) {
  test('a repeated proposal in a later run is only copyable as unexecuted rejection — ' + outcome, async t => {
    const { store, events } = await setup(t);
    const base = { sessionId: 'a', runId: 'repeat' };
    await store.reserveRun({ ...base, requestId: 'new', at: 9 });
    await store.appendEvent({ ...base, id: 'next', type: 'message.assistant', at: 10, usage: null,
      message: { role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
        toolCalls: [{ id: 'read', name: 'read_file', argumentsJson: '{}' }] } });
    if (outcome === 'started') await store.appendEvent({ ...base, type: 'tool.started', id: 'again', at: 11,
      approvalId: null, input: { path: 'second' }, toolCallId: 'read', toolName: 'read_file' });
    await store.appendEvent({ ...base, type: 'tool.finished', id: 'repeat-result', at: 12, toolName: 'read_file',
      message: { role: 'tool', toolCallId: 'read', content: 'repeated', isError: outcome !== 'succeeded' } });
    await store.appendEvent({ ...base, type: 'run.status', id: 'end', at: 13, status: 'completed',
      reason: null, finishReason: 'stop', error: null });
    const copy = store.forkSession({ sourceSessionId: 'a', sessionId: 'child' });
    if (outcome !== 'rejected') {
      await assert.rejects(copy);
      assert.equal(await store.getSession('child'), null);
      return;
    }
    await copy;
    const journal = await events();
    const starts = journal.filter(e => e.type === 'tool.started');
    assert.equal(starts.length, 1);
    assert.deepEqual(starts[0]?.input, { path: 'a' });
    const results = journal.filter(e => e.type === 'tool.finished');
    assert.equal(starts[0]?.runId, results[0]?.runId);
    assert.notEqual(starts[0]?.runId, results[1]?.runId);
    assert.deepEqual((await store.loadSession('child')).messages, (await store.loadSession('a')).messages);
  });
}

test('an empty fork does not inspect later messages or stream fragments', async t => {
  const { change, fork, events } = await setup(t);
  change("UPDATE events SET payload_json='invalid' WHERE event_id='prompt-a'");
  await fork(0);
  assert.deepEqual(await events(), []);
});
