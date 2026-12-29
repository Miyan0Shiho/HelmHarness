import assert from 'node:assert/strict';
import { linkSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { FileArtifactManager, FilesStore } from '../src/files/index.ts';
import { openDatabase } from '../src/storage/database.ts';
import { acquireInstanceLock, InstanceLockedError } from '../src/storage/instance-lock.ts';
import { assertPrivateFile, windowsDacl } from './file-permissions.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

function permissions(path: string): string | number {
  return process.platform === 'win32' ? windowsDacl(path) : statSync(path).mode & 0o777;
}

test('a fresh data directory protects inherited artifacts and still allows only one SQLite owner', () => {
  const { workspace } = createTestWorkspace();
  const before = permissions(workspace);
  const data = join(workspace, 'nested', 'app-data');
  const lock = acquireInstanceLock(data);
  try {
    assert.throws(() => acquireInstanceLock(data), InstanceLockedError);
    if (process.platform === 'win32') {
      const file = join(data, 'auxiliary');
      writeFileSync(file, 'test');
      assertPrivateFile(file, true);
      assertPrivateFile(lock.lockFile, true);
    } else {
      assert.equal(permissions(data), 0o700);
    }
    assert.ok(permissions(workspace) === before);
  } finally { lock.release(); }
});

test('the harness database and WAL files remain private across reopen without changing the caller directory', () => {
  const { workspace } = createTestWorkspace();
  const before = permissions(workspace);
  const path = join(workspace, 'harness-v2.sqlite');
  for (let i = 0; i < 2; i++) {
    const db = openDatabase(path);
    try {
      assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
      if (i === 0) db.exec("INSERT INTO sessions VALUES ('fixture','/tmp','test',1,1,NULL)");
      assert.deepEqual(db.prepare('SELECT title FROM sessions').get(), { title: 'test' });
      for (const suffix of ['', '-wal', '-shm']) assertPrivateFile(path + suffix);
      assert.ok(permissions(workspace) === before, 'the parent permissions must not change');
    } finally { db.close(); }
  }
});

test('an existing database or journal alias is refused before touching its target', () => {
  const { workspace, protectedDir } = createTestWorkspace();
  const file = join(protectedDir, 'unrelated');
  writeFileSync(file, 'must not change');
  const before = permissions(file);
  const path = join(workspace, 'harness-v2.sqlite');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    for (const alias of [linkSync, symlinkSync]) {
      alias(file, path + suffix);
      assert.throws(() => openDatabase(path), /single link/u);
      unlinkSync(path + suffix);
      const metadata = join(workspace, 'files.sqlite') + suffix;
      alias(file, metadata);
      assert.throws(() => new FilesStore(workspace), /single link/u);
      unlinkSync(metadata);
    }
  }
  assert.equal(readFileSync(file, 'utf8'), 'must not change');
  assert.ok(permissions(file) === before, 'the unrelated permissions must not change');
});

test('session file metadata, live WAL and newly uploaded bytes are private even in a pre-existing directory', async () => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const before = permissions(dataDir);
  const files = new FileArtifactManager({ dataDir });
  try {
    const [uploaded] = await files.uploadFiles({ sessionId: 's1', cwd, items: [
      { kind: 'upload', name: 'example.txt', dataBase64: Buffer.from('test').toString('base64') },
    ] });
    assert.ok(uploaded);
    for (const suffix of ['', '-wal', '-shm']) assertPrivateFile(join(dataDir, 'files.sqlite') + suffix);
    assertPrivateFile(uploaded.storedPath);
    assert.ok(permissions(dataDir) === before, 'the caller directory must retain its existing permissions');
  } finally {
    files.close();
  }
});
