import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CheckpointManager } from '../src/checkpoints/manager.ts';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { createDatabaseHandle, HARNESS_DATABASE_FILE } from '../src/storage/database.ts';
import { openHarnessStore } from '../src/storage/index.ts';

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hh-restore-dialog-'));
  const cwd = join(root, 'work');
  const dataDir = join(root, 'data');
  mkdirSync(cwd);
  const handle = await openHarnessStore({ dataDir });
  const { store } = handle;
  const service = createHarnessService({
    store, settings: new SettingsStore({ dataDir, environment: {} }), dataDir, defaultWorkspace: cwd,
    providerFactory: () => { throw new Error('restore must not contact the provider'); },
  });
  const app = createHttpServer({ service });
  t.after(async () => {
    await app.close();
    await service.close();
    handle.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { sessionId } = await service.createSession({ cwd, title: 'original' });
  const run = { sessionId, runId: 'run' };
  await store.reserveRun({ ...run, requestId: 'req', at: 1 });
  await store.appendEvent({ ...run, type: 'message.user', id: 'prompt', requestId: 'req', at: 2,
    message: { role: 'user', content: 'edit file' } });
  await store.appendEvent({ ...run, type: 'message.assistant', id: 'proposal', at: 3, usage: null,
    message: { role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
      toolCalls: [{ id: 'tool', name: 'write_file', argumentsJson: '{}' }] } });
  const path = join(cwd, 'file.txt');
  writeFileSync(path, 'my original');
  const manager = service.checkpoints;
  assert.ok(manager instanceof CheckpointManager);
  const snapshots = manager.captureBefore({ cwd, paths: ['file.txt'] });
  writeFileSync(path, 'new version');
  manager.recordAfter({ ...run, cwd, toolCallId: 'tool', toolName: 'write_file', snapshots });
  await store.appendEvent({ ...run, type: 'tool.finished', id: 'receipt', at: 4, toolName: 'write_file',
    message: { role: 'tool', toolCallId: 'tool', content: 'ok', isError: false } });
  await store.appendEvent({ ...run, type: 'run.status', id: 'done', at: 5, status: 'completed',
    reason: null, error: null, finishReason: 'stop' });
  const checkpointId = manager.listCheckpoints(sessionId, cwd)[0]!.checkpointId;
  const notifications: string[] = [];
  service.subscribe(n => { if (n.kind === 'session-created') notifications.push(n.session.sessionId); });
  const restore = (options: Record<string, unknown>) => app.inject({
    method: 'POST', url: '/api/sessions/' + sessionId + '/checkpoints/' + checkpointId + '/restore',
    payload: { scope: 'stage', rewindConversation: true, ...options },
  });
  const state = async () => ({
    text: readFileSync(path, 'utf8'),
    records: await store.listSessions(),
    profiles: readdirSync(join(dataDir, 'workflow-profiles')).sort(),
    checkpoints: manager.listCheckpoints(sessionId, cwd),
    notified: [...notifications],
  });
  return { restore, state, dataDir, store, sessionId, service, path, notifications };
}

test('delayed restore cannot apply activity added after confirmation, even with force', async t => {
  const { restore, state, sessionId, store, service } = await setup(t);
  const expectedLastSeq = (await service.getSession({ sessionId })).lastSeq;
  await store.reserveRun({ sessionId, requestId: 'later', runId: 'later', at: 6 });
  await store.appendEvent({ sessionId, runId: 'later', id: 'late-prompt', type: 'message.user', at: 7,
    message: { role: 'user', content: 'another task' } });
  await store.appendEvent({ sessionId, runId: 'later', id: 'late-status', type: 'run.status', at: 8,
    status: 'completed', reason: null, error: null, finishReason: 'stop' });
  const before = await state();
  for (const options of [{ messageCount: 0 }, { rewindConversation: false }]) {
    const result = await restore({ ...options, expectedLastSeq, force: true });
    assert.equal(result.statusCode, 409, result.body);
    assert.equal(result.json().error.code, 'CHECKPOINT_HISTORY_CHANGED');
    assert.deepEqual(await state(), before);
  }
  const current = (await service.getSession({ sessionId })).lastSeq;
  const noHistoryRead = t.mock.method(store, 'loadSession', () => { throw new Error('do not read full history here'); });
  const result = await restore({ expectedLastSeq: current, messageCount: 0 });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(noHistoryRead.mock.callCount(), 0);
  assert.equal((await state()).text, 'my original');
});

test('file restore checks its own displayed cursor before replacing the file', async t => {
  const { restore, state, sessionId, store } = await setup(t);
  const current = await store.lastEventSeq(sessionId);
  const options = { scope: 'file', path: 'file.txt', rewindConversation: undefined };
  const before = await state();
  assert.equal((await restore({ ...options, expectedLastSeq: -1 })).statusCode, 400);
  assert.equal((await restore({ ...options, expectedLastSeq: current - 1 })).statusCode, 409);
  assert.deepEqual(await state(), before);
  const result = await restore({ ...options, expectedLastSeq: current });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal((await state()).text, 'my original');
});

test('force cannot authorize bytes that changed after the preview or the first conflict', async t => {
  const { restore, state, path, sessionId, store } = await setup(t);
  const expectedLastSeq = await store.lastEventSeq(sessionId);
  const versions = async () => (await state()).checkpoints[0]!.files.map(({ relPath, currentSha256 }) => ({
    relPath, currentSha256,
  }));
  const options = { expectedLastSeq, messageCount: 0 };
  const initial = await versions();
  writeFileSync(path, '\uFEFFfirst external edit\r\n');
  const atConflict = await versions();
  const first = await restore({ ...options, expectedFiles: atConflict });
  assert.equal(first.statusCode, 409, first.body);
  assert.equal(first.json().error.code, 'CHECKPOINT_CONFLICT');

  writeFileSync(path, 'second external edit');
  const before = await state();
  for (const expectedFiles of [initial, atConflict, [], [...atConflict, ...atConflict],
    [{ relPath: 'different', currentSha256: null }], [{ relPath: 'file.txt', currentSha256: null }]]) {
    const result = await restore({ ...options, expectedFiles, force: true });
    assert.equal(result.statusCode, 409, result.body);
    assert.equal(result.json().error.code, 'CHECKPOINT_FILES_CHANGED');
    assert.deepEqual(await state(), before, 'no branch or file change on stale force');
  }
  const fresh = await restore({ ...options, expectedFiles: await versions(), force: true });
  assert.equal(fresh.statusCode, 200, fresh.body);
  assert.equal((await state()).text, 'my original');
  assert.equal((await state()).records.length, 2);
});

test('single-file restore validates exact preview bytes and rejects partial or extra payloads', async t => {
  const { restore, state, path } = await setup(t);
  const options = { scope: 'file', path: 'file.txt', rewindConversation: undefined, force: true };
  const shown = (await state()).checkpoints[0]!.files[0]!;
  const file = { relPath: shown.relPath, currentSha256: shown.currentSha256 };
  const before = await state();
  for (const expectedFiles of [null, [file.relPath], [{ relPath: 'file.txt' }],
    [{ ...file, currentSha256: 'invalid' }], [{ ...file, extra: true }]]) {
    assert.equal((await restore({ ...options, expectedFiles })).statusCode, 400);
  }
  for (const expectedFiles of [[file, file], [file, { ...file, relPath: 'other' }]]) {
    const result = await restore({ ...options, expectedFiles });
    assert.equal(result.statusCode, 409, result.body);
    assert.equal(result.json().error.code, 'CHECKPOINT_FILES_CHANGED');
  }
  assert.deepEqual(await state(), before);
  writeFileSync(path, 'replacement');
  const stale = await restore({ ...options, expectedFiles: [file] });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error.code, 'CHECKPOINT_FILES_CHANGED');
  assert.equal((await state()).text, 'replacement');
  const currentSha256 = (await state()).checkpoints[0]!.files[0]!.currentSha256;
  assert.equal((await restore({ ...options, expectedFiles: [{ ...file, currentSha256 }] })).statusCode, 200);
  assert.equal((await state()).text, 'my original');
});

for (const messageCount of [undefined, 2, 100]) {
  test('invalid combined rewind leaves all files and session state intact at boundary ' + String(messageCount), async t => {
    const { restore, state } = await setup(t);
    const before = await state();
    const result = await restore({ messageCount });
    assert.equal(result.statusCode, 400, result.body);
    assert.deepEqual(await state(), before);
  });
}

test('failure while creating rewind lineage never publishes or applies a file restore', async t => {
  const { restore, state, dataDir } = await setup(t);
  const db = createDatabaseHandle(join(dataDir, HARNESS_DATABASE_FILE));
  try {
    db.exec("CREATE TRIGGER fail_fork BEFORE INSERT ON session_lineage BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  } finally { db.close(); }
  const before = await state();
  const response = await restore({ messageCount: 0 });
  assert.equal(response.statusCode, 500);
  assert.deepEqual(await state(), before);
});

test('combined rewind exposes exactly one branch only after conflict-free file restoration', async t => {
  const { restore, state, sessionId, store, service, path, notifications } = await setup(t);
  await service.updatePermissions({ sessionId, mode: 'plan' });
  writeFileSync(path, 'external edit');
  const before = await state();
  const conflict = await restore({ messageCount: 0 });
  assert.equal(conflict.statusCode, 409);
  assert.deepEqual(await state(), before);
  const result = await restore({ messageCount: 0, force: true });
  assert.equal(result.statusCode, 200, result.body);
  const fork = result.json<{ rewoundSession: { sessionId: string } }>().rewoundSession;
  assert.deepEqual(notifications, [fork.sessionId]);
  assert.equal((await service.getPermissions({ sessionId: fork.sessionId })).mode, 'plan');
  assert.equal((await store.loadSession(fork.sessionId)).messages.length, 0);
  assert.equal((await store.loadSession(sessionId)).messages.length, 3);
  assert.equal((await state()).text, 'my original');
  assert.equal((await state()).records.length, 2);
});

test('busy sources reject both plain and combined restore without side effects', async t => {
  const { restore, state, sessionId, store } = await setup(t);
  await store.reserveRun({ sessionId, requestId: 'later', runId: 'busy', at: 6 });
  const before = await state();
  for (const options of [{ messageCount: 0 }, { rewindConversation: false }]) {
    const response = await restore(options);
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.code, 'SESSION_BUSY');
    assert.deepEqual(await state(), before);
  }
});

test('a failed checkpoint commit undoes the provisional conversation branch and file effects', async t => {
  const { restore, state, dataDir } = await setup(t);
  const db = createDatabaseHandle(join(dataDir, 'checkpoints.sqlite'));
  try {
    db.exec("CREATE TRIGGER fail_tracking BEFORE INSERT ON tracked_hashes BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  } finally { db.close(); }
  const before = await state();
  const response = await restore({ messageCount: 0 });
  assert.equal(response.statusCode, 500);
  assert.deepEqual(await state(), before);
});

test('deleting a successfully published branch removes only its own workflow profile', async t => {
  const { restore, state, sessionId, service } = await setup(t);
  const result = await restore({ messageCount: 0 });
  assert.equal(result.statusCode, 200);
  const child = result.json().rewoundSession.sessionId as string;
  assert.equal((await state()).profiles.length, 1);
  await service.deleteSession({ sessionId: child });
  assert.deepEqual((await state()).profiles, []);
  assert.equal((await service.getSession({ sessionId })).messages.length, 3);
});
