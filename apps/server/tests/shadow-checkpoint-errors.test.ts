import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { CheckpointManager, wrapToolsWithCheckpoints } from '../src/checkpoints/index.ts';
import { ShadowGitStore } from '../src/checkpoints/shadow-git.ts';
import { TraceStore } from '../src/observability/trace-store.ts';
import { cleanupTestWorkspaces, context, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

test('shadow checkpoints use the captured tree even if a user saves while it is being processed', async t => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 'ses_1';
  const file = (rel: string) => join(cwd, rel);
  writeFileSync(file('edited'), 'before');
  writeFileSync(file('deleted'), 'before');
  const captured = ShadowGitStore.prototype.captureTree;
  const paths = ['created', 'deleted', 'edited'];
  let count = 0;
  t.mock.method(ShadowGitStore.prototype, 'captureTree', function (this: ShadowGitStore, id: string, root: string) {
    const tree = captured.call(this, id, root);
    if (++count === 2) {
      for (const name of paths) writeFileSync(file(name), 'user save of ' + name);
    }
    return tree;
  });
  const manager = new CheckpointManager({ dataDir });
  try {
    const tools = wrapToolsWithCheckpoints({
      list: () => [],
      async prepare(call, input) { return { call, input }; },
      async execute() {
        writeFileSync(file('edited'), 'tool edit');
        writeFileSync(file('created'), 'tool creation');
        unlinkSync(file('deleted'));
        return { isError: false, content: 'OK' };
      },
    }, manager, { sessionId, cwd });
    const prepared = await tools.prepare({ id: 'c', name: 'shell', argumentsJson: '{}' }, {});
    await tools.execute(prepared, context('c'));
    const stage = manager.listCheckpoints(sessionId, cwd)[0]!;
    assert.deepEqual(stage.files.map(entry => entry.relPath).sort(), paths);
    assert.ok(stage.files.every(entry => entry.externallyModified));
    assert.ok(stage.files.every(entry => !entry.diffPreview.includes('user save')));
    assert.equal(stage.files.find(entry => entry.relPath === 'deleted')?.afterExists, false);
    assert.match(stage.files.find(entry => entry.relPath === 'edited')!.diffPreview, /\+tool edit/);
    assert.throws(() => manager.restore({ sessionId, cwd, checkpointId: stage.checkpointId, scope: 'stage',
      expectedFiles: stage.files }), { code: 'CHECKPOINT_CONFLICT' });
    for (const name of paths) assert.equal(readFileSync(file(name), 'utf8'), 'user save of ' + name);
  } finally { manager.close(); }
});

test('an unavailable changed shadow object does not make a concurrent save restorable', async t => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 'ses_1';
  const path = join(cwd, 'new.txt');
  const original = ShadowGitStore.prototype.diffTrees;
  t.mock.method(ShadowGitStore.prototype, 'diffTrees', function (
    this: ShadowGitStore, id: string, root: string, before: string, after: string,
  ) {
    const changes = original.call(this, id, root, before, after);
    writeFileSync(path, 'user save');
    return changes;
  });
  t.mock.method(ShadowGitStore.prototype, 'readBlobAtTree', () => null);
  const manager = new CheckpointManager({ dataDir });
  try {
    const tools = wrapToolsWithCheckpoints({
      list: () => [],
      async prepare(call, input) { return { call, input }; },
      async execute() {
        writeFileSync(path, 'tool output');
        return { isError: false, content: 'OK' };
      },
    }, manager, { sessionId, cwd });
    const prepared = await tools.prepare({ id: 'c', name: 'shell', argumentsJson: '{}' }, {});
    await tools.execute(prepared, context('c'));
    const stage = manager.listCheckpoints(sessionId, cwd)[0]!;
    assert.deepEqual(stage.files, []);
    assert.match(stage.nonRecoverableOps[0]!.summary, /快照不完整/);
    assert.throws(() => manager.restore({ sessionId, cwd, checkpointId: stage.checkpointId, scope: 'stage' }),
      { code: 'CHECKPOINT_EMPTY' });
    assert.equal(readFileSync(path, 'utf8'), 'user save');
  } finally { manager.close(); }
});

for (const failure of ['before_tree', 'after_tree', 'diff', 'before_blob', 'before_blob_on_throw'] as const) {
  test('shadow capture reports missing ' + failure + ' without fabricating additions or replaying the tool', async t => {
    const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
    const sessionId = 'ses_1';
    const target = join(cwd, 'private-original.txt');
    const deleted = join(cwd, 'deleted.txt');
    const created = join(cwd, 'created.txt');
    writeFileSync(target, 'original');
    writeFileSync(deleted, 'delete me');
    const traces = new TraceStore(dataDir);
    const manager = new CheckpointManager({ dataDir, diagnostics: traces });
    const original = ShadowGitStore.prototype.captureTree;
    let captures = 0;
    if (failure === 'before_tree' || failure === 'after_tree') {
      t.mock.method(ShadowGitStore.prototype, 'captureTree', function (this: ShadowGitStore, id: string, root: string) {
        if (++captures === (failure === 'before_tree' ? 1 : 2)) return null;
        return original.call(this, id, root);
      });
    } else if (failure === 'diff') {
      t.mock.method(ShadowGitStore.prototype, 'diffTrees', () => null);
    } else {
      t.mock.method(ShadowGitStore.prototype, 'readBlobAtTree', () => null);
    }
    let executions = 0;
    const thrown = new Error('partial tool failure');
    const receipt = { content: 'tool succeeded', isError: false };
    const wrapped = wrapToolsWithCheckpoints({
      list: () => [],
      async prepare(call, input) { return { call, input }; },
      async execute() {
        executions++;
        writeFileSync(target, 'new bytes');
        unlinkSync(deleted);
        writeFileSync(created, 'created bytes');
        if (failure === 'before_blob_on_throw') throw thrown;
        return receipt;
      },
    }, manager, { sessionId, cwd });
    try {
      const prepared = await wrapped.prepare({ id: 'call', name: 'shell', argumentsJson: '{}' }, {});
      const result = wrapped.execute(prepared, context('call'));
      if (failure === 'before_blob_on_throw') await assert.rejects(result, error => error === thrown);
      else assert.deepEqual(await result, receipt);
      assert.equal(executions, 1);
      const stage = manager.listCheckpoints(sessionId, cwd)[0]!;
      assert.equal(stage.nonRecoverableOps.length, 1);
      assert.match(stage.nonRecoverableOps[0]!.summary, /快照不完整/);
      const scope = { sessionId, cwd, checkpointId: stage.checkpointId };
      const events = traces.export({ sessionId }, 0).events.filter(row => row.kind === 'tool.effect');
      const before = events[0]!;
      assert.ok(before.fields.call);
      assert.equal(events.every(row => row.fields.call === before.fields.call), true);
      assert.equal(JSON.stringify(events).includes('private-original.txt'), false);
      if (failure === 'before_tree') {
        assert.equal(before.fields.stage, 'uncaptured');
      } else {
        const errors = events.filter(row => row.fields.stage === 'checkpoint_error');
        assert.equal(errors.length, failure.startsWith('before_blob') ? 2 : 1);
        assert.equal(errors.every(row => row.fields.issue === failure.replace('_on_throw', '') + '_unavailable'), true);
      }
      assert.throws(() => manager.restore({ ...scope, scope: 'file', path: 'private-original.txt', force: true }),
        { code: 'CHECKPOINT_FILE_NOT_FOUND' });
      if (failure.startsWith('before_blob')) {
        assert.deepEqual(stage.files.map(f => f.relPath), ['created.txt']);
        const result = manager.restore({ ...scope, scope: 'stage' });
        assert.deepEqual(result.restored, ['created.txt']);
        assert.match(result.nonRecoverableWarning[0]!.summary, /快照不完整/);
        assert.equal(existsSync(created), false);
      } else {
        assert.equal(stage.files.length, 0);
        assert.throws(() => manager.restore({ ...scope, scope: 'stage' }), { code: 'CHECKPOINT_EMPTY' });
        assert.equal(readFileSync(created, 'utf8'), 'created bytes');
      }
      assert.equal(readFileSync(target, 'utf8'), 'new bytes');
      assert.equal(existsSync(deleted), false);
    } finally {
      manager.close();
      traces.close();
    }
  });
}
