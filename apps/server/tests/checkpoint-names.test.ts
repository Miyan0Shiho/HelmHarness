import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CheckpointManager, wrapToolsWithCheckpoints } from '../src/checkpoints/index.ts';
import { checkpointNames } from '../src/checkpoints/names.ts';
import { HistoryMessageSchema } from '../src/storage/schemas.ts';
import { createLocalTools } from '../src/tools/local-tools.ts';
import { PathGuard } from '../src/tools/path-guard.ts';
import { cleanupTestWorkspaces, context, createTestWorkspace } from './tool-harness.ts';

function fixture(t: TestContext) {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 'ses_1';
  const local = createLocalTools({ workspace: cwd, dataDir });
  let manager = new CheckpointManager({ dataDir });
  t.after(async () => { await local.close(); manager.close(); cleanupTestWorkspaces(); });
  const reopen = () => { manager.close(); manager = new CheckpointManager({ dataDir }); };
  const steps = () => manager.listCheckpoints(sessionId, cwd);
  const restore = () => {
    const first = steps()[0]!;
    return manager.restore({ sessionId, cwd, checkpointId: first.checkpointId, scope: 'stage',
      force: false, expectedFiles: first.files });
  };
  let sequence = 0;
  const execute = async (name: string, input: Record<string, string>, runId = 'first') => {
    const id = 'call_' + String(++sequence);
    const tools = wrapToolsWithCheckpoints(local, manager, { sessionId, cwd });
    const prepared = await tools.prepare({ name, id, argumentsJson: JSON.stringify(input) }, input);
    const result = await tools.execute(prepared, { ...context(id), runId });
    assert.equal(result.isError, false, result.content);
    return result;
  };
  return { cwd, steps, restore, reopen, execute };
}

if (process.platform === 'win32') {
  test('Windows receipts retain the registered path across external saves and replacement of the stage call ID', async t => {
    const { cwd, steps, execute, reopen } = fixture(t);
    const original = join(cwd, 'Report.pdf');
    writeFileSync(original, 'source');
    const first = await execute('write_file', { path: 'report.pdf', content: 'draft' });
    assert.equal(first.content, 'Wrote 5 bytes to report.pdf');
    assert.deepEqual(first.structuredContent, { workspaceRelPath: 'Report.pdf' });
    const history = { role: 'tool', toolCallId: 'call_1', ...first };
    assert.deepEqual(HistoryMessageSchema.parse(JSON.parse(JSON.stringify(history))), history);
    writeFileSync(original, 'external');
    reopen();
    const next = await execute('edit', { path: 'REPORT.pdf', oldText: 'external', newText: 'final' });
    assert.equal(next.content, 'Edited REPORT.pdf (1 replacement, 5 bytes).');
    assert.deepEqual(next.structuredContent, first.structuredContent);
    const unchanged = await execute('write_file', { path: 'REPORT.pdf', content: 'final' });
    assert.deepEqual(unchanged.structuredContent, first.structuredContent);
    reopen();
    assert.deepEqual(steps()[0]!.files.map(f => [f.relPath, f.toolCallId]), [['Report.pdf', 'call_2']]);
    assert.equal(readdirSync(cwd).length, 1);
    assert.equal(readFileSync(original, 'utf8'), 'final');
  });

  test('Windows repeated edits use one stage key even when atomic replacements change filename case', async t => {
    const { cwd, steps, execute, reopen, restore } = fixture(t);
    await execute('write_file', { path: 'Name.txt', content: 'draft' });
    await execute('edit', { path: 'name.txt', oldText: 'draft', newText: 'revised' });
    reopen();
    await execute('edit', { path: 'NAME.TXT', oldText: 'revised', newText: 'complete' });
    reopen();
    const stage = steps()[0]!;
    assert.deepEqual(stage.files.map(f => [f.relPath, f.beforeExists, f.externallyModified]), [['Name.txt', false, false]]);
    assert.equal(readFileSync(join(cwd, 'Name.txt'), 'utf8'), 'complete');
    assert.deepEqual(restore().restored, ['Name.txt']);
    assert.deepEqual(readdirSync(cwd), []);
  });

  test('Windows restores the original spelling after deletion and recreation across runs', async t => {
    const { cwd, steps, execute, reopen, restore } = fixture(t);
    mkdirSync(join(cwd, 'Shared'));
    const original = join(cwd, 'Shared', 'Report.TXT');
    writeFileSync(original, 'source\n');
    await execute('apply_patch', { patch: '--- a/shared/report.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-source\n' });
    assert.equal(existsSync(original), false);
    reopen();
    const recreated = await execute('write_file', { path: 'SHARED/REPORT.txt', content: 'recreated' }, 'next');
    assert.deepEqual(recreated.structuredContent, { workspaceRelPath: 'Shared/Report.TXT' });
    assert.deepEqual(steps().map(s => s.files.map(f => [f.relPath, f.externallyModified])),
      [[['Shared/Report.TXT', false]], [['Shared/Report.TXT', false]]]);
    writeFileSync(original, 'user edit');
    assert.throws(restore, { code: 'CHECKPOINT_CONFLICT' });
    assert.equal(readFileSync(original, 'utf8'), 'user edit');
    writeFileSync(original, 'recreated');
    assert.deepEqual(restore().restored, ['Shared/Report.TXT']);
    assert.deepEqual(readdirSync(join(cwd, 'Shared')), ['Report.TXT']);
    assert.equal(readFileSync(original, 'utf8'), 'source\n');
  });

  test('Windows uses the existing parent name for a creation and removes just the new directory', async t => {
    const { cwd, execute, restore } = fixture(t);
    mkdirSync(join(cwd, 'Reports'));
    await execute('write_file', { path: 'reports/新建/Page.md', content: 'draft' });
    assert.deepEqual(restore().restored, ['Reports/新建/Page.md']);
    assert.deepEqual(readdirSync(join(cwd, 'Reports')), []);
  });

  test('Windows keeps an unambiguous legacy spelling only when the filesystem confirms the same entry', t => {
    const { cwd } = fixture(t);
    const guard = new PathGuard(cwd);
    const actual = join(cwd, 'text.txt');
    writeFileSync(actual, 'same');
    assert.equal(checkpointNames(guard, ['Text.txt'])(actual).relPath, 'Text.txt');
    assert.equal(checkpointNames(guard, ['Text.txt', 'TEXT.TXT'])(actual).relPath, 'text.txt');
    // Simulate two distinct directory entries on a case-sensitive Windows volume.
    t.mock.method(realpathSync, 'native', (file: string) => file);
    assert.equal(checkpointNames(guard, ['Text.txt'])(actual).relPath, 'text.txt');
  });
}
