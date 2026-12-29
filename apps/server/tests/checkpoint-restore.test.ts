import assert from 'node:assert/strict';
import fs, {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { CheckpointError, CheckpointManager, CheckpointStore } from '../src/checkpoints/index.ts';

function scenario(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hh-stage-fault-'));
  const dataDir = join(root, 'data');
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const manager = new CheckpointManager({ dataDir });
  const db = new Database(join(dataDir, 'checkpoints.sqlite'));
  t.after(() => {
    db.close();
    manager.close();
    rmSync(root, { recursive: true, force: true });
  });
  const sessionId = 'one';
  const edit = (runId: string, path: string, value: string | null) => {
    const snapshots = manager.captureBefore({ cwd, paths: [path] });
    if (value === null) unlinkSync(join(cwd, path));
    else writeFileSync(join(cwd, path), value);
    manager.recordAfter({ cwd, sessionId, runId, toolCallId: runId, toolName: 'write_file', snapshots });
  };
  // Cross-stage restore must cover a creation, a deletion and a replacement.
  writeFileSync(join(cwd, 'deleted'), 'before deletion');
  writeFileSync(join(cwd, 'edited'), 'before edit');
  edit('r1', 'created', 'new file');
  edit('r2', 'deleted', null);
  edit('r3', 'edited', 'modified');
  const list = () => manager.listCheckpoints(sessionId, cwd);
  const [first, , last] = list();
  const blob = join(dataDir, 'checkpoints', 'blobs', last!.files[0]!.beforeSha256!);
  const restore = (force = false) => manager.restore({
    cwd, sessionId, scope: 'stage', checkpointId: first!.checkpointId, force,
  });
  const state = () => ({
    entries: readdirSync(cwd).sort().map(name => [name, readFileSync(join(cwd, name), 'utf8')]),
    history: db.prepare('SELECT * FROM tracked_hashes ORDER BY rowid').all(),
    views: list(),
  });
  return { db, cwd, blob, restore, state, list, edit, manager };
}

/** Inject a real exclusive creation between the last check and the kernel
 * operation. Exercise the same boundary for rename and exclusive publication. */
function concurrentCreation(t: TestContext, target: string, restore: () => unknown): CheckpointError {
  const rename = fs.renameSync;
  const link = fs.linkSync;
  let attempts = 0;
  const compete = (destination: fs.PathLike) => {
    if (destination !== target) return;
    attempts++;
    writeFileSync(target, 'independent user creation', { flag: 'wx' });
  };
  const moveHook = t.mock.method(fs, 'renameSync', (source: fs.PathLike, destination: fs.PathLike) => {
    compete(destination);
    rename(source, destination);
  });
  const linkHook = t.mock.method(fs, 'linkSync', (source: fs.PathLike, destination: fs.PathLike) => {
    compete(destination);
    link(source, destination);
  });
  syncBuiltinESMExports();
  let error: unknown;
  try { restore(); } catch (cause) { error = cause; }
  finally {
    moveHook.mock.restore();
    linkHook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(attempts, 1);
  assert.equal(readFileSync(target, 'utf8'), 'independent user creation');
  assert.ok(error instanceof CheckpointError);
  return error;
}

test('a file created at the last instant wins over a forced restore and the rest of the stage rolls back', t => {
  const { cwd, state, restore } = scenario(t);
  const before = state();
  const target = join(realpathSync(cwd), 'deleted');
  const error = concurrentCreation(t, target, () => restore(true));
  assert.equal(error.code, 'CHECKPOINT_CONFLICT');
  assert.equal(error.status, 409);
  assert.deepEqual(state().entries, [
    ['created', 'new file'], ['deleted', 'independent user creation'], ['edited', 'modified'],
  ]);
  assert.deepEqual(state().history, before.history);
});

test('a concurrent creation during compensation keeps both the user file and recoverable backup', t => {
  const { cwd, db, state, restore } = scenario(t);
  const before = state();
  db.exec(`CREATE TRIGGER fail_restore BEFORE INSERT ON tracked_hashes
    BEGIN SELECT RAISE(ABORT, 'tracking failure'); END`);
  const target = join(realpathSync(cwd), 'created');
  const error = concurrentCreation(t, target, restore);
  assert.equal(error.code, 'CHECKPOINT_ROLLBACK_FAILED');
  assert.equal(error.status, 500);
  const dirs = readdirSync(cwd).filter(name => name.startsWith('.helm-restore-'));
  assert.equal(dirs.length, 1);
  assert.ok(error.message.includes('created (' + dirs[0]! + ')'));
  assert.equal(readFileSync(join(cwd, dirs[0]!, 'original'), 'utf8'), 'new file');
  assert.equal(readFileSync(join(cwd, 'edited'), 'utf8'), 'modified');
  assert.equal(existsSync(join(cwd, 'deleted')), false);
  assert.deepEqual(db.prepare('SELECT * FROM tracked_hashes ORDER BY rowid').all(), before.history);
});

test('recreating a missing read-only file preserves its mode and removes the staging link', t => {
  const { cwd, edit, manager, list } = scenario(t);
  const target = join(cwd, 'readonly');
  writeFileSync(target, 'read-only snapshot');
  fs.chmodSync(target, 0o500);
  const mode = fs.statSync(target).mode;
  edit('r4', 'readonly', null);
  manager.restore({ sessionId: 'one', cwd, checkpointId: list().at(-1)!.checkpointId, scope: 'stage' });
  assert.equal(readFileSync(target, 'utf8'), 'read-only snapshot');
  assert.equal(fs.statSync(target).mode, mode);
  assert.equal(fs.statSync(target).nlink, 1);
  assert.deepEqual(readdirSync(cwd).sort(), ['created', 'edited', 'readonly']);
});

test('lack of hard links cannot strand earlier files in an uncompensatable restore', t => {
  const { state, restore } = scenario(t);
  const original = state();
  const hook = t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('hard links not supported'), { code: 'EOPNOTSUPP' });
  });
  syncBuiltinESMExports();
  try { assert.throws(restore, { code: 'EOPNOTSUPP' }); }
  finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(state(), original);
});

for (const fault of ['missing', 'corrupt', 'no reference'] as const) {
  test('stage restore rejects snapshot fault (' + fault + ') before changing earlier files, even with force', t => {
    const { db, cwd, blob, restore, state } = scenario(t);
    if (fault === 'missing') unlinkSync(blob);
    if (fault === 'corrupt') writeFileSync(blob, 'incorrect bytes');
    if (fault === 'no reference') db.prepare('UPDATE file_checkpoints SET before_sha256 = NULL WHERE run_id = ?').run('r3');
    writeFileSync(join(cwd, 'created'), 'external edit');
    const original = state();
    assert.throws(() => restore(true), { code: fault === 'missing' ? 'CHECKPOINT_BLOB_MISSING' : 'CHECKPOINT_BLOB_INVALID' });
    assert.deepEqual(state(), original);
  });
}

test('a late tracking failure preserves external edits, deleted files and all prior tracking rows', t => {
  const { db, cwd, restore, state } = scenario(t);
  writeFileSync(join(cwd, 'created'), 'external edit');
  db.exec(`CREATE TRIGGER fail_last BEFORE INSERT ON tracked_hashes WHEN NEW.rel_path = 'edited'
    BEGIN SELECT RAISE(ABORT, 'tracking failure'); END;`);
  const original = state();
  assert.throws(() => restore(true), /tracking failure/);
  assert.deepEqual(state(), original);
  db.exec('DROP TRIGGER fail_last');
  assert.throws(() => restore(), { code: 'CHECKPOINT_CONFLICT' });
  assert.deepEqual(restore(true).restored, ['created', 'deleted', 'edited']);
  assert.equal(existsSync(join(cwd, 'created')), false);
  assert.equal(readFileSync(join(cwd, 'deleted'), 'utf8'), 'before deletion');
  assert.equal(readFileSync(join(cwd, 'edited'), 'utf8'), 'before edit');
  assert.deepEqual(readdirSync(cwd).sort(), ['deleted', 'edited']);
});

test('stage restore checks the entire path set once, including later creations and deletions', t => {
  const { cwd, list, edit, state, manager } = scenario(t);
  const files = list().flatMap(s => s.files).map(({ relPath, currentSha256 }) => ({ relPath, currentSha256 }));
  const options = { cwd, sessionId: 'one', scope: 'stage', checkpointId: list()[0]!.checkpointId, force: true } as const;
  assert.equal(files.find(f => f.relPath === 'deleted')?.currentSha256, null);
  const before = state();
  for (const expectedFiles of [files.slice(0, -1), [files[0]!, files[0]!, files[2]!],
    [...files, files[0]!], [...files, { relPath: 'extra', currentSha256: null }]]) {
    assert.throws(() => manager.restore({ ...options, expectedFiles }), { code: 'CHECKPOINT_FILES_CHANGED' });
    assert.deepEqual(state(), before);
  }
  edit('r4', 'other', 'created since opening');
  const later = state();
  assert.throws(() => manager.restore({ ...options, expectedFiles: files }), { code: 'CHECKPOINT_FILES_CHANGED' });
  assert.deepEqual(state(), later);
  const extra = list().at(-1)!.files[0]!;
  const all = [{ relPath: extra.relPath, currentSha256: extra.currentSha256 }, ...files];
  writeFileSync(join(cwd, 'deleted'), 'reappeared');
  const appeared = state();
  assert.throws(() => manager.restore({ ...options, expectedFiles: all }), { code: 'CHECKPOINT_FILES_CHANGED' });
  assert.deepEqual(state(), appeared);
  unlinkSync(join(cwd, 'deleted'));
  assert.deepEqual(manager.restore({ ...options, expectedFiles: all }).restored,
    ['created', 'deleted', 'edited', 'other']);
});

test('repeat edits share one current version per path within a listing, never across requests', t => {
  const { cwd, list, edit } = scenario(t);
  edit('r4', 'created', 'edited');
  edit('r5', 'created', 'edited again');
  const latest = t.mock.method(CheckpointStore.prototype, 'latestTrackedHash');
  const versions = () => list().flatMap(s => s.files).filter(f => f.relPath === 'created').map(f => f.currentSha256);
  const first = versions();
  assert.equal(latest.mock.callCount(), 3);
  assert.equal(first.length, 3);
  assert.equal(new Set(first).size, 1);
  writeFileSync(join(cwd, 'created'), 'external edit');
  const second = versions();
  assert.equal(latest.mock.callCount(), 6);
  assert.equal(new Set(second).size, 1);
  assert.notEqual(second[0], first[0]);
});

test('an already-removed addition is checked again before committing a repeated restore', t => {
  const { cwd, manager, state, list, restore } = scenario(t);
  restore();
  const before = state();
  const first = list()[0]!;
  assert.equal(first.files[0]!.currentSha256, null);
  const track = CheckpointStore.prototype.trackRestore;
  t.mock.method(CheckpointStore.prototype, 'trackRestore', function (this: CheckpointStore, apply: () => void) {
    writeFileSync(join(cwd, 'created'), 'late external creation');
    track.call(this, apply);
  });
  assert.throws(() => manager.restore({
    sessionId: 'one', cwd, scope: 'file', checkpointId: first.checkpointId, path: 'created',
    expectedFiles: [{ relPath: 'created', currentSha256: null }], force: true,
  }), { code: 'CHECKPOINT_CONFLICT' });
  assert.equal(readFileSync(join(cwd, 'created'), 'utf8'), 'late external creation');
  assert.deepEqual(state().history, before.history);
});

test('stage ordering follows durable insertion order even if the host clock goes backwards', t => {
  const { db, list, restore } = scenario(t);
  db.prepare("UPDATE stage_checkpoints SET created_at = 1 WHERE run_id = 'r3'").run();
  assert.deepEqual(list().map(s => s.runId), ['r1', 'r2', 'r3']);
  assert.deepEqual(restore().restored, ['created', 'deleted', 'edited']);
});

test('repeating restore does not recreate empty directories for already removed additions', t => {
  const { cwd, list, manager } = scenario(t);
  const snapshots = manager.captureBefore({ cwd, paths: ['new/sub/file'] });
  mkdirSync(join(cwd, 'new', 'sub'), { recursive: true });
  writeFileSync(join(cwd, 'new', 'sub', 'file'), 'new');
  manager.recordAfter({ cwd, sessionId: 'one', runId: 'r4', toolCallId: 'c4', toolName: 'write_file', snapshots });
  for (let attempt = 0; attempt < 2; attempt++) {
    manager.restore({ cwd, sessionId: 'one', scope: 'stage', checkpointId: list().at(-1)!.checkpointId });
    assert.equal(existsSync(join(cwd, 'new')), false);
  }
});

test('a tracking failure does not publish a checkpoint entry without a conflict hash', t => {
  const { db, list, edit } = scenario(t);
  db.exec(`CREATE TRIGGER fail_edit BEFORE INSERT ON tracked_hashes WHEN NEW.rel_path = 'edited'
    BEGIN SELECT RAISE(ABORT, 'edit tracking failure'); END;`);
  assert.throws(() => edit('r3', 'edited', 'untracked'), /edit tracking failure/);
  const file = list().at(-1)!.files[0]!;
  assert.equal(file.externallyModified, true);
  assert.equal(file.diffPreview.includes('untracked'), false);
});
