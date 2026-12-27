import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, test } from 'node:test';
import Database from 'better-sqlite3';
import { FileArtifactManager } from '../src/files/index.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

const item = { kind: 'paste', name: 'note.txt', dataBase64: 'YQ==' } as const;

test('batch input validation rejects malformed base64 and never publishes an earlier valid item', async () => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const manager = new FileArtifactManager({ dataDir });
  const sessionId = 's1';
  try {
    for (const dataBase64 of ['YQ==!', 'YR==', 'YQ===', 'Y=Q=']) {
      await assert.rejects(manager.uploadFiles({ cwd, sessionId, items: [item, { ...item, dataBase64 }] }),
        { code: 'FILE_CORRUPTED', status: 422 });
    }
    await assert.rejects(manager.uploadFiles({ cwd, sessionId, items: [item, { ...item, name: 'broken.pdf' }] }),
      { code: 'FILE_CORRUPTED' });
    await assert.rejects(manager.uploadFiles({ cwd, sessionId, items: [item, { kind: 'workspace_ref', path: '../outside' }] }),
      { code: 'PATH_FORBIDDEN' });
    assert.deepEqual(manager.listFiles(sessionId), []);
    assert.deepEqual(readdirSync(join(dataDir, 'uploads')), []);
    const copies = await manager.uploadFiles({ cwd, sessionId, items: [
      { ...item, dataBase64: 'YQ' },
      { ...item, dataBase64: 'data:text/plain;charset=utf-8;base64,YQ==\r\n' },
    ] });
    assert.deepEqual(copies.map(record => readFileSync(record.storedPath, 'utf8')), ['a', 'a']);
    const [long] = await manager.uploadFiles({ cwd, sessionId, items: [
      { ...item, name: '中文'.repeat(120) + '.txt', dataBase64: '-_8' },
    ] });
    assert.ok(long);
    assert.ok(Buffer.byteLength(long.originalName) <= 180);
    assert.ok(long.originalName.endsWith('.txt'));
    assert.deepEqual(readFileSync(long.storedPath), Buffer.from([251, 255]));
    await assert.rejects(manager.uploadFiles({ cwd, sessionId, items: [
      { ...item, name: '文档'.repeat(120) + '.pdf' },
    ] }), { code: 'FILE_CORRUPTED' });
  } finally {
    manager.close();
  }
});

test('a late SQLite insert failure rolls back the complete batch without removing an earlier upload', async () => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 's1';
  const manager = new FileArtifactManager({ dataDir });
  try {
    const [prior] = await manager.uploadFiles({ cwd, sessionId, items: [item] });
    assert.ok(prior);
    const db = new Database(join(dataDir, 'files.sqlite'));
    try {
      db.exec("CREATE TRIGGER controlled_failure BEFORE INSERT ON session_files WHEN NEW.original_name='second.txt' " +
        "BEGIN SELECT RAISE(ABORT, 'controlled failure'); END");
    } finally {
      db.close();
    }
    await assert.rejects(manager.uploadFiles({ cwd, sessionId, items: [item, { ...item, name: 'second.txt' }] }),
      /controlled failure/u);
    assert.deepEqual(manager.listFiles(sessionId), [prior]);
    assert.deepEqual(readdirSync(join(dataDir, 'uploads', sessionId)), [basename(prior.storedPath)]);
    assert.equal(readFileSync(prior.storedPath, 'utf8'), 'a');
  } finally {
    manager.close();
  }
});

test('a changed reference or shutdown during a pending batch cannot commit stale records or copies', async () => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const manager = new FileArtifactManager({ dataDir });
  const sessionId = 's1';
  const path = 'source.txt';
  writeFileSync(join(cwd, path), 'earlier');
  const items = [item, { kind: 'workspace_ref', path }] as const;
  try {
    const stale = manager.uploadFiles({ cwd, sessionId, items });
    writeFileSync(join(cwd, path), 'changed document');
    await assert.rejects(stale, { code: 'FILE_CHANGED' });
    const pending = manager.uploadFiles({ cwd, sessionId, items });
    manager.close();
    await assert.rejects(pending, { code: 'FILES_CLOSED' });
  } finally {
    manager.close();
  }
  const reopened = new FileArtifactManager({ dataDir });
  try {
    assert.deepEqual(reopened.listFiles(sessionId), []);
    assert.deepEqual(readdirSync(join(dataDir, 'uploads', sessionId)), []);
    assert.equal(readFileSync(join(cwd, path), 'utf8'), 'changed document');
  } finally {
    reopened.close();
  }
});
