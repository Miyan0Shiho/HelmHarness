import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { FileArtifactManager, FileProcessingError } from '../src/files/index.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

async function fixture(t: TestContext) {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 'one';
  const spy = t.mock.method(Database.prototype, 'pragma');
  const manager = new FileArtifactManager({ dataDir });
  t.after(() => { manager.close(); cleanupTestWorkspaces(); });
  const db = spy.mock.calls[0]?.this;
  spy.mock.restore();
  assert.ok(db instanceof Database && db.name.endsWith('files.sqlite'));
  const [record] = await manager.uploadFiles({ sessionId, cwd, items: [
    { kind: 'paste', name: 'my note.txt', dataBase64: Buffer.from('only copy').toString('base64') },
  ] });
  assert.ok(record);
  const { fileId, storedPath: path } = record;
  const remove = () => manager.deleteFile(sessionId, fileId);
  const retry = () => {
    assert.deepEqual(manager.getFile(sessionId, fileId), record);
    assert.equal(readFileSync(path, 'utf8'), 'only copy');
    assert.equal(statSync(path).nlink, 1);
    assert.deepEqual(readdirSync(dirname(path)), [basename(path)]);
    assert.equal(remove(), true);
    assert.equal(existsSync(path), false);
    assert.deepEqual(readdirSync(dirname(path)), []);
    assert.equal(manager.getFile(sessionId, fileId), null);
    assert.equal(remove(), false);
  };
  return { db, manager, sessionId, cwd, record, path, remove, retry };
}

test('a rejected metadata delete keeps even a pasted attachment intact and retryable', async t => {
  const { db, remove, retry } = await fixture(t);
  db.exec(`CREATE TEMP TRIGGER deny BEFORE DELETE ON session_files
    BEGIN SELECT RAISE(ABORT, 'simulated refusal'); END`);
  assert.throws(remove, /simulated refusal/);
  db.exec('DROP TRIGGER deny');
  db.exec('CREATE TEMP TRIGGER skip BEFORE DELETE ON session_files BEGIN SELECT RAISE(IGNORE); END');
  assert.throws(remove, /metadata was not deleted/);
  db.exec('DROP TRIGGER skip');
  retry();
});

test('a busy writer cannot leave the visible attachment pointing to absent bytes', async t => {
  const { db, remove, retry } = await fixture(t);
  db.pragma('busy_timeout = 0');
  const other = new Database(db.name);
  try {
    other.exec('BEGIN IMMEDIATE');
    assert.throws(remove, { code: 'SQLITE_BUSY' });
  } finally { other.close(); }
  retry();
});

function failCommit(db: Database.Database) {
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER late AFTER DELETE ON session_files BEGIN INSERT INTO child VALUES (1); END;
  `);
}

test('a deferred SQLite commit failure puts the original attachment back', async t => {
  const { db, path, remove, retry } = await fixture(t);
  chmodSync(path, 0o400);
  const before = statSync(path, { bigint: true });
  failCommit(db);
  assert.throws(remove, { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' });
  db.exec('DROP TRIGGER late');
  assert.equal(statSync(path, { bigint: true }).ino, before.ino);
  assert.equal(statSync(path, { bigint: true }).mode, before.mode);
  retry();
});

test('a busy attachment rolls back metadata and retains no private link', async t => {
  const { path, remove, retry } = await fixture(t);
  const unlink = fs.unlinkSync;
  const hook = t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
    if (file === path) throw Object.assign(new Error('file busy'), { code: 'EBUSY' });
    unlink(file);
  });
  syncBuiltinESMExports();
  try { assert.throws(remove, { code: 'EBUSY' }); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  retry();
});

test('a substituted file with the same length is not an authorized deletion', async t => {
  const { manager, sessionId, record, path, remove } = await fixture(t);
  unlinkSync(path);
  writeFileSync(path, 'user copy');
  assert.throws(remove, { code: 'FILE_CHANGED' });
  assert.equal(readFileSync(path, 'utf8'), 'user copy');
  assert.deepEqual(manager.getFile(sessionId, record.fileId), record);
});

test('unsupported hard links fail before removing the attachment or committing metadata', async t => {
  const { remove, retry } = await fixture(t);
  const hook = t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('unsupported'), { code: 'EOPNOTSUPP' });
  });
  syncBuiltinESMExports();
  try { assert.throws(remove, { code: 'FILE_DELETE_UNAVAILABLE' }); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  retry();
});

test('preexisting hard links are not treated as deletion backups', async t => {
  const { path, cwd, remove, retry } = await fixture(t);
  const external = join(cwd, 'external.txt');
  fs.linkSync(path, external);
  assert.throws(remove, { code: 'PATH_FORBIDDEN' });
  assert.equal(readFileSync(external, 'utf8'), 'only copy');
  unlinkSync(external);
  retry();
});

test('a concurrent replacement at rollback is preserved alongside the original', async t => {
  const { db, path, remove, manager, sessionId, record } = await fixture(t);
  failCommit(db);
  const link = fs.linkSync;
  const hook = t.mock.method(fs, 'linkSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === path) writeFileSync(path, 'user copy', { flag: 'wx' });
    link(from, to);
  });
  syncBuiltinESMExports();
  try { assert.throws(remove, { code: 'FILE_DELETE_ROLLBACK_FAILED' }); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  db.exec('DROP TRIGGER late');
  assert.throws(remove, { code: 'FILE_CHANGED' });
  assert.deepEqual(manager.getFile(sessionId, record.fileId), record);
  assert.equal(readFileSync(path, 'utf8'), 'user copy');
  const backup = readdirSync(dirname(path)).find(name => name.startsWith('.helm-delete-'));
  assert.ok(backup);
  assert.equal(readFileSync(join(dirname(path), backup), 'utf8'), 'only copy');
});

test('a busy backup after commit reports incomplete cleanup and cannot be silently swept', async t => {
  const { path, remove, manager, sessionId, record } = await fixture(t);
  const unlink = fs.unlinkSync;
  const hook = t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
    if (file !== path) throw Object.assign(new Error('backup busy'), { code: 'EBUSY' });
    unlink(file);
  });
  syncBuiltinESMExports();
  let backupName: unknown;
  try {
    assert.throws(remove, error => {
      assert.ok(error instanceof FileProcessingError);
      assert.equal(error.code, 'FILE_DELETE_CLEANUP_INCOMPLETE');
      assert.equal(error.detail?.['committed'], true);
      backupName = error.detail?.['backupName'];
      return true;
    });
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(manager.getFile(sessionId, record.fileId), null);
  assert.equal(existsSync(path), false);
  assert.throws(() => manager.deleteSession(sessionId), { code: 'PATH_FORBIDDEN' });
  assert.ok(typeof backupName === 'string' && backupName.startsWith('.helm-delete-'));
  assert.deepEqual(readdirSync(dirname(path)), [backupName]);
  assert.equal(readFileSync(join(dirname(path), backupName), 'utf8'), 'only copy');
});

test('single deletion respects session ownership, workspace references and missing bytes', async t => {
  const { cwd, manager, sessionId, record, path, remove } = await fixture(t);
  assert.equal(manager.deleteFile('someone-else', record.fileId), false);
  assert.equal(readFileSync(path, 'utf8'), 'only copy');
  const source = join(cwd, 'my work.txt');
  writeFileSync(source, 'workspace');
  const [ref] = await manager.uploadFiles({ sessionId, cwd, items: [{ kind: 'workspace_ref', path: 'my work.txt' }] });
  assert.ok(ref);
  assert.equal(manager.deleteFile(sessionId, ref.fileId), true);
  assert.equal(readFileSync(source, 'utf8'), 'workspace');
  unlinkSync(path);
  assert.equal(remove(), true);
  assert.equal(manager.getFile(sessionId, record.fileId), null);
});
