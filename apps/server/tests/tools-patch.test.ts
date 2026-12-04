import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { ToolInputError } from '@helmharness/runtime';
import { createLocalTools } from '../src/tools/local-tools.ts';
import { callTool, cleanupTestWorkspaces, context, createTestWorkspace, prepare } from './tool-harness.ts';

afterEach(() => cleanupTestWorkspaces());

function lines(...values: string[]): string {
  return values.join('\n') + '\n';
}

test('apply_patch updates and adds multiple files in one patch', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\ntwo\n');
  const registry = createLocalTools({ workspace });
  const patch = lines(
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,2 +1,2 @@',
    ' one',
    '-two',
    '+TWO',
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1 @@',
    '+created',
  );
  const result = await callTool(registry, 'apply_patch', { patch });
  assert.equal(result.isError, false, result.content);
  assert.match(result.content, /updated a\.txt/);
  assert.match(result.content, /added new\.txt/);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\nTWO\n');
  assert.equal(readFileSync(join(workspace, 'new.txt'), 'utf8'), 'created\n');
});

test('apply_patch parses removed lines that start with -- inside a hunk', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'weird.txt'), '-- old\nkeep\n');
  const registry = createLocalTools({ workspace });
  const patch = lines(
    '--- a/weird.txt',
    '+++ b/weird.txt',
    '@@ -1,2 +1,2 @@',
    '--- old',
    '+-- new',
    ' keep',
  );
  const result = await callTool(registry, 'apply_patch', { patch });
  assert.equal(result.isError, false, result.content);
  assert.equal(readFileSync(join(workspace, 'weird.txt'), 'utf8'), '-- new\nkeep\n');
});

test('apply_patch handles no-newline-at-eof markers', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'noeol.txt'), 'one');
  const registry = createLocalTools({ workspace });
  const patch = [
    '--- a/noeol.txt',
    '+++ b/noeol.txt',
    '@@ -1 +1 @@',
    '-one',
    '\\ No newline at end of file',
    '+ONE',
    '\\ No newline at end of file',
    '',
  ].join('\n');
  const result = await callTool(registry, 'apply_patch', { patch });
  assert.equal(result.isError, false, result.content);
  assert.equal(readFileSync(join(workspace, 'noeol.txt'), 'utf8'), 'ONE');
});

test('apply_patch rejects a whole patch when one file would fail', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  const registry = createLocalTools({ workspace });
  const patch = lines(
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1 +1 @@',
    '-one',
    '+ONE',
    '--- a/missing.txt',
    '+++ b/missing.txt',
    '@@ -1 +1 @@',
    '-missing',
    '+still missing',
  );
  await assert.rejects(callTool(registry, 'apply_patch', { patch }), ToolInputError);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'one\n');
});

test('apply_patch rechecks content and does not half-write after concurrent changes', async () => {
  const { workspace } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  const registry = createLocalTools({ workspace });
  const patch = lines(
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1 +1 @@',
    '-one',
    '+ONE',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1 @@',
    '+created',
  );
  const prepared = await prepare(registry, 'apply_patch', { patch });
  writeFileSync(join(workspace, 'a.txt'), 'external\n');
  const result = await registry.execute(prepared, context(prepared.call.id));
  assert.equal(result.isError, true);
  assert.match(result.content, /changed after preparation/);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'external\n');
  assert.equal(existsSync(join(workspace, 'new.txt')), false);
});

test('apply_patch rejects protected, escaping and unsupported patches', async () => {
  const { workspace, protectedDir } = createTestWorkspace();
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  mkdirSync(join(workspace, 'sub'));
  symlinkSync(protectedDir, join(workspace, 'sub/service-link'));
  const registry = createLocalTools({ workspace, protectedPaths: [protectedDir] });

  const envPatch = lines(
    '--- a/.env',
    '+++ b/.env',
    '@@ -1 +1 @@',
    '-SECRET=x',
    '+SECRET=y',
  );
  await assert.rejects(callTool(registry, 'apply_patch', { patch: envPatch }), ToolInputError);

  const escapePatch = lines(
    '--- a/../outside.txt',
    '+++ b/../outside.txt',
    '@@ -1 +1 @@',
    '-x',
    '+y',
  );
  await assert.rejects(callTool(registry, 'apply_patch', { patch: escapePatch }), ToolInputError);

  const linkPatch = lines(
    '--- a/sub/service-link/new.txt',
    '+++ b/sub/service-link/new.txt',
    '@@ -0,0 +1 @@',
    '+x',
  );
  await assert.rejects(callTool(registry, 'apply_patch', { patch: linkPatch }), ToolInputError);

  const binaryPatch = lines('GIT binary patch', 'literal 4', 'abc');
  await assert.rejects(callTool(registry, 'apply_patch', { patch: binaryPatch }), ToolInputError);

  const renamePatch = lines('rename from a.txt', 'rename to b.txt');
  await assert.rejects(callTool(registry, 'apply_patch', { patch: renamePatch }), ToolInputError);

  const symlinkModePatch = lines(
    '--- /dev/null',
    '+++ b/link',
    'new file mode 120000',
    '@@ -0,0 +1 @@',
    '+target',
  );
  await assert.rejects(callTool(registry, 'apply_patch', { patch: symlinkModePatch }), ToolInputError);
});
