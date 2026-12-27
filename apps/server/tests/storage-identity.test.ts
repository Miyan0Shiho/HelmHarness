import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createDatabaseHandle } from '../src/storage/database.ts';
import { SqliteStore } from '../src/storage/sqlite-store.ts';

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hh-identity-'));
  const filePath = join(root, 'harness.sqlite');
  let store = SqliteStore.open({ filePath });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  await store.createSession({ sessionId: 'a', cwd: root });
  await store.createSession({ sessionId: 'b', cwd: root });
  const reserve = async (runId: string) => {
    const result = await store.reserveRun({ sessionId: 'a', runId, requestId: 'request-' + runId, at: 1 });
    assert.equal(result.kind, 'created');
  };
  await reserve('first');
  const restart = () => {
    store.close();
    store = SqliteStore.open({ filePath });
    return store;
  };
  return { store, reserve, restart, filePath };
}

test('journal events cannot project another session’s run into messages or approvals', async t => {
  const { store } = await setup(t);
  const base = { sessionId: 'b', runId: 'first', at: 2 };
  const before = await store.getSession('b');
  await assert.rejects(store.appendEvent({
    ...base, id: 'foreign-text', type: 'message.user', requestId: 'x', message: { role: 'user', content: 'wrong session' },
  }), { code: 'STORE_FAILURE' });
  await assert.rejects(store.appendEvent({
    ...base, id: 'foreign-approval', type: 'approval.requested', approvalId: 'approval', toolCallId: 'c', toolName: 'write_file', input: {},
  }), { code: 'STORE_FAILURE' });
  assert.deepEqual(await store.getSession('b'), before);
  assert.equal(await store.lastEventSeq('b'), 0);
  assert.deepEqual((await store.loadSession('b')).messages, []);
  assert.deepEqual(await store.listPendingApprovals(), []);
});

test('recovery does not mistake earlier user turns for accepted steering with the same request ID', async t => {
  const { store, reserve, restart } = await setup(t);
  const first = { sessionId: 'a', runId: 'first', requestId: 'reused' };
  await store.appendEvent({ ...first, type: 'message.user', id: 'one', at: 2, message: { role: 'user', content: 'old' } });
  await store.appendEvent({ type: 'run.status', id: 'done', at: 3, sessionId: 'a', runId: 'first',
    status: 'completed', reason: null, error: null, finishReason: 'stop' });
  await reserve('second');
  const second = { ...first, runId: 'second' };
  await store.appendEvent({ ...second, type: 'message.user', id: 'two', at: 4, message: { role: 'user', content: 'new' } });
  await store.appendEvent({ ...second, type: 'steering.queued', id: 'queued', at: 5, message: { role: 'user', content: 'correction' } });
  const reopened = restart();
  await reopened.recover();
  await reopened.recover();
  const history = (await reopened.loadSession('a')).messages;
  assert.deepEqual(history.map(m => m.content), ['old', 'new', 'correction']);
});

test('an early correction remains pending if a later primary prompt reused its ID', async t => {
  const { store, restart } = await setup(t);
  const identity = { sessionId: 'a', runId: 'first', requestId: 'request-first' };
  await store.appendEvent({ ...identity, type: 'steering.queued', at: 2, id: 'early',
    message: { role: 'user', content: 'correction before prompt commit' } });
  await store.appendEvent({ ...identity, type: 'message.user', at: 3, id: 'original',
    message: { role: 'user', content: 'original prompt' } });
  const recovered = restart();
  await recovered.recover();
  await recovered.recover();
  assert.deepEqual((await recovered.loadSession('a')).messages.map(m => m.content),
    ['original prompt', 'correction before prompt commit']);
  assert.equal((await recovered.listEvents({ sessionId: 'a' })).filter(e => e.event.type === 'tool.started').length, 0);
});

test('a steering envelope with inconsistent identity aborts the entire recovery transaction', async t => {
  const { store, filePath, restart } = await setup(t);
  await store.appendEvent({ sessionId: 'a', runId: 'first', requestId: 'correction',
    type: 'steering.queued', at: 2, id: 'queued', message: { role: 'user', content: 'draft' } });
  const db = createDatabaseHandle(filePath);
  try {
    db.prepare("UPDATE events SET payload_json = json_set(payload_json, '$.id', 'different') WHERE event_id = 'queued'").run();
  } finally { db.close(); }
  const recovered = restart();
  await assert.rejects(recovered.recover(), { code: 'STORE_FAILURE' });
  assert.equal((await recovered.loadSession('a')).activeRun?.runId, 'first');
  assert.deepEqual((await recovered.loadSession('b')).messages, []);
});

test('a previous receipt cannot close a repeated pending proposal after a crash', async t => {
  const { store, reserve, restart } = await setup(t);
  const propose = (runId: string, id: string) => store.appendEvent({
    type: 'message.assistant', id, at: 1, sessionId: 'a', runId, usage: null,
    message: { role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
      toolCalls: [{ id: 'reused', name: 'write_file', argumentsJson: '{}' }] },
  });
  await propose('first', 'first-proposal');
  await store.appendEvent({ sessionId: 'a', runId: 'first', type: 'tool.finished', id: 'old-receipt', at: 2,
    toolName: 'write_file', message: { role: 'tool', toolCallId: 'reused', content: 'old', isError: false } });
  await store.appendEvent({ sessionId: 'a', runId: 'first', type: 'run.status', id: 'done', at: 3,
    status: 'completed', reason: null, error: null, finishReason: 'stop' });
  await reserve('second');
  // The assistant proposal is durable before validation can write its rejection.
  await propose('second', 'second-proposal');
  const reopened = restart();
  assert.deepEqual((await reopened.recover()).closedToolCalls, ['reused']);
  assert.deepEqual((await reopened.recover()).closedToolCalls, []);
  const last = (await reopened.loadSession('a')).messages.at(-1);
  assert.ok(last?.role === 'tool' && last.isError && last.toolCallId === 'reused');
  assert.equal((await reopened.listEvents({ sessionId: 'a' })).some(e => e.event.type === 'tool.started'), false);
  await reopened.forkSession({ sourceSessionId: 'a', sessionId: 'child' });
  assert.deepEqual((await reopened.loadSession('child')).messages, (await reopened.loadSession('a')).messages);
  assert.equal((await reopened.listEvents({ sessionId: 'child' })).some(e => e.event.type === 'tool.started'), false);
});

test('a corrupt session pointer cannot import a different session’s summary during load or fork', async t => {
  const { store, filePath } = await setup(t);
  await store.appendEvent({
    type: 'compaction.completed', id: 'event-summary', at: 3, sessionId: 'a', runId: null, compactionId: 'c',
    checkpoint: { checkpointId: 'summary-a', sessionId: 'a', createdAt: 3, summary: 'private to a',
      cutIndex: 0, coveredMessages: 0, estimatedTokensBefore: 2, estimatedTokensAfter: 1 },
  });
  const db = createDatabaseHandle(filePath);
  try { db.prepare('UPDATE sessions SET latest_checkpoint_id = ? WHERE session_id = ?').run('summary-a', 'b'); }
  finally { db.close(); }
  await assert.rejects(store.loadSession('b'), { code: 'STORE_FAILURE' });
  await assert.rejects(store.forkSession({ sourceSessionId: 'b', sessionId: 'child' }), { code: 'STORE_FAILURE' });
  assert.equal(await store.getSession('child'), null);
  assert.equal((await store.loadSession('a')).checkpoint?.summary, 'private to a');
});

test('recovery closes the remaining occurrence of a rejected duplicate once, in its original order', async t => {
  const { store, restart } = await setup(t);
  const base = { sessionId: 'a', runId: 'first' };
  await store.appendEvent({ type: 'message.assistant', id: 'proposal', at: 1, ...base, usage: null,
    message: { role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
      toolCalls: ['same', 'other', 'same'].map(id => ({ id, name: 'read_file', argumentsJson: '{}' })) },
  });
  await store.appendEvent({ ...base, type: 'tool.finished', id: 'rejected', at: 2, toolName: 'read_file',
    message: { role: 'tool', toolCallId: 'same', content: 'rejected', isError: true } });
  const reopened = restart();
  assert.deepEqual((await reopened.recover()).closedToolCalls, ['other', 'same']);
  assert.deepEqual((await reopened.recover()).closedToolCalls, []);
  assert.equal((await reopened.loadSession('a')).messages.length, 4);
  await assert.rejects(reopened.forkSession({ sourceSessionId: 'a', sessionId: 'cut', messageCount: 3 }), { code: 'INVALID_INPUT' });
  await reopened.forkSession({ sourceSessionId: 'a', sessionId: 'complete' });
  assert.deepEqual((await reopened.loadSession('complete')).messages, (await reopened.loadSession('a')).messages);
});

test('only the active, uncommitted assistant prefix accompanies a session cursor', async t => {
  const { store, reserve, filePath } = await setup(t);
  const base = { sessionId: 'a', runId: 'first', at: 2 };
  const delta = (id: string, channel: 'content' | 'reasoning', text: string) =>
    store.appendEvent({ ...base, type: 'assistant.delta', id, channel, text });
  await delta('earlier', 'content', 'already committed');
  await store.appendEvent({ ...base, type: 'message.assistant', id: 'proposal', usage: null,
    message: { role: 'assistant', content: 'already committed', reasoning: '', finishReason: 'tool_calls',
      toolCalls: [{ id: 'call', name: 'read_file', argumentsJson: '{}' }] },
  });
  await store.appendEvent({ ...base, type: 'tool.finished', id: 'receipt', toolName: 'read_file',
    message: { role: 'tool', toolCallId: 'call', content: 'file', isError: false } });
  assert.equal(store.sessionProjection('a')!.partialAssistant, undefined);
  await delta('now', 'content', 'current');
  await delta('thought', 'reasoning', 'in progress');
  await delta('more', 'content', ' answer');
  // A committed delta must not be decoded again to rebuild the current prefix.
  const db = createDatabaseHandle(filePath);
  try { db.prepare('UPDATE events SET payload_json = ? WHERE event_id = ?').run('{}', 'earlier'); }
  finally { db.close(); }
  const projection = store.sessionProjection('a')!;
  assert.equal(projection.lastSeq, 6);
  assert.deepEqual(projection.partialAssistant, { runId: 'first', content: 'current answer', reasoning: 'in progress' });
  assert.deepEqual(projection.snapshot, await store.loadSession('a'));
  assert.equal(projection.snapshot.messages.length, 2);
  assert.ok(!('partialAssistant' in projection.snapshot));
  assert.equal(store.sessionProjection('b')!.partialAssistant, undefined);

  await store.appendEvent({ ...base, type: 'run.status', id: 'done', status: 'completed',
    reason: null, error: null, finishReason: 'stop' });
  assert.equal(store.sessionProjection('a')!.partialAssistant, undefined);
  await reserve('second');
  assert.equal(store.sessionProjection('a')!.partialAssistant, undefined);
});

test('session projection keeps legacy rows aligned without inventing run identities', async t => {
  const { store, filePath } = await setup(t);
  for (const id of ['one', 'two', 'three']) {
    await store.appendEvent({ id, type: 'message.user', runId: 'first', sessionId: 'a', at: 1, requestId: id,
      message: { role: 'user', content: id } });
  }
  const raw = createDatabaseHandle(filePath);
  try { raw.prepare('UPDATE messages SET event_id = ? WHERE event_id = ?').run('missing', 'two'); }
  finally { raw.close(); }
  const projection = store.sessionProjection('a')!;
  assert.deepEqual(projection.messageRunIds, ['first', null, 'first']);
  assert.deepEqual(projection.snapshot.messages.map(m => m.content), ['one', 'two', 'three']);
  assert.equal(projection.snapshot.activeRun?.runId, 'first');
  assert.equal(projection.lastSeq, 3);
  assert.deepEqual(projection.snapshot, await store.loadSession('a'));
  assert.ok(!('messageRunIds' in projection.snapshot));
});
