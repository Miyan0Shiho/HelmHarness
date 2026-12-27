import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { CheckpointManager } from '../src/checkpoints/index.ts';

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
