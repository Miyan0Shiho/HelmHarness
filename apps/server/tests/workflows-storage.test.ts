import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { RuntimeEvent, HistoryMessage } from '@helmharness/runtime';
import { SqliteStore } from '../src/storage/sqlite-store.ts';
import { createDatabaseHandle, openDatabase } from '../src/storage/database.ts';

const directories: string[] = [];
function directory(): string { const path = mkdtempSync(join(tmpdir(), 'helm-fork-')); directories.push(path); return path; }
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
const history: HistoryMessage[] = [
  { role: 'user', content: 'inspect' },
  { role: 'assistant', content: '', reasoning: 'reason', toolCalls: [{ id: 'read-one', name: 'read_file', argumentsJson: '{"path":"a.txt"}' }], finishReason: 'tool_calls' },
  { role: 'tool', toolCallId: 'read-one', content: 'original', isError: false },
  { role: 'assistant', content: 'done', reasoning: '', toolCalls: [], finishReason: 'stop' },
];
async function populate(store: SqliteStore, completed = true): Promise<void> {
  await store.createSession({ sessionId: 'source', cwd: '/tmp', title: 'source' });
  await store.reserveRun({ sessionId: 'source', runId: 'run', requestId: 'request', at: 1 });
  for (const [index, message] of history.entries()) {
    const base = { sessionId: 'source', runId: 'run', id: 'event-' + index, at: index + 2 };
    let event: RuntimeEvent;
    if (message.role === 'user') event = { ...base, type: 'message.user', requestId: 'request', message };
    else if (message.role === 'assistant') event = { ...base, type: 'message.assistant', message, model: 'test-model', providerId: 'test-provider', usage: null };
    else event = { ...base, type: 'tool.finished', toolName: 'read_file', message };
    await store.appendEvent(event);
  }
  if (completed) await store.appendEvent({ type: 'run.status', sessionId: 'source', runId: 'run', id: 'terminal', at: 10,
    status: 'completed', reason: null, error: null, finishReason: 'stop' });
  await store.appendEvent({ type: 'compaction.completed', sessionId: 'source', runId: null, id: 'checkpoint-event', at: 11,
    compactionId: 'compaction', checkpoint: { checkpointId: 'checkpoint', sessionId: 'source', summary: 'summary', cutIndex: 3,
      coveredMessages: 3, createdAt: 11, estimatedTokensBefore: 200, estimatedTokensAfter: 50 } });
}

test('fork copies closed durable history, metadata and checkpoint with new identities across restart', async () => {
  const filePath = join(directory(), 'state.sqlite');
  let store = SqliteStore.open({ filePath });
  await populate(store);
  const forkCwd = directory();
  const record = await store.forkSession({ sourceSessionId: 'source', sessionId: 'fork', cwd: forkCwd });
  assert.equal(record.cwd, forkCwd);
  const snapshot = await store.loadSession('fork');
  assert.deepEqual(snapshot.messages, history);
  assert.equal(snapshot.activeRun, null);
  assert.equal(snapshot.checkpoint?.summary, 'summary');
  assert.equal(snapshot.checkpoint?.sessionId, 'fork');
  assert.notEqual(snapshot.checkpoint?.checkpointId, 'checkpoint');
  assert.deepEqual(await store.listPendingApprovals('fork'), []);
  const events = await store.listEvents({ sessionId: 'fork' });
  const view = store.sessionProjection('fork')!;
  assert.equal(view.lastSeq, events.at(-1)?.seq);
  assert.deepEqual(view.snapshot, snapshot);
  assert.deepEqual(view.messageRunIds, events
    .filter(({ event }) => ['message.user', 'message.assistant', 'tool.finished'].includes(event.type))
    .map(({ event }) => event.runId));
  assert.ok(view.messageRunIds.every(id => id !== null && id !== 'run'));
  assert.deepEqual(store.sessionProjection('source')!.messageRunIds, history.map(() => 'run'));
  assert.equal(store.sessionProjection('absent'), null);
  const original = new Set((await store.listEvents({ sessionId: 'source' })).map(item => item.event.id));
  assert.equal(events.some(item => original.has(item.event.id)), false);
  assert.equal(events.find(item => item.event.type === 'message.assistant')?.event.type, 'message.assistant');
  store.close();
  store = SqliteStore.open({ filePath });
  assert.equal((await store.getSession('fork'))?.cwd, forkCwd);
  assert.deepEqual((await store.loadSession('fork')).messages, history);
  assert.equal((await store.getSessionLineage('fork'))?.sourceMessageCount, 4);
  const next = await store.reserveRun({ sessionId: 'fork', runId: 'next', requestId: 'next', at: 20 });
  assert.equal(next.kind, 'created');
  assert.deepEqual((await store.loadSession('source')).messages, history);
  store.close();
});

test('fork rejects active source and split tool boundaries atomically, and drops checkpoints newer than cut', async () => {
  const store = SqliteStore.open({ filePath: join(directory(), 'state.sqlite') });
  try {
    await populate(store, false);
    await assert.rejects(store.forkSession({ sourceSessionId: 'source', sessionId: 'busy' }), /Pause or finish/u);
    assert.equal(await store.getSession('busy'), null);
    await store.appendEvent({ type: 'run.status', sessionId: 'source', runId: 'run', id: 'terminal', at: 12,
      status: 'completed', reason: null, error: null, finishReason: 'stop' });
    await assert.rejects(store.forkSession({ sourceSessionId: 'source', sessionId: 'split', messageCount: 2 }), /splits a tool/u);
    assert.equal(await store.getSession('split'), null);
    await store.forkSession({ sourceSessionId: 'source', sessionId: 'early', messageCount: 1 });
    assert.equal((await store.loadSession('early')).checkpoint, null);
    assert.equal((await store.loadSession('early')).messages.length, 1);
    assert.equal((await store.listEvents({ sessionId: 'early' })).at(-1)?.event.type, 'run.status');
    await assert.rejects(store.forkSession({ sourceSessionId: 'source', sessionId: 'source' }));
    assert.deepEqual((await store.loadSession('source')).messages, history);
  } finally { store.close(); }
});

test('schema v1 migration preserves existing sessions and messages', async () => {
  const filePath = join(directory(), 'state.sqlite');
  const db = openDatabase(filePath);
  db.exec("INSERT INTO sessions VALUES ('legacy','/tmp','old',1,1,NULL)");
  db.exec('DROP TABLE session_lineage');
  db.pragma('user_version = 1');
  db.close();
  const store = SqliteStore.open({ filePath });
  try {
    assert.equal((await store.getSession('legacy'))?.title, 'old');
    await store.forkSession({ sourceSessionId: 'legacy', sessionId: 'new' });
    assert.equal((await store.getSessionLineage('new'))?.sourceSessionId, 'legacy');
  } finally { store.close(); }
  const reopened = createDatabaseHandle(filePath);
  assert.equal(reopened.pragma('user_version', { simple: true }), 2);
  reopened.close();
});

test('restart recovery closes pending tool groups then durably applies queued steering once without execution', async () => {
  const filePath = join(directory(), 'state.sqlite');
  let store = SqliteStore.open({ filePath });
  await store.createSession({ sessionId: 'source', cwd: '/tmp' });
  await store.reserveRun({ sessionId: 'source', runId: 'active', requestId: 'request', at: 1 });
  await store.appendEvent({ type: 'message.assistant', sessionId: 'source', runId: 'active', id: 'call', at: 2,
    message: { role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id: 'pending', name: 'write_file', argumentsJson: '{}' }] }, usage: null });
  for (const [index, text] of ['change direction', 'preserve existing files'].entries()) {
    await store.appendEvent({ type: 'steering.queued', sessionId: 'source', runId: 'active', id: 'queue-' + index, at: 3 + index,
      requestId: 'steer-' + index, message: { role: 'user', content: text } });
  }
  store.close();
  store = SqliteStore.open({ filePath });
  await store.recover();
  const snapshot = await store.loadSession('source');
  assert.equal(snapshot.activeRun, null);
  assert.deepEqual(snapshot.messages.map(message => message.role), ['assistant', 'tool', 'user', 'user']);
  assert.equal(snapshot.messages[2]?.content, 'change direction');
  assert.equal(snapshot.messages[3]?.content, 'preserve existing files');
  await store.recover();
  assert.equal((await store.loadSession('source')).messages.length, 4);
  assert.equal((await store.listEvents({ sessionId: 'source' })).some(item => item.event.type === 'tool.started'), false);
  store.close();
});
