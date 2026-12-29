import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { writeAtomicFile } from '../src/atomic-file.ts';
import { CheckpointManager, CheckpointStore } from '../src/checkpoints/index.ts';
import { windowsPrivateLeaf } from '../src/private-path.ts';
import { assertPrivateFile, windowsDacl } from './file-permissions.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

function scenario(t: TestContext) {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 'restore-permissions';
  let manager = new CheckpointManager({ dataDir });
  t.after(() => { manager.close(); cleanupTestWorkspaces(); });
  const shared = join(cwd, 'ordinary.txt');
  const privateFile = join(cwd, '私有.txt');
  const deleted = join(cwd, 'deleted.txt');
  writeFileSync(shared, 'ordinary');
  writeAtomicFile(privateFile, 'private');
  writeAtomicFile(deleted, 'deleted');
  const snapshots = manager.captureBefore({ cwd, paths: [shared, privateFile, deleted] });
  writeFileSync(privateFile, 'edited');
  writeFileSync(shared, 'changed');
  unlinkSync(deleted);
  manager.recordAfter({ cwd, sessionId, snapshots, runId: 'run', toolCallId: 'patch', toolName: 'apply_patch' });
  manager.close();
  manager = new CheckpointManager({ dataDir });
  const [stage] = manager.listCheckpoints(sessionId, cwd);
  const restore = () => manager.restore({
    sessionId, cwd, checkpointId: stage!.checkpointId, scope: 'stage', expectedFiles: stage!.files, force: false,
  });
  return { cwd, shared, privateFile, deleted, restore };
}

if (process.platform === 'win32') {
  test('Windows restore preserves current permissions and recreates missing files privately after restart', t => {
    const { cwd, privateFile, shared, deleted, restore } = scenario(t);
    const parent = windowsDacl(cwd);
    const existing = windowsDacl(shared);
    assertPrivateFile(privateFile);
    assert.equal(restore().restored.length, 3);
    assert.equal(readFileSync(shared, 'utf8'), 'ordinary');
    assert.equal(readFileSync(privateFile, 'utf8'), 'private');
    assert.equal(readFileSync(deleted, 'utf8'), 'deleted');
    assertPrivateFile(privateFile);
    assertPrivateFile(deleted);
    assert.ok(windowsDacl(shared) === existing, 'ordinary workspace file keeps its existing DACL');
    assert.ok(windowsDacl(cwd) === parent, 'parent directory permissions unchanged');
    assert.deepEqual(readdirSync(cwd).sort(), ['deleted.txt', 'ordinary.txt', '私有.txt']);
  });

  test('Windows restore stages private replacement bytes and rolls back on a late tracking error', t => {
    const { cwd, privateFile, shared, deleted, restore } = scenario(t);
    const existing = windowsDacl(shared);
    const track = CheckpointStore.prototype.trackRestore;
    t.mock.method(CheckpointStore.prototype, 'trackRestore', function (this: CheckpointStore, apply: () => void) {
      const dirs = readdirSync(cwd).filter(name => name.startsWith('.helm-restore-'));
      assert.equal(dirs.length, 3);
      for (const name of dirs) {
        const dir = join(cwd, name);
        windowsPrivateLeaf(dir, 'directory', 'verify');
        const staged = join(dir, 'new');
        if (readFileSync(staged, 'utf8') !== 'ordinary') windowsPrivateLeaf(staged, 'file', 'verify');
      }
      track.call(this, () => { apply(); throw new Error('tracking error'); });
    });
    assert.throws(restore, /tracking error/);
    assertPrivateFile(privateFile);
    assert.ok(windowsDacl(shared) === existing);
    assert.equal(readFileSync(privateFile, 'utf8'), 'edited');
    assert.equal(readFileSync(shared, 'utf8'), 'changed');
    assert.equal(existsSync(deleted), false);
    assert.deepEqual(readdirSync(cwd).sort(), ['ordinary.txt', '私有.txt']);
  });

  test('Windows restore does not transplant a stale DACL onto an identical user replacement', t => {
    const { cwd, privateFile, shared, deleted, restore } = scenario(t);
    const track = CheckpointStore.prototype.trackRestore;
    t.mock.method(CheckpointStore.prototype, 'trackRestore', function (this: CheckpointStore, apply: () => void) {
      renameSync(shared, join(cwd, 'old.txt'));
      writeAtomicFile(shared, 'changed');
      track.call(this, apply);
    });
    assert.throws(restore, { code: 'CHECKPOINT_CONFLICT' });
    assert.equal(readFileSync(shared, 'utf8'), 'changed');
    assertPrivateFile(shared);
    assert.equal(readFileSync(privateFile, 'utf8'), 'edited');
    assert.equal(existsSync(deleted), false);
    assert.deepEqual(readdirSync(cwd).sort(), ['old.txt', 'ordinary.txt', '私有.txt']);
  });
}
