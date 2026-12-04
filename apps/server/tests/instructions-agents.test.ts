import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { AgentsResolver } from '../src/instructions/agents.ts';

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'helmharness-agents-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

test('AGENTS.md resolves root-to-cwd, nearest last and highest precedence', () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  write(join(workspace, 'AGENTS.md'), '# Root\nroot-rule');
  write(join(workspace, 'a', 'AGENTS.md'), '# A\na-rule');
  write(join(workspace, 'a', 'b', 'AGENTS.md'), '# B\nb-rule');
  write(join(workspace, 'c', 'keep.txt'), 'unrelated');

  const resolver = new AgentsResolver({ workspaceRoot: workspace });
  const deep = resolver.resolve(join(workspace, 'a', 'b'));
  assert.deepEqual(deep.files.map(file => file.relativePath), [
    'AGENTS.md', 'a/AGENTS.md', 'a/b/AGENTS.md',
  ]);
  assert.deepEqual(deep.files.map(file => file.precedence), [0, 1, 2]);
  assert.deepEqual(deep.files.map(file => file.scope), ['.', 'a', 'a/b']);
  assert.ok(deep.text.includes('later files win'));
  assert.ok(deep.text.indexOf('root-rule') < deep.text.indexOf('a-rule'));
  assert.ok(deep.text.indexOf('a-rule') < deep.text.indexOf('b-rule'));

  const shallower = resolver.resolve(join(workspace, 'a'));
  assert.deepEqual(shallower.files.map(file => file.relativePath), ['AGENTS.md', 'a/AGENTS.md']);

  const sibling = resolver.resolve(join(workspace, 'c'));
  assert.deepEqual(sibling.files.map(file => file.relativePath), ['AGENTS.md']);
  assert.ok(!sibling.text.includes('a-rule'));
});

test('AGENTS.md ignores unrelated files, parents and unconfigured user paths', () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  write(join(root, 'AGENTS.md'), 'parent-rule');
  write(join(workspace, 'AGENTS.md'), 'workspace-rule');
  write(join(workspace, 'RULES.md'), 'not-a-rule');
  write(join(workspace, 'a', 'notes.md'), 'not-a-rule');

  const resolver = new AgentsResolver({ workspaceRoot: workspace });
  const result = resolver.resolve(join(workspace, 'a'));
  assert.equal(result.files.length, 1);
  assert.ok(result.text.includes('workspace-rule'));
  assert.ok(!result.text.includes('parent-rule'));
  assert.ok(!result.text.includes('not-a-rule'));

  const userFile = join(root, 'user-agents.md');
  write(userFile, 'user-rule');
  const withUser = new AgentsResolver({
    workspaceRoot: workspace,
    userInstructionFiles: [userFile, join(root, 'missing-user-agents.md')],
  });
  const combined = withUser.resolve(join(workspace, 'a'));
  assert.deepEqual(combined.files.map(file => file.scope), ['global', '.']);
  assert.equal(combined.files[0]?.precedence, 0);
  assert.equal(combined.files[1]?.precedence, 1);
  assert.ok(combined.text.indexOf('user-rule') < combined.text.indexOf('workspace-rule'));
  assert.ok(combined.diagnostics.some(item => item.code === 'missing-file'));
});

test('AGENTS.md skips oversized, binary, invalid UTF-8 and escaping symlink files', () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  write(join(root, 'outside.md'), 'outside-rule');
  write(join(workspace, 'AGENTS.md'), 'base');
  write(join(workspace, 'big', 'AGENTS.md'), 'x'.repeat(4096));
  write(join(workspace, 'binary', 'AGENTS.md'), Buffer.from([0x41, 0x00, 0x42]));
  write(join(workspace, 'invalid', 'AGENTS.md'), Buffer.from([0xff, 0xfe, 0xfd]));
  mkdirSync(join(workspace, 'link'), { recursive: true });
  symlinkSync(join(root, 'outside.md'), join(workspace, 'link', 'AGENTS.md'));

  const resolver = new AgentsResolver({ workspaceRoot: workspace, maxFileBytes: 1024 });
  assert.equal(resolver.resolve(join(workspace, 'big')).files.length, 1);
  const big = resolver.resolve(join(workspace, 'big'));
  assert.ok(big.diagnostics.some(item => item.code === 'too-large'));

  const binary = resolver.resolve(join(workspace, 'binary'));
  assert.equal(binary.files.length, 1);
  assert.ok(binary.diagnostics.some(item => item.code === 'binary-file'));

  const invalid = resolver.resolve(join(workspace, 'invalid'));
  assert.equal(invalid.files.length, 1);
  assert.ok(invalid.diagnostics.some(item => item.code === 'invalid-utf8'));

  const link = resolver.resolve(join(workspace, 'link'));
  assert.equal(link.files.length, 1);
  assert.ok(link.diagnostics.some(item => item.code === 'symlink-escape'));
  assert.ok(!link.text.includes('outside-rule'));
});

test('AGENTS.md re-resolves when cwd changes', () => {
  const root = tempRoot();
  const workspace = join(root, 'workspace');
  write(join(workspace, 'AGENTS.md'), 'root');
  write(join(workspace, 'left', 'AGENTS.md'), 'left');
  write(join(workspace, 'right', 'AGENTS.md'), 'right');
  let cwd = join(workspace, 'left');
  const resolver = new AgentsResolver({ workspaceRoot: workspace, cwd });
  assert.deepEqual(resolver.resolve().files.map(file => file.scope), ['.', 'left']);
  cwd = join(workspace, 'right');
  assert.deepEqual(resolver.resolve(cwd).files.map(file => file.scope), ['.', 'right']);
  assert.ok(!resolver.resolve(cwd).text.includes('left'));
});
