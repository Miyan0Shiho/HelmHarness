import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { JsonObject, ToolRegistry } from '@helmharness/runtime';
import { CheckpointManager, wrapToolsWithCheckpoints } from '../src/checkpoints/index.ts';
import { bindMutation, preparedMutation } from '../src/tools/workspace-mutation.ts';
import { cleanupTestWorkspaces, context, createTestWorkspace } from './tool-harness.ts';

function fixture(t: TestContext) {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 'ses_1';
  const manager = new CheckpointManager({ dataDir });
  t.after(() => { manager.close(); cleanupTestWorkspaces(); });
  const wrap = (registry: ToolRegistry) => wrapToolsWithCheckpoints(registry, manager, { sessionId, cwd });
  const stages = () => manager.listCheckpoints(sessionId, cwd);
  return { manager, sessionId, cwd, wrap, stages };
}

test('a receipt-capable registry keeps the exact publication across a concurrent save and rejects replay', async t => {
  const { cwd, wrap, stages, manager, sessionId } = fixture(t);
  const path = join(realpathSync(cwd), 'out.pdf');
  let executions = 0;
  const tools = wrap({
    list: () => [],
    async prepare(call, input) {
      const prepared = { call, input };
      bindMutation(prepared, [{ canonical: path, digest: null, mode: null }]);
      return prepared;
    },
    async execute(prepared) {
      executions++;
      const data = Buffer.from('tool');
      writeFileSync(path, data);
      preparedMutation(prepared)!.published.set(path, data);
      writeFileSync(path, 'independent user save');
      return { isError: false, content: 'OK' };
    },
  });
  const prepared = await tools.prepare({ id: 'c', name: 'doc_generate', argumentsJson: '{}' }, {});
  await tools.execute(prepared, context('c'));
  await assert.rejects(tools.execute(prepared, context('c')), /already attempted/);
  assert.equal(executions, 1);
  const stage = stages()[0]!;
  assert.equal(stage.files[0]?.externallyModified, true);
  assert.match(stage.files[0]!.diffPreview, /\+tool/);
  assert.doesNotMatch(stage.files[0]!.diffPreview, /user save/);
  assert.throws(() => manager.restore({ cwd, sessionId, checkpointId: stage.checkpointId, scope: 'stage' }),
    { code: 'CHECKPOINT_CONFLICT' });
  assert.equal(readFileSync(path, 'utf8'), 'independent user save');
});

test('a failed or absent publication never acquires a workspace target in its receipt', async t => {
  const { cwd, wrap, stages } = fixture(t);
  for (const published of [false, true]) {
    const name = published ? 'partial.txt' : 'absent.txt';
    const path = join(realpathSync(cwd), name);
    const tools = wrap({
      list: () => [],
      async prepare(call, input) {
        const prepared = { call, input };
        bindMutation(prepared, [{ canonical: path, digest: null, mode: null }]);
        return prepared;
      },
      async execute(prepared) {
        if (published) {
          writeFileSync(path, 'partial');
          preparedMutation(prepared)!.published.set(path, Buffer.from('partial'));
        }
        return { isError: published, content: 'no confirmed success' };
      },
    });
    const input = { path: './' + name };
    const prepared = await tools.prepare({ name: 'write_file', id: name, argumentsJson: JSON.stringify(input) }, input);
    assert.deepEqual(await tools.execute(prepared, context(name)), { isError: published, content: 'no confirmed success' });
  }
  assert.deepEqual(stages()[0]!.files.map(f => f.relPath), ['partial.txt']);
});

test('unbound registries still capture partial move, deletion, edit and default .latex output after errors', async t => {
  const { cwd, wrap, manager, sessionId, stages } = fixture(t);
  const path = (name: string) => join(cwd, name);
  for (const name of ['a', 'b', 'c', 'notes.latex']) writeFileSync(path(name), name);
  const failure = new Error('reported after publication');
  const changed: Array<[string, JsonObject, () => void]> = [
    ['move_file', { from: 'a', to: 'new' }, () => renameSync(path('a'), path('new'))],
    ['delete_file', { path: 'b' }, () => unlinkSync(path('b'))],
    ['edit', { path: 'c' }, () => writeFileSync(path('c'), 'edited')],
    ['latex_compile', { texPath: 'notes.latex' }, () => writeFileSync(path('notes.pdf'), 'output')],
  ];
  for (const [name, input, publish] of changed) {
    let executions = 0;
    const tools = wrap({
      list: () => [],
      async prepare(call, input) { return { call, input }; },
      async execute() {
        executions++;
        publish();
        if (name === 'move_file' || name === 'edit') throw failure;
        return { isError: true, content: 'failed after a change' };
      },
    });
    const prepared = await tools.prepare({ id: name, name, argumentsJson: JSON.stringify(input) }, input);
    const pending = tools.execute(prepared, context(name));
    if (name === 'move_file' || name === 'edit') await assert.rejects(pending, error => error === failure);
    else assert.equal((await pending).isError, true);
    assert.equal(executions, 1);
  }
  const stage = stages()[0]!;
  assert.deepEqual(stage.files.map(file => file.relPath).sort(), ['a', 'b', 'c', 'new', 'notes.pdf']);
  manager.restore({ sessionId, cwd, checkpointId: stage.checkpointId, scope: 'stage' });
  for (const name of ['a', 'b', 'c', 'notes.latex']) assert.equal(readFileSync(path(name), 'utf8'), name);
  assert.equal(existsSync(path('new')), false);
  assert.equal(existsSync(path('notes.pdf')), false);
});
