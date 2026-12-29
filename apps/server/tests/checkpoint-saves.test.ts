import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { CheckpointManager } from '../src/checkpoints/index.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

function fixture(t: TestContext) {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 'ses';
  const file = join(cwd, 'work.txt');
  let manager = new CheckpointManager({ dataDir });
  t.after(() => { manager.close(); cleanupTestWorkspaces(); });
  const write = (runId: string, content: string) => {
    const snapshots = manager.captureBefore({ cwd, paths: ['work.txt'] });
    writeFileSync(file, content);
    manager.recordAfter({ cwd, sessionId, runId, toolName: 'edit', toolCallId: content, snapshots });
  };
  const stages = () => manager.listCheckpoints(sessionId, cwd);
  const reopen = (legacy = false) => {
    manager.close();
    if (legacy) {
      const db = new Database(join(dataDir, 'checkpoints.sqlite'));
      try {
        db.exec('ALTER TABLE file_checkpoints DROP COLUMN external_base');
        db.exec('ALTER TABLE non_recoverable_ops DROP COLUMN capture_failed');
        db.exec('DELETE FROM non_recoverable_ops');
      } finally { db.close(); }
    }
    manager = new CheckpointManager({ dataDir });
  };
  const restore = (index: number, scope: 'stage' | 'file' = 'stage', force = false, preview = stages()[index]!.files) =>
    manager.restore({ sessionId, cwd, checkpointId: stages()[index]!.checkpointId, scope, path: 'work.txt',
      force, expectedFiles: preview });
  return { write, file, reopen, stages, restore };
}

test('same-run edits start a new recovery baseline at the most recent external save', t => {
  const { write, file, reopen, stages, restore } = fixture(t);
  write('one', 'draft');
  writeFileSync(file, 'user save 1');
  write('one', 'agent update 1');
  writeFileSync(file, 'user save 2');
  write('one', 'agent update 2');
  write('one', 'agent update 3');
  reopen();
  const stage = stages()[0]!;
  assert.equal(stage.files.length, 1);
  assert.equal(stage.files[0]!.externallyModified, false);
  assert.match(stage.files[0]!.diffPreview, /-user save 2/);
  assert.match(stage.files[0]!.diffPreview, /\+agent update 3/);
  assert.ok(stage.nonRecoverableOps.some(op => op.summary.includes('外部')));
  restore(0);
  assert.equal(readFileSync(file, 'utf8'), 'user save 2');
});

test('an external deletion in a run remains a deletion after restoring a subsequent creation', t => {
  const { write, file, reopen, restore } = fixture(t);
  writeFileSync(file, 'old file');
  write('one', 'draft');
  unlinkSync(file);
  write('one', 'recreated');
  reopen();
  restore(0, 'file');
  assert.equal(existsSync(file), false);
});

for (const legacy of [false, true]) {
  test('earlier restores protect user saves between runs after ' + (legacy ? 'schema upgrade' : 'restart'), t => {
    const { write, file, reopen, stages, restore } = fixture(t);
    write('one', 'draft');
    writeFileSync(file, 'user save');
    write('two', 'user save and agent details');
    write('three', 'agent follow-up');
    reopen(legacy);
    reopen();
    const views = stages();
    assert.deepEqual(views.map(stage => stage.files[0]?.externallyModified), [true, false, false]);
    for (const scope of ['file', 'stage'] as const) {
      assert.throws(() => restore(0, scope), { code: 'CHECKPOINT_CONFLICT' });
      assert.equal(readFileSync(file, 'utf8'), 'agent follow-up');
    }
    restore(1);
    assert.equal(readFileSync(file, 'utf8'), 'user save');
    assert.throws(() => restore(0), { code: 'CHECKPOINT_CONFLICT' });
    assert.throws(() => restore(0, 'stage', true, views[0]!.files), { code: 'CHECKPOINT_FILES_CHANGED' });
    assert.equal(readFileSync(file, 'utf8'), 'user save');
    restore(0, 'stage', true);
    assert.equal(existsSync(file), false);
  });
}

test('a tracked restore between runs is not a new external save', t => {
  const { write, file, reopen, stages, restore } = fixture(t);
  writeFileSync(file, 'original');
  write('one', 'first');
  write('two', 'second');
  restore(1);
  assert.equal(readFileSync(file, 'utf8'), 'first');
  write('three', 'replacement');
  reopen();
  assert.ok(stages().every(stage => !stage.files[0]!.externallyModified));
  restore(0);
  assert.equal(readFileSync(file, 'utf8'), 'original');
});
