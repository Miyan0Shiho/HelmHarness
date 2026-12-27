import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CheckpointManager } from '../src/checkpoints/manager.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { createDatabaseHandle, HARNESS_DATABASE_FILE } from '../src/storage/database.ts';
import { openHarnessStore } from '../src/storage/index.ts';

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hh-remove-session-'));
  const cwd = join(root, 'workspace'), dataDir = join(root, 'data');
  mkdirSync(cwd);
  const start = async () => {
    const db = await openHarnessStore({ dataDir });
    const service = createHarnessService({
      store: db.store, dataDir, defaultWorkspace: cwd, settings: new SettingsStore({ dataDir, environment: {} }),
      providerFactory: () => { throw new Error('unexpected model request'); },
    });
    return { service, store: db.store, async close() { await service.close(); db.close(); } };
  };
  let current = await start();
  t.after(async () => { await current.close(); rmSync(root, { recursive: true, force: true }); });
  const restart = async () => { await current.close(); current = await start(); return current; };
  const { store, service } = current;
  const { sessionId } = await service.createSession({});
  const policy = await service.updatePermissions({ sessionId, mode: 'plan',
    addRule: { scope: 'session', effect: 'deny', tool: 'write_file' } });
  const checkpoint = service.checkpoints;
  assert.ok(checkpoint instanceof CheckpointManager);
  const path = join(cwd, 'user.txt');
  writeFileSync(path, 'old');
  const snapshots = checkpoint.captureBefore({ cwd, paths: ['user.txt'] });
  writeFileSync(path, 'current');
  checkpoint.recordAfter({ sessionId, runId: 'run', cwd, toolCallId: 'edit', toolName: 'write_file', snapshots });
  const [file] = await service.files.uploadFiles({ sessionId, cwd,
    items: [{ kind: 'upload', name: 'test.txt', dataBase64: Buffer.from('test').toString('base64') }] });
  assert.ok(file);
  const observed: string[] = [];
  service.subscribe(note => { if (note.kind === 'session-deleted') observed.push(note.sessionId); });
  const checkpoints = () => service.checkpoints.listCheckpoints(sessionId, cwd);
  assert.equal(checkpoints().length, 1);
  const change = (sql: string) => {
    const db = createDatabaseHandle(join(dataDir, HARNESS_DATABASE_FILE));
    try { db.exec(sql); } finally { db.close(); }
  };
  return { service, store, restart, sessionId, policy, cwd, path, file, change, checkpoints, observed };
}

test('a rejected session delete retains the live policy, files, checkpoints and session', async t => {
  const { service, store, sessionId, change, policy, path, file, checkpoints, observed } = await setup(t);
  const entries = checkpoints();
  change("CREATE TRIGGER retained BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  await assert.rejects(service.deleteSession({ sessionId }));
  assert.ok(await store.getSession(sessionId));
  assert.deepEqual(await service.getPermissions({ sessionId }), policy);
  assert.deepEqual(checkpoints(), entries);
  assert.deepEqual(observed, []);
  assert.equal(readFileSync(file.storedPath, 'utf8'), 'test');
  assert.equal(readFileSync(path, 'utf8'), 'current');
  change('DROP TRIGGER retained');
  await service.deleteSession({ sessionId });
  assert.deepEqual(observed, [sessionId]);
  assert.equal(existsSync(file.storedPath), false);
  assert.equal(readFileSync(path, 'utf8'), 'current');
  assert.deepEqual(checkpoints(), []);
  assert.deepEqual(store.pendingSessionCleanups(), []);
});

test('an unknown upload neighbor blocks cleanup across restart until preserved separately', async t => {
  const { service, sessionId, restart, file, observed, path } = await setup(t);
  const neighbor = join(file.storedPath, '..', 'not-managed.txt');
  writeFileSync(neighbor, 'private');
  await assert.rejects(service.deleteSession({ sessionId }), { code: 'SESSION_CLEANUP_INCOMPLETE' });
  const after = await restart();
  assert.deepEqual(after.store.pendingSessionCleanups(), [sessionId]);
  assert.equal(readFileSync(neighbor, 'utf8'), 'private');
  assert.equal(readFileSync(file.storedPath, 'utf8'), 'test');
  rmSync(neighbor);
  await after.service.deleteSession({ sessionId });
  assert.deepEqual(after.store.pendingSessionCleanups(), []);
  assert.deepEqual(observed, [sessionId]);
  assert.equal(existsSync(file.storedPath), false);
  assert.equal(readFileSync(path, 'utf8'), 'current');
});

for (const mode of ['retry', 'restart']) {
  test('post-commit cleanup failure remains visible and can finish on ' + mode, async t => {
    const { service, store, sessionId, restart, path, cwd, file, observed } = await setup(t);
    const guard = t.mock.method(service.checkpoints, 'deleteSession', () => { throw new Error('temporary busy'); });
    await assert.rejects(service.deleteSession({ sessionId }), { code: 'SESSION_CLEANUP_INCOMPLETE' });
    assert.equal(await store.getSession(sessionId), null);
    assert.deepEqual(store.pendingSessionCleanups(), [sessionId]);
    assert.deepEqual(observed, [sessionId]);
    assert.equal(existsSync(file.storedPath), false);
    assert.equal(readFileSync(path, 'utf8'), 'current');
    await assert.rejects(store.createSession({ sessionId, cwd }), { code: 'SESSION_BUSY' });
    guard.mock.restore();
    const after = mode === 'restart' ? await restart() : { service, store };
    if (mode === 'retry') await service.deleteSession({ sessionId });
    assert.deepEqual(after.store.pendingSessionCleanups(), []);
    assert.equal(after.service.checkpoints.listCheckpoints(sessionId, cwd).length, 0);
    assert.deepEqual(observed, [sessionId]);
    await assert.rejects(after.service.deleteSession({ sessionId }), { code: 'SESSION_NOT_FOUND' });
  });
}
