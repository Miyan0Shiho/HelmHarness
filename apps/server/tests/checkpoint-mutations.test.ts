import assert from 'node:assert/strict';
import fs, { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ToolInputError } from '@helmharness/runtime';
import { CheckpointManager, wrapToolsWithCheckpoints } from '../src/checkpoints/index.ts';
import { createCompositeTools } from '../src/tools/composite.ts';
import { createLocalTools } from '../src/tools/local-tools.ts';
import { cleanupTestWorkspaces, context, createTestWorkspace } from './tool-harness.ts';

function fixture(t: TestContext) {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 'ses_1';
  let manager = new CheckpointManager({ dataDir });
  const local = createLocalTools({ workspace: cwd, dataDir });
  t.after(async () => { await local.close(); manager.close(); cleanupTestWorkspaces(); });
  const tools = wrapToolsWithCheckpoints(createCompositeTools([local]), manager, { sessionId, cwd });
  const prepare = (patch: string) =>
    tools.prepare({ id: 'p', name: 'apply_patch', argumentsJson: JSON.stringify({ patch }) }, { patch });
  const stages = () => manager.listCheckpoints(sessionId, cwd);
  const reopen = () => { manager.close(); manager = new CheckpointManager({ dataDir }); return manager; };
  return { manager, sessionId, cwd, tools, prepare, stages, reopen };
}

test('a plain unified diff restores every update, deletion and addition across restart', async t => {
  const { reopen, cwd, sessionId, tools, prepare, stages } = fixture(t);
  const edited = join(cwd, 'a.txt'), deleted = join(cwd, 'b.txt'), created = join(cwd, 'c.txt');
  writeFileSync(edited, '-- old\nkeep\n');
  writeFileSync(deleted, 'removed\n');
  const prepared = await prepare([
    '--- a/a.txt', '+++ b/a.txt', '@@ -1,2 +1,2 @@', '--- old', '+++ new', ' keep',
    '--- a/b.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-removed',
    '--- /dev/null', '+++ b/c.txt', '@@ -0,0 +1 @@', '+created', '',
  ].join('\n'));
  const result = await tools.execute(prepared, context('p'));
  assert.equal(result.isError, false, result.content);
  assert.equal(readFileSync(edited, 'utf8'), '++ new\nkeep\n');
  assert.equal(existsSync(deleted), false);
  assert.equal(readFileSync(created, 'utf8'), 'created\n');
  const manager = reopen();
  const stage = stages()[0]!;
  assert.deepEqual(stage.files.map(f => f.relPath).sort(), ['a.txt', 'b.txt', 'c.txt']);
  const restored = manager.restore({ sessionId, cwd, checkpointId: stage.checkpointId, scope: 'stage',
    force: false, expectedFiles: stage.files });
  assert.deepEqual([...restored.restored].sort(), ['a.txt', 'b.txt', 'c.txt']);
  assert.equal(readFileSync(edited, 'utf8'), '-- old\nkeep\n');
  assert.equal(readFileSync(deleted, 'utf8'), 'removed\n');
  assert.equal(existsSync(created), false);
});

test('mixed Git patches include header-only empty file additions and deletions in restart recovery', async t => {
  const { reopen, cwd, sessionId, tools, prepare, stages } = fixture(t);
  const existing = join(cwd, 'a.txt'), created = join(cwd, 'empty.txt'), removed = join(cwd, 'old.txt');
  writeFileSync(existing, 'one\n');
  writeFileSync(removed, '');
  const prepared = await prepare([
    'diff --git a/a.txt b/a.txt', '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-one', '+ONE',
    'diff --git a/empty.txt b/empty.txt', 'new file mode 100644', 'index 0000000..e69de29',
    'diff --git a/old.txt b/old.txt', 'deleted file mode 100644', 'index e69de29..0000000', '',
  ].join('\n'));
  const result = await tools.execute(prepared, context('p'));
  assert.equal(result.isError, false, result.content);
  assert.match(result.content, /added empty\.txt, deleted old\.txt/);
  assert.equal(readFileSync(existing, 'utf8'), 'ONE\n');
  assert.equal(readFileSync(created).length, 0);
  assert.equal(existsSync(removed), false);
  const manager = reopen();
  const stage = stages()[0]!;
  assert.deepEqual(stage.files.map(f => f.relPath).sort(), ['a.txt', 'empty.txt', 'old.txt']);
  manager.restore({ sessionId, cwd, checkpointId: stage.checkpointId, scope: 'stage', expectedFiles: stage.files });
  assert.equal(readFileSync(existing, 'utf8'), 'one\n');
  assert.equal(existsSync(created), false);
  assert.equal(readFileSync(removed).length, 0);
});

test('a concurrent user creation during Git validation is neither overwritten nor checkpointed', async t => {
  const { cwd, tools, prepare, stages } = fixture(t);
  const target = join(cwd, 'new.txt');
  const pending = tools.execute(await prepare('--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+agent\n'), context('p'));
  writeFileSync(target, 'user\n', { flag: 'wx' });
  const result = await pending;
  assert.equal(result.isError, true);
  assert.equal(readFileSync(target, 'utf8'), 'user\n');
  assert.deepEqual(stages(), [], 'a refused operation must not offer to delete the user file');
});

test('a concurrent save after a successful write is external even before checkpoint persistence', async t => {
  const { manager, cwd, sessionId, tools, stages } = fixture(t);
  const path = 'out.txt', target = join(cwd, path);
  const input = { path, content: 'agent' };
  const prepared = await tools.prepare({ id: 'w', name: 'write_file', argumentsJson: JSON.stringify(input) }, input);
  const pending = tools.execute(prepared, context('w'));
  assert.equal(readFileSync(target, 'utf8'), 'agent');
  writeFileSync(target, 'new user save');
  assert.equal((await pending).isError, false);
  const stage = stages()[0]!;
  assert.equal(stage.files[0]!.externallyModified, true);
  assert.throws(() => manager.restore({ sessionId, cwd, checkpointId: stage.checkpointId, scope: 'stage',
    force: false, expectedFiles: stage.files }), { code: 'CHECKPOINT_CONFLICT' });
  assert.equal(readFileSync(target, 'utf8'), 'new user save');
});

test('a new preparation with the same call ID cannot refresh an old write approval', async t => {
  const { tools, cwd, stages } = fixture(t);
  const path = 'out.txt', target = join(cwd, path);
  const input = { path, content: 'approved proposal' };
  const call = { id: 'w', name: 'write_file', argumentsJson: JSON.stringify(input) };
  const initial = await tools.prepare(call, input);
  writeFileSync(target, 'concurrent creation');
  const reconsidered = await tools.prepare(call, input);
  const stale = await tools.execute(initial, context('w'));
  assert.equal(stale.isError, true);
  assert.equal(readFileSync(target, 'utf8'), 'concurrent creation');
  assert.deepEqual(stages(), []);
  const cancelled = await tools.execute(reconsidered, context('w', AbortSignal.abort()));
  assert.equal(cancelled.isError, true);
  assert.equal(readFileSync(target, 'utf8'), 'concurrent creation');
  assert.deepEqual(stages(), []);
});

test('edited bytes remain attributable when the user saves between edit and checkpoint commit', async t => {
  const { tools, cwd, stages, reopen, sessionId } = fixture(t);
  const target = join(cwd, 'note.txt');
  writeFileSync(target, '\uFEFFhello\r\n');
  const input = { path: 'note.txt', oldText: 'hello', newText: 'surprise' };
  const prepared = await tools.prepare({ id: 'e', name: 'edit', argumentsJson: JSON.stringify(input) }, input);
  const pending = tools.execute(prepared, context('e'));
  assert.equal(readFileSync(target, 'utf8'), '\uFEFFsurprise\r\n');
  writeFileSync(target, 'user content');
  assert.equal((await pending).isError, false);
  const manager = reopen();
  const stage = stages()[0]!;
  assert.equal(stage.files[0]?.externallyModified, true);
  assert.match(stage.files[0]!.diffPreview, /surprise/);
  assert.doesNotMatch(stage.files[0]!.diffPreview, /user content/);
  assert.throws(() => manager.restore({ cwd, sessionId, checkpointId: stage.checkpointId, scope: 'file',
    path: 'note.txt', force: false, expectedFiles: stage.files }), { code: 'CHECKPOINT_CONFLICT' });
  assert.equal(readFileSync(target, 'utf8'), 'user content');
});

test('edit refuses lossy text conversion even outside the replacement span', async t => {
  const { tools, cwd } = fixture(t);
  const target = join(cwd, 'note.txt');
  const original = Buffer.from([0xff, 0x0a, 0x41]);
  writeFileSync(target, original);
  const input = { path: 'note.txt', oldText: 'A', newText: 'B' };
  await assert.rejects(tools.prepare({ id: 'e', name: 'edit', argumentsJson: JSON.stringify(input) }, input),
    error => error instanceof ToolInputError && /UTF-8/.test(error.message));
  assert.deepEqual(readFileSync(target), original);
});

test('late workspace publication failure records only files actually changed and preserves the winner', async t => {
  const { cwd, sessionId, tools, prepare, stages, reopen } = fixture(t);
  const first = join(cwd, 'first.txt'), second = join(realpathSync(cwd), 'second.txt');
  writeFileSync(first, 'before\n');
  const patch = [
    '--- a/first.txt', '+++ b/first.txt', '@@ -1 +1 @@', '-before', '+after',
    '--- /dev/null', '+++ b/second.txt', '@@ -0,0 +1 @@', '+agent', '',
  ].join('\n');
  const prepared = await prepare(patch);
  const link = fs.linkSync;
  let attempts = 0;
  const hook = t.mock.method(fs, 'linkSync', (source: fs.PathLike, destination: fs.PathLike) => {
    if (destination === second) {
      attempts++;
      writeFileSync(second, 'user created after final stat', { flag: 'wx' });
    }
    return link(source, destination);
  });
  syncBuiltinESMExports();
  const result = await tools.execute(prepared, context('p')).finally(() => {
    hook.mock.restore();
    syncBuiltinESMExports();
  });
  assert.equal(attempts, 1);
  assert.equal(result.isError, true);
  assert.match(result.content, /partial patch.*updated first\.txt/i);
  assert.equal(readFileSync(first, 'utf8'), 'after\n');
  assert.equal(readFileSync(second, 'utf8'), 'user created after final stat');
  const manager = reopen();
  const stage = stages()[0]!;
  assert.deepEqual(stage.files.map(file => file.relPath), ['first.txt']);
  manager.restore({ sessionId, cwd, checkpointId: stage.checkpointId, scope: 'stage' });
  assert.equal(readFileSync(first, 'utf8'), 'before\n');
  assert.equal(readFileSync(second, 'utf8'), 'user created after final stat');
});
