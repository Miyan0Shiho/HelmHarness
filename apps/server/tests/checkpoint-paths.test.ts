import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { CheckpointManager } from '../src/checkpoints/index.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

function fixture() {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const manager = new CheckpointManager({ dataDir });
  const scope = { sessionId: 'session', cwd };
  const call = { ...scope, runId: 'run', toolCallId: 'call', toolName: 'shell' };
  const target = join(cwd, 'original');
  const alias = join(cwd, 'alias');
  mkdirSync(target);
  writeFileSync(join(target, 'file.txt'), 'unchanged');
  return { manager, scope, call, target, alias, dataDir };
}

test('a shadow addition through a link must never authorize removal of the original file', () => {
  const { manager, scope, call, target, alias } = fixture();
  const plain = join(scope.cwd, 'empty.txt');
  try {
    const beforeTree = manager.captureShadowBefore(scope.sessionId, scope.cwd);
    assert.ok(beforeTree);
    symlinkSync(target, alias, 'junction');
    writeFileSync(plain, '');
    assert.equal(manager.recordShadowAfter({ ...call, beforeTree }), false);
    const stage = manager.listCheckpoints(scope.sessionId, scope.cwd)[0]!;
    assert.deepEqual(stage.files.map(file => file.relPath), ['empty.txt']);
    const result = manager.restore({ ...scope, checkpointId: stage.checkpointId, scope: 'stage', force: true });
    assert.deepEqual(result.restored, ['empty.txt']);
    assert.equal(existsSync(plain), false);
    assert.equal(readFileSync(join(target, 'file.txt'), 'utf8'), 'unchanged');
    assert.equal(readFileSync(join(alias, 'file.txt'), 'utf8'), 'unchanged');
  } finally { manager.close(); }
});

test('restore refuses a replaced ancestor even for identical bytes and force, before modifying other files', () => {
  const { manager, scope, call, target, alias } = fixture();
  const first = join(scope.cwd, 'a.txt');
  try {
    const snapshots = manager.captureBefore({ cwd: scope.cwd, paths: ['a.txt', 'alias/file.txt'] });
    writeFileSync(first, 'keep');
    mkdirSync(alias);
    writeFileSync(join(alias, 'file.txt'), 'unchanged');
    manager.recordAfter({ ...call, toolName: 'write_file', snapshots });
    renameSync(alias, join(scope.cwd, 'moved'));
    symlinkSync(target, alias, 'junction');
    const stage = manager.listCheckpoints(scope.sessionId, scope.cwd)[0]!;
    const changed = stage.files.find(f => f.relPath === 'alias/file.txt');
    assert.equal(changed?.externallyModified, true);
    assert.equal(changed?.currentSha256, null);
    for (const force of [false, true]) {
      assert.throws(() => manager.restore({ ...scope, checkpointId: stage.checkpointId, scope: 'stage', force }),
        { code: 'CHECKPOINT_CONFLICT' });
      assert.equal(readFileSync(first, 'utf8'), 'keep');
      assert.equal(readFileSync(join(target, 'file.txt'), 'utf8'), 'unchanged');
      assert.equal(readFileSync(join(scope.cwd, 'moved', 'file.txt'), 'utf8'), 'unchanged');
    }
  } finally { manager.close(); }
});
