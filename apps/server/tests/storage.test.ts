import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';
import { z } from 'zod';
import type {
  CompactionCheckpoint,
  FinishReason,
  RuntimeEvent,
  RunStatus,
  SerializedError,
  ToolCall,
} from '@helmharness/runtime';
import { RuntimeError } from '@helmharness/runtime';
import { createDatabaseHandle, openDatabase } from '../src/storage/database.ts';
import { InstanceLockedError, acquireInstanceLock, type InstanceOwnership } from '../src/storage/instance-lock.ts';
import { SqliteStore, openHarnessStore } from '../src/storage/sqlite-store.ts';
import { parseRuntimeEvent } from '../src/storage/schemas.ts';
import { assertPrivateFile } from './file-permissions.ts';

const directories: string[] = [];

test('journal preserves request and historical model identity without changing the message projection', async () => {
  const store = storeAt(tempDir());
  try {
    await store.createSession({ sessionId: 'metadata-session', cwd: '/tmp' });
    assert.equal(await store.lastEventSeq('metadata-session'), 0);
    await store.reserveRun({ sessionId: 'metadata-session', runId: 'metadata-run', requestId: 'durable-request', at: 1 });
    const user = await store.appendEvent(parseRuntimeEvent({
      ...userEvent('metadata-session', 'metadata-run', 'metadata-user', 2), requestId: 'durable-request',
    }));
    const assistant = await store.appendEvent(parseRuntimeEvent({
      ...assistantEvent('metadata-session', 'metadata-run', 'metadata-assistant', 3), model: 'historical-model', providerId: 'historical-provider',
    }));
    assert.equal(Reflect.get(user.event, 'requestId'), 'durable-request');
    assert.equal(Reflect.get(assistant.event, 'model'), 'historical-model');
    assert.equal(Reflect.get(assistant.event, 'providerId'), 'historical-provider');
    const reloaded = await store.listEvents({ sessionId: 'metadata-session' });
    assert.deepEqual(reloaded, [user, assistant]);
    assert.equal(await store.lastEventSeq('metadata-session'), assistant.seq);
    assert.equal((await store.loadSession('metadata-session')).messages.length, 2);
    assert.equal((await store.getSession('metadata-session'))?.title, 'hello');
  } finally { store.close(); }
});

test('persists and reloads rich tool results with fallback, blocks and structured content', async () => {
  const directory = tempDir();
  const file = join(directory, 'harness-v2.sqlite');
  const store = storeAt(directory);
  try {
    await store.createSession({ sessionId: 'rich-session', cwd: '/tmp' });
    await store.reserveRun({ sessionId: 'rich-session', runId: 'rich-run', requestId: 'rich-request', at: 1 });
    await store.appendEvent(parseRuntimeEvent({
      ...assistantEvent('rich-session', 'rich-run', 'rich-assistant', 2, [
        { id: 'call-rich', name: 'browser_screenshot', argumentsJson: '{}' },
      ]),
    }));
    const data = Buffer.alloc(40, 3).toString('base64');
    const richTool = {
      type: 'tool.finished' as const,
      id: 'rich-tool',
      at: 3,
      sessionId: 'rich-session',
      runId: 'rich-run',
      toolName: 'browser_screenshot',
      message: {
        role: 'tool' as const,
        toolCallId: 'call-rich',
        content: '[image image/png, 40 bytes]',
        isError: false,
        contentBlocks: [
          { type: 'text' as const, text: 'captured' },
          { type: 'image' as const, mimeType: 'image/png' as const, data, name: 'shot.png' },
          { type: 'resource' as const, uri: 'file:///tmp/report.txt', mimeType: 'text/plain', text: 'report' },
        ],
        structuredContent: { tabId: 7, selector: '#app' },
      },
    };
    await store.appendEvent(parseRuntimeEvent(richTool));
    const before = await store.loadSession('rich-session');
    assert.equal(before.messages.length, 2);
    assert.deepEqual(before.messages[1], richTool.message);
  } finally {
    store.close();
  }

  const reopened = SqliteStore.open({ filePath: file });
  try {
    const after = await reopened.loadSession('rich-session');
    assert.equal(after.messages.length, 2);
    const message = after.messages[1];
    assert.equal(message?.role, 'tool');
    if (message?.role !== 'tool') return;
    assert.equal(message.content, '[image image/png, 40 bytes]');
    assert.deepEqual(message.contentBlocks, [
      { type: 'text', text: 'captured' },
      { type: 'image', mimeType: 'image/png', data: Buffer.alloc(40, 3).toString('base64'), name: 'shot.png' },
      { type: 'resource', uri: 'file:///tmp/report.txt', mimeType: 'text/plain', text: 'report' },
    ]);
    assert.deepEqual(message.structuredContent, { tabId: 7, selector: '#app' });
    const events = await reopened.listEvents({ sessionId: 'rich-session' });
    assert.equal(events.length, 2);
    assert.deepEqual(events[1]?.event, {
      type: 'tool.finished',
      id: 'rich-tool',
      at: 3,
      sessionId: 'rich-session',
      runId: 'rich-run',
      toolName: 'browser_screenshot',
      message: message,
    });
  } finally {
    reopened.close();
  }
});

test('restores legacy SQLite tool history that has no rich result fields', async () => {
  const directory = tempDir();
  const file = join(directory, 'harness-v2.sqlite');
  const db = openDatabase(file);
  try {
    db.prepare(
      'INSERT INTO sessions (session_id, cwd, title, created_at, updated_at, latest_checkpoint_id) VALUES (?, ?, NULL, ?, ?, NULL)',
    ).run('legacy-session', '/tmp', 1, 1);
    db.prepare(
      'INSERT INTO messages (session_id, position, role, payload_json, event_id) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'legacy-session',
      0,
      'tool',
      JSON.stringify({ role: 'tool', toolCallId: 'call-legacy', content: 'old result', isError: false }),
      'legacy-event',
    );
    db.prepare(
      'INSERT INTO events (event_id, session_id, run_id, seq, type, at, payload_json) VALUES (?, ?, NULL, ?, ?, ?, ?)',
    ).run(
      'legacy-event',
      'legacy-session',
      1,
      'tool.finished',
      2,
      JSON.stringify({
        type: 'tool.finished',
        id: 'legacy-event',
        at: 2,
        sessionId: 'legacy-session',
        runId: 'legacy-run',
        toolName: 'shell',
        message: { role: 'tool', toolCallId: 'call-legacy', content: 'old result', isError: false },
      }),
    );
  } finally {
    db.close();
  }

  const store = SqliteStore.open({ filePath: file });
  try {
    const snapshot = await store.loadSession('legacy-session');
    assert.deepEqual(snapshot.messages, [
      { role: 'tool', toolCallId: 'call-legacy', content: 'old result', isError: false },
    ]);
    const events = await store.listEvents({ sessionId: 'legacy-session' });
    assert.equal(events.length, 1);
    const event = events[0]?.event;
    assert.equal(event?.type, 'tool.finished');
    if (event?.type !== 'tool.finished') return;
    assert.deepEqual(event.message, {
      role: 'tool', toolCallId: 'call-legacy', content: 'old result', isError: false,
    });
  } finally {
    store.close();
  }
});

function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), 'helmharness-storage-'));
  directories.push(path);
  return path;
}

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function storeAt(directory: string): SqliteStore {
  return SqliteStore.open({ filePath: join(directory, 'harness-v2.sqlite') });
}

function userEvent(sessionId: string, runId: string, id: string, at: number, content = 'hello'): Extract<RuntimeEvent, { type: 'message.user' }> {
  return { type: 'message.user', id, at, sessionId, runId, message: { role: 'user', content } };
}

function assistantEvent(
  sessionId: string,
  runId: string,
  id: string,
  at: number,
  toolCalls: readonly ToolCall[] = [],
): Extract<RuntimeEvent, { type: 'message.assistant' }> {
  return {
    type: 'message.assistant',
    id,
    at,
    sessionId,
    runId,
    message: {
      role: 'assistant',
      content: '',
      reasoning: '',
      toolCalls,
      finishReason: toolCalls.length === 0 ? 'stop' : 'tool_calls',
    },
    usage: null,
  };
}

function toolFinishedEvent(
  sessionId: string,
  runId: string,
  id: string,
  at: number,
  toolName: string,
  toolCallId: string,
  isError = false,
): Extract<RuntimeEvent, { type: 'tool.finished' }> {
  return {
    type: 'tool.finished',
    id,
    at,
    sessionId,
    runId,
    toolName,
    message: { role: 'tool', toolCallId, content: 'result', isError },
  };
}

function statusEvent(
  sessionId: string,
  runId: string,
  id: string,
  at: number,
  status: RunStatus,
  finishReason: FinishReason | null = null,
  error: SerializedError | null = null,
  reason: string | null = null,
): Extract<RuntimeEvent, { type: 'run.status' }> {
  return { type: 'run.status', id, at, sessionId, runId, status, reason, error, finishReason };
}

function approvalRequested(
  sessionId: string,
  runId: string,
  id: string,
  at: number,
  approvalId: string,
  toolCallId: string,
): Extract<RuntimeEvent, { type: 'approval.requested' }> {
  return {
    type: 'approval.requested',
    id,
    at,
    sessionId,
    runId,
    approvalId,
    toolCallId,
    toolName: 'write_file',
    input: { path: 'note.txt' },
  };
}

function approvalResolved(
  sessionId: string,
  runId: string,
  id: string,
  at: number,
  approvalId: string,
): Extract<RuntimeEvent, { type: 'approval.resolved' }> {
  return {
    type: 'approval.resolved',
    id,
    at,
    sessionId,
    runId,
    approvalId,
    decision: 'approved',
    reason: null,
  };
}

function checkpoint(sessionId: string, cutIndex: number): CompactionCheckpoint {
  return {
    checkpointId: 'ckp_1',
    sessionId,
    summary: 'summary of earlier work',
    cutIndex,
    coveredMessages: cutIndex,
    createdAt: 500,
    estimatedTokensBefore: 1000,
    estimatedTokensAfter: 100,
  };
}

async function newSession(store: SqliteStore, at = 10): Promise<{ sessionId: string; runId: string }> {
  const session = await store.createSession({ cwd: tempDir(), title: 'Test', at });
  const run = await store.reserveRun({
    runId: 'run_' + session.sessionId.slice(-8),
    sessionId: session.sessionId,
    requestId: 'req_1',
    at: at + 1,
  });
  if (run.kind !== 'created') throw new Error('expected a created run');
  return { sessionId: session.sessionId, runId: run.run.runId };
}

test('create/list/get session keeps cwd and title and validates its input', async () => {
  const directory = tempDir();
  const store = storeAt(directory);
  assertPrivateFile(join(directory, 'harness-v2.sqlite'));
  const first = await store.createSession({ cwd: directory, title: ' First ', at: 100 });
  const second = await store.createSession({ cwd: directory, title: null, at: 200 });

  assert.equal(first.cwd, resolve(directory));
  assert.equal(first.title, 'First');
  assert.equal(first.createdAt, 100);
  assert.equal(second.title, null);

  const listed = await store.listSessions();
  assert.deepEqual(listed.map(row => row.sessionId), [second.sessionId, first.sessionId]);
  assert.deepEqual((await store.listSessions({ limit: 1 })).map(row => row.sessionId), [second.sessionId]);

  assert.deepEqual(await store.getSession(first.sessionId), first);
  assert.equal(await store.getSession('ses_missing'), null);

  await assert.rejects(store.createSession({ cwd: 'relative/path' }), RuntimeError);
  await assert.rejects(store.createSession({ cwd: directory, sessionId: first.sessionId }), RuntimeError);
  await assert.rejects(store.listSessions({ limit: 0 }), RuntimeError);
  store.close();
});

test('reserveRun deduplicates requestId and allows only one active run per session', async () => {
  const directory = tempDir();
  const store = storeAt(directory);
  const session = await store.createSession({ cwd: directory, at: 100 });
  const { sessionId } = session;

  const created = await store.reserveRun({ runId: 'run_1', sessionId, requestId: 'req_1', at: 101 });
  assert.equal(created.kind, 'created');
  assert.equal(created.kind === 'created' ? created.run.status : null, 'running');

  const replay = await store.reserveRun({ runId: 'run_2', sessionId, requestId: 'req_1', at: 102 });
  assert.equal(replay.kind, 'existing');
  assert.equal(replay.kind === 'existing' ? replay.run.runId : null, 'run_1');

  const busy = await store.reserveRun({ runId: 'run_3', sessionId, requestId: 'req_2', at: 103 });
  assert.equal(busy.kind, 'busy');
  assert.equal(busy.kind === 'busy' ? busy.activeRun.runId : null, 'run_1');

  await store.appendEvent(statusEvent(sessionId, 'run_1', 'evt_1', 104, 'completed', 'stop'));
  const next = await store.reserveRun({ runId: 'run_4', sessionId, requestId: 'req_3', at: 105 });
  assert.equal(next.kind, 'created');

  const oldReplay = await store.reserveRun({ runId: 'run_5', sessionId, requestId: 'req_1', at: 106 });
  assert.equal(oldReplay.kind, 'existing');
  assert.equal(oldReplay.kind === 'existing' ? oldReplay.run.status : null, 'completed');
  assert.equal(oldReplay.kind === 'existing' ? oldReplay.run.finishReason : null, 'stop');

  const otherSession = await store.createSession({ cwd: directory, at: 107 });
  const independent = await store.reserveRun({
    runId: 'run_6', sessionId: otherSession.sessionId, requestId: 'req_1', at: 108,
  });
  assert.equal(independent.kind, 'created');
  store.close();
});

test('appendEvent projects messages, checkpoints and approvals atomically and is idempotent', async () => {
  const directory = tempDir();
  const store = storeAt(directory);
  const { sessionId, runId } = await newSession(store);

  const started = await store.appendEvent(userEvent(sessionId, runId, 'evt_1', 100));
  assert.equal(started.seq, 1);
  await store.appendEvent(assistantEvent(sessionId, runId, 'evt_2', 101, [
    { id: 'call_1', name: 'write_file', argumentsJson: '{"path":"note.txt"}' },
  ]));
  await store.appendEvent(toolFinishedEvent(sessionId, runId, 'evt_3', 102, 'write_file', 'call_1'));
  await store.appendEvent(approvalRequested(sessionId, runId, 'evt_4', 103, 'apr_1', 'call_1'));
  assert.equal((await store.listPendingApprovals(sessionId)).length, 1);
  await store.appendEvent(approvalResolved(sessionId, runId, 'evt_5', 104, 'apr_1'));
  assert.equal((await store.listPendingApprovals(sessionId)).length, 0);
  await store.appendEvent(statusEvent(sessionId, runId, 'evt_6', 105, 'completed', 'stop'));
  const compaction: Extract<RuntimeEvent, { type: 'compaction.completed' }> = {
    type: 'compaction.completed',
    id: 'evt_7',
    at: 106,
    sessionId,
    runId: null,
    compactionId: 'cmp_1',
    checkpoint: checkpoint(sessionId, 3),
  };
  await store.appendEvent(compaction);

  const snapshot = await store.loadSession(sessionId);
  assert.equal(snapshot.messages.length, 3);
  assert.equal(snapshot.checkpoint?.summary, 'summary of earlier work');
  assert.equal(snapshot.activeRun, null);
  assert.equal((await store.getRun(runId))?.status, 'completed');
  assert.equal((await store.getRun(runId))?.finishReason, 'stop');
  assert.equal((await store.getRunOutcome(runId))?.finishReason, 'stop');
  assert.deepEqual((await store.listEvents({ sessionId })).map(row => row.seq), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual((await store.listEvents({ sessionId, afterSeq: 5 })).map(row => row.seq), [6, 7]);
  assert.deepEqual((await store.listEvents({ sessionId, limit: 2 })).map(row => row.seq), [1, 2]);

  const duplicate = await store.appendEvent(userEvent(sessionId, runId, 'evt_1', 100));
  assert.equal(duplicate.seq, 1);
  assert.equal((await store.loadSession(sessionId)).messages.length, 3);

  await assert.rejects(
    store.appendEvent(userEvent(sessionId, runId, 'evt_1', 100, 'different content')),
    (error: unknown) => error instanceof RuntimeError && error.code === 'STORE_FAILURE',
  );
  await assert.rejects(
    store.appendEvent({ ...userEvent(sessionId, runId, 'evt_8', 107), unexpected: true } as RuntimeEvent),
    (error: unknown) => error instanceof RuntimeError && error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    store.appendEvent(statusEvent(sessionId, runId, 'evt_9', 108, 'running')),
    (error: unknown) => error instanceof RuntimeError && error.code === 'STORE_FAILURE',
  );
  assert.equal((await store.getRun(runId))?.status, 'completed');
  assert.equal((await store.listEvents({ sessionId })).length, 7);

  await store.appendEvent(userEvent(sessionId, runId, 'evt_10', 109, 'after compaction'));
  const after = await store.loadSession(sessionId);
  assert.equal(after.messages.length, 4);
  assert.equal(after.checkpoint?.cutIndex, 3);
  assert.equal((await store.listEvents({ sessionId })).length, 8);
  store.close();
});

test('compaction.skipped is persisted without disturbing history or recovery', async () => {
  const directory = tempDir();
  const store = storeAt(directory);
  const { sessionId, runId } = await newSession(store);
  await store.appendEvent(userEvent(sessionId, runId, 'evt_1', 100));
  await store.appendEvent({
    type: 'compaction.skipped',
    id: 'evt_2',
    at: 101,
    sessionId,
    runId: null,
    compactionId: 'cmp_skip',
    reason: 'not_enough_history',
  });

  const before = await store.loadSession(sessionId);
  assert.equal(before.messages.length, 1);
  assert.equal(before.checkpoint, null);
  const events = await store.listEvents({ sessionId });
  assert.equal(events.length, 2);
  assert.equal(events[1]?.event.type, 'compaction.skipped');

  const report = await store.recover();
  assert.deepEqual(report.interruptedRuns, [runId]);
  const after = await store.listEvents({ sessionId });
  assert.equal(after.length, 3);
  assert.equal(after[1]?.event.type, 'compaction.skipped');
  assert.equal((await store.loadSession(sessionId)).messages.length, 1);
  store.close();
});

test('recovery interrupts runs, closes missing tool results, expires approvals and stays idempotent', async () => {
  const directory = tempDir();
  const filePath = join(directory, 'harness-v2.sqlite');
  const initial = SqliteStore.open({ filePath });
  const { sessionId, runId } = await newSession(initial);
  await initial.appendEvent(userEvent(sessionId, runId, 'evt_1', 100));
  await initial.appendEvent(assistantEvent(sessionId, runId, 'evt_2', 101, [
    { id: 'call_1', name: 'write_file', argumentsJson: '{}' },
    { id: 'call_2', name: 'shell', argumentsJson: '{}' },
  ]));
  await initial.appendEvent(toolFinishedEvent(sessionId, runId, 'evt_3', 102, 'write_file', 'call_1'));
  await initial.appendEvent(approvalRequested(sessionId, runId, 'evt_4', 103, 'apr_1', 'call_2'));
  await initial.appendEvent(statusEvent(sessionId, runId, 'evt_5', 104, 'awaiting_approval'));
  initial.close();

  const reopened = SqliteStore.open({ filePath });
  const report = await reopened.recover();
  assert.deepEqual(report.interruptedRuns, [runId]);
  assert.deepEqual(report.closedToolCalls, ['call_2']);
  assert.deepEqual(report.expiredApprovals, ['apr_1']);

  const run = await reopened.getRun(runId);
  assert.equal(run?.status, 'interrupted');
  assert.equal(run?.error?.code, 'interrupted');
  const snapshot = await reopened.loadSession(sessionId);
  assert.equal(snapshot.messages.length, 4);
  const closed = snapshot.messages[3];
  assert.equal(closed?.role, 'tool');
  if (closed?.role === 'tool') {
    assert.equal(closed.toolCallId, 'call_2');
    assert.equal(closed.isError, true);
    assert.match(closed.content, /restarted/);
  }
  assert.deepEqual(await reopened.listPendingApprovals(sessionId), []);
  const events = await reopened.listEvents({ sessionId });
  assert.equal(events.length, 8);
  assert.equal(events[5]?.event.type, 'tool.finished');
  assert.equal(events[6]?.event.type, 'run.status');
  assert.equal(events[7]?.event.type, 'approval.resolved');
  assert.equal(events[6]?.event.type === 'run.status' ? events[6].event.reason : null, 'recovered_after_restart');
  assert.equal(
    events[7]?.event.type === 'approval.resolved' ? events[7].event.decision : null,
    'cancelled',
  );

  const second = await reopened.recover();
  assert.deepEqual(second, { interruptedRuns: [], closedToolCalls: [], expiredApprovals: [] });
  assert.equal((await reopened.listEvents({ sessionId })).length, 8);
  assert.equal((await reopened.loadSession(sessionId)).messages.length, 4);

  const next = await reopened.reserveRun({ runId: 'run_after', sessionId, requestId: 'req_after', at: 200 });
  assert.equal(next.kind, 'created');
  const nextEvent = await reopened.appendEvent(userEvent(sessionId, 'run_after', 'evt_after', 201));
  assert.equal(nextEvent.seq, 9);
  reopened.close();
});

test('a failed recovery rolls every projection back', async () => {
  const directory = tempDir();
  const filePath = join(directory, 'harness-v2.sqlite');
  const store = SqliteStore.open({ filePath });
  const { sessionId, runId } = await newSession(store);
  await store.appendEvent(userEvent(sessionId, runId, 'evt_1', 100));
  await store.appendEvent(assistantEvent(sessionId, runId, 'evt_2', 101, [
    { id: 'call_1', name: 'shell', argumentsJson: '{}' },
  ]));
  await store.appendEvent(approvalRequested(sessionId, runId, 'evt_3', 102, 'apr_1', 'call_1'));

  const raw = createDatabaseHandle(filePath);
  raw.exec("CREATE TRIGGER block_recovery_status BEFORE INSERT ON events WHEN NEW.type = 'run.status' AND NEW.payload_json LIKE '%recovered_after_restart%' BEGIN SELECT RAISE(ABORT, 'blocked recovery'); END");
  await assert.rejects(store.recover(), (error: unknown) => error instanceof RuntimeError && error.code === 'STORE_FAILURE');
  raw.exec('DROP TRIGGER block_recovery_status');
  raw.close();

  assert.equal((await store.getRun(runId))?.status, 'running');
  assert.equal((await store.listPendingApprovals(sessionId)).length, 1);
  assert.deepEqual((await store.listEvents({ sessionId })).map(row => row.seq), [1, 2, 3]);
  assert.equal((await store.loadSession(sessionId)).messages.length, 2);

  const report = await store.recover();
  assert.deepEqual(report.interruptedRuns, [runId]);
  assert.equal((await store.getRun(runId))?.status, 'interrupted');
  store.close();
});

test('openHarnessStore takes ownership before opening or recovering', async () => {
  const directory = tempDir();
  const legacy = join(directory, 'harness.sqlite');
  writeFileSync(legacy, 'old run database');

  const held = acquireInstanceLock(directory);
  await assert.rejects(openHarnessStore({ dataDir: directory }), InstanceLockedError);
  assert.equal(existsSync(join(directory, 'harness-v2.sqlite')), false);
  held.release();

  const opened = await openHarnessStore({ dataDir: directory });
  assert.equal(readFileSync(legacy, 'utf8'), 'old run database');
  const session = await opened.store.createSession({ cwd: directory });
  const reserved = await opened.store.reserveRun({
    runId: 'run_1', sessionId: session.sessionId, requestId: 'req_1', at: 100,
  });
  assert.equal(reserved.kind, 'created');
  opened.close();
  opened.close();

  const reopened = await openHarnessStore({ dataDir: directory });
  assert.equal((await reopened.store.getRun('run_1'))?.status, 'interrupted');
  reopened.close();

  const brokenFile = join(directory, 'legacy-unrelated.sqlite');
  const raw = createDatabaseHandle(brokenFile);
  raw.exec('CREATE TABLE old_table (id TEXT)');
  raw.close();
  await assert.rejects(
    openHarnessStore({ dataDir: directory, fileName: 'legacy-unrelated.sqlite' }),
    RuntimeError,
  );
  const ownership = acquireInstanceLock(directory);
  ownership.release();
});

test('stored JSON is validated when read back', async () => {
  const directory = tempDir();
  const filePath = join(directory, 'harness-v2.sqlite');
  const store = SqliteStore.open({ filePath });
  const { sessionId, runId } = await newSession(store);
  await store.appendEvent(userEvent(sessionId, runId, 'evt_1', 100));
  store.close();

  const raw = createDatabaseHandle(filePath);
  raw.prepare('UPDATE messages SET payload_json = ? WHERE session_id = ?').run('{"role":"user"}', sessionId);
  raw.close();

  const reopened = SqliteStore.open({ filePath });
  await assert.rejects(
    reopened.loadSession(sessionId),
    (error: unknown) => error instanceof RuntimeError && error.code === 'STORE_FAILURE',
  );
  reopened.close();
});

test('a second instance is rejected and a killed owner releases its lock', async () => {
  const directory = tempDir();
  const first = acquireInstanceLock(directory);
  assert.throws(() => acquireInstanceLock(directory), InstanceLockedError);
  first.release();
  first.release();
  const second = acquireInstanceLock(directory);
  second.release();

  const lockModule = new URL('../src/storage/instance-lock.ts', import.meta.url).href;
  const script = join(directory, 'lock-holder.ts');
  writeFileSync(script, [
    'import { acquireInstanceLock } from ' + JSON.stringify(lockModule) + ';',
    // Keep ownership reachable until the process is killed, as openHarnessStore does.
    // A discarded better-sqlite3 handle can release the OS lock during garbage collection.
    'globalThis.heldOwnership = acquireInstanceLock(process.argv[2]);',
    'globalThis.gc();',
    "console.log('locked');",
    'setInterval(() => {}, 1000);',
  ].join('\n') + '\n');
  const child = spawn(process.execPath, ['--expose-gc', script, directory], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitForLine(child, 'locked');
    assert.throws(() => acquireInstanceLock(directory), InstanceLockedError);
    const closed = waitForClose(child);
    child.kill('SIGKILL');
    await closed;
    const ownership = await acquireEventually(directory);
    ownership.release();
  } finally {
    // A startup assertion/timeout must not leave an interval process holding the lock.
    if (child.exitCode === null && child.signalCode === null) {
      const closed = waitForClose(child);
      child.kill('SIGKILL');
      await closed;
    }
  }
});

test('two processes reserve at most one active run for the same session', async () => {
  const directory = tempDir();
  const filePath = join(directory, 'harness-v2.sqlite');
  const setup = SqliteStore.open({ filePath });
  const session = await setup.createSession({ cwd: directory });
  setup.close();

  const storeModule = new URL('../src/storage/sqlite-store.ts', import.meta.url).href;
  const script = join(directory, 'reserve-child.ts');
  writeFileSync(script, [
    'import { SqliteStore } from ' + JSON.stringify(storeModule) + ';',
    'const store = SqliteStore.open({ filePath: process.argv[2] });',
    'const result = await store.reserveRun({ runId: process.argv[3], sessionId: process.argv[4], requestId: process.argv[5], at: Date.now() });',
    "console.log(JSON.stringify({ kind: result.kind }));",
    'store.close();',
  ].join('\n') + '\n');

  const children = [
    spawn(process.execPath, [script, filePath, 'run_a', session.sessionId, 'req_a'], { stdio: ['ignore', 'pipe', 'pipe'] }),
    spawn(process.execPath, [script, filePath, 'run_b', session.sessionId, 'req_b'], { stdio: ['ignore', 'pipe', 'pipe'] }),
  ];
  const results = await Promise.all(children.map(child => collectJson(child)));
  assert.deepEqual(results.map(result => result.kind).sort(), ['busy', 'created']);
});

async function waitForLine(child: ChildProcess, needle: string): Promise<void> {
  const stdout = child.stdout;
  if (stdout === null) throw new Error('child has no stdout');
  await new Promise<void>((resolvePromise, reject) => {
    let buffer = '';
    const timer = setTimeout(() => finish(new Error('timed out waiting for ' + needle)), 15_000);
    const finish = (error?: Error) => {
      clearTimeout(timer); stdout.off('data', onData); child.off('exit', onExit); child.off('error', onError);
      if (error !== undefined) reject(error); else resolvePromise();
    };
    stdout.setEncoding('utf8');
    const onData = (chunk: string) => {
      buffer += chunk;
      if (buffer.includes(needle)) finish();
    };
    const onExit = (code: number | null) => { finish(new Error('child exited early with ' + String(code))); };
    const onError = (error: Error) => { finish(error); };
    stdout.on('data', onData); child.once('exit', onExit); child.once('error', onError);
  });
}

async function waitForClose(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error('child did not exit')), 5000);
    child.once('close', () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

function collectJson(child: ChildProcess): Promise<{ kind: string }> {
  return new Promise((resolvePromise, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('child timed out'));
    }, 15_000);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error('child exited with ' + String(code) + ': ' + stderr));
        return;
      }
      try {
        resolvePromise(z.object({ kind: z.enum(['created', 'busy', 'existing']) }).strict().parse(JSON.parse(stdout.trim())));
      } catch {
        reject(new Error('child produced invalid JSON: ' + stdout));
      }
    });
  });
}

async function acquireEventually(directory: string): Promise<InstanceOwnership> {
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      return acquireInstanceLock(directory);
    } catch (error) {
      if (!(error instanceof InstanceLockedError) || Date.now() > deadline) throw error;
      await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
    }
  }
}
