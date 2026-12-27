import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { windowsDacl } from './file-permissions.ts';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { ToolInputError } from '@helmharness/runtime';
import { createLocalTools } from '../src/tools/local-tools.ts';
import {
  callTool, cleanupTestWorkspaces, context, createTestWorkspace, noTemporaryFiles, prepare,
} from './tool-harness.ts';

afterEach(() => cleanupTestWorkspaces());

test('glob finds files by pattern and blocks escaping patterns', async () => {
  const { root, workspace } = createTestWorkspace();
  mkdirSync(join(workspace, 'src/nested'), { recursive: true });
  mkdirSync(join(workspace, 'node_modules/pkg'), { recursive: true });
  writeFileSync(join(workspace, 'README.md'), 'readme');
  writeFileSync(join(workspace, 'src/a.ts'), 'export const a = 1;\n');
  writeFileSync(join(workspace, 'src/nested/c.ts'), 'export const c = 2;\n');
  writeFileSync(join(workspace, 'src/b.js'), 'const b = 1;\n');
  writeFileSync(join(workspace, 'node_modules/pkg/x.ts'), 'export {};\n');
  const outside = join(root, 'outside.ts');
  writeFileSync(outside, 'outside');
  symlinkSync(outside, join(workspace, 'src/outside-link.ts'));
  const registry = createLocalTools({ workspace });

  const found = await callTool(registry, 'glob', { pattern: '**/*.ts', path: 'src' });
  assert.equal(found.isError, false);
  assert.match(found.content, /2 match\(es\)/);
  assert.match(found.content, /^src\/a\.ts$/m);
  assert.match(found.content, /^src\/nested\/c\.ts$/m);
  assert.doesNotMatch(found.content, /outside-link|node_modules|b\.js/);

  const limited = await callTool(registry, 'glob', { pattern: '**/*.ts', path: 'src', limit: 1 });
  assert.match(limited.content, /2 match\(es\)/);
  assert.match(limited.content, /1 more matches omitted/);

  await assert.rejects(callTool(registry, 'glob', { pattern: '../**/*.ts' }), ToolInputError);
  await assert.rejects(callTool(registry, 'glob', { pattern: join('..', '**', '*.ts') }), ToolInputError);
  await assert.rejects(callTool(registry, 'grep', { pattern: 'outside', include: join('..', '*.ts') }), ToolInputError);
  await assert.rejects(callTool(registry, 'glob', { pattern: '/etc/*' }), ToolInputError);
  writeFileSync(join(workspace, 'plain.txt'), 'x');
  await assert.rejects(callTool(registry, 'glob', { pattern: '*', path: 'plain.txt' }), ToolInputError);
});

test('grep searches text with include, fixed and case options', async () => {
  const { root, workspace } = createTestWorkspace();
  mkdirSync(join(workspace, 'src'));
  writeFileSync(join(workspace, 'README.md'), 'alpha\nTODO one\nbeta\n');
  writeFileSync(join(workspace, 'src/a.ts'), 'const TODO = 1;\nconst aXb = 2;\n');
  writeFileSync(join(workspace, 'src/b.js'), '// TODO js\n');
  writeFileSync(join(workspace, '.env'), 'TODO secret\n');
  writeFileSync(join(workspace, 'binary.bin'), Buffer.from([84, 79, 68, 79, 0, 1]));
  writeFileSync(join(workspace, 'big.txt'), 'TODO\n' + 'x'.repeat(2 * 1024 * 1024 + 1));
  const outside = join(root, 'outside.txt');
  writeFileSync(outside, 'TODO outside\n');
  symlinkSync(outside, join(workspace, 'outside-link.txt'));
  const registry = createLocalTools({ workspace });

  const all = await callTool(registry, 'grep', { pattern: 'TODO' });
  assert.equal(all.isError, false);
  assert.match(all.content, /README\.md:2: TODO one/);
  assert.match(all.content, /src\/a\.ts:1: const TODO = 1;/);
  assert.match(all.content, /skipped 1 binary file/);
  assert.match(all.content, /skipped 1 file\(s\) larger than 2 MiB/);
  assert.doesNotMatch(all.content, /secret|outside/);

  const tsOnly = await callTool(registry, 'grep', { pattern: 'TODO', include: '**/*.ts' });
  assert.match(tsOnly.content, /src\/a\.ts/);
  assert.doesNotMatch(tsOnly.content, /README|b\.js/);

  const fixed = await callTool(registry, 'grep', { pattern: 'aXb', fixed: true, path: 'src/a.ts' });
  assert.match(fixed.content, /aXb = 2/);
  const regex = await callTool(registry, 'grep', { pattern: 'a.b', path: 'src/a.ts' });
  assert.match(regex.content, /aXb = 2/);
  const insensitive = await callTool(registry, 'grep', { pattern: 'todo', ignoreCase: true, path: 'README.md' });
  assert.match(insensitive.content, /TODO one/);

  const capped = await callTool(registry, 'grep', { pattern: 'TODO', maxMatches: 1 });
  assert.match(capped.content, /match limit reached/);
  await assert.rejects(callTool(registry, 'grep', { pattern: '[' }), ToolInputError);
});

test('edit replaces one unique match atomically and detects concurrent changes', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace });
  const file = join(workspace, 'note.txt');
  writeFileSync(file, 'alpha\nbeta\nalpha\n');
  chmodSync(file, 0o640);
  // Windows exposes the read-only bit through chmod. Compare the exact
  // on-disk mode across replacement and keep the POSIX 0640 requirement.
  const initialMode = statSync(file).mode & 0o777;
  const initialDacl = process.platform === 'win32' ? windowsDacl(file) : null;
  if (process.platform !== 'win32') assert.equal(initialMode, 0o640);

  const edited = await callTool(registry, 'edit', { path: 'note.txt', oldText: 'beta', newText: '$&X' });
  assert.equal(edited.isError, false);
  assert.equal(readFileSync(file, 'utf8'), 'alpha\n$&X\nalpha\n');
  assert.equal(statSync(file).mode & 0o777, initialMode);
  if (initialDacl !== null) assert.ok(windowsDacl(file) === initialDacl, 'Windows DACL preserved');
  assert.equal(noTemporaryFiles(workspace), true);

  await assert.rejects(
    callTool(registry, 'edit', { path: 'note.txt', oldText: 'missing', newText: 'x' }),
    ToolInputError,
  );
  await assert.rejects(
    callTool(registry, 'edit', { path: 'note.txt', oldText: 'alpha', newText: 'x' }),
    ToolInputError,
  );
  await assert.rejects(
    callTool(registry, 'edit', { path: '.env', oldText: 'x', newText: 'y' }),
    ToolInputError,
  );
  await assert.rejects(
    callTool(registry, 'edit', { path: '../escape.txt', oldText: 'x', newText: 'y' }),
    ToolInputError,
  );

  const prepared = await prepare(registry, 'edit', { path: 'note.txt', oldText: '$&X', newText: 'changed' });
  writeFileSync(file, 'external change\n');
  const concurrent = await registry.execute(prepared, context(prepared.call.id));
  assert.equal(concurrent.isError, true);
  assert.match(concurrent.content, /changed after preparation/);
  assert.equal(readFileSync(file, 'utf8'), 'external change\n');

  writeFileSync(join(workspace, 'binary.bin'), Buffer.from([0, 1, 2]));
  await assert.rejects(
    callTool(registry, 'edit', { path: 'binary.bin', oldText: 'x', newText: 'y' }),
    ToolInputError,
  );

  const swap = join(workspace, 'swap.txt');
  const outside = join(workspace, '..', 'outside-swap.txt');
  writeFileSync(swap, 'before\n');
  writeFileSync(outside, 'outside\n');
  const swapped = await prepare(registry, 'edit', { path: 'swap.txt', oldText: 'before', newText: 'after' });
  rmSync(swap);
  symlinkSync(outside, swap);
  await assert.rejects(registry.execute(swapped, context(swapped.call.id)), ToolInputError);
  assert.equal(readFileSync(outside, 'utf8'), 'outside\n');
});
