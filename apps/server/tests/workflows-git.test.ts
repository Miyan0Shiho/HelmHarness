import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { ToolRegistry } from '@helmharness/runtime';
import { collectReview, ManagedWorktrees, readonlyReviewTools, reviewInstructions } from '../src/workflows/index.ts';

const directories: string[] = [];
function directory(): string { const path = mkdtempSync(join(tmpdir(), 'helm-workflows-')); directories.push(path); return path; }
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
function git(cwd: string, ...args: string[]): string { return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).trim(); }
function repository(): string {
  const path = directory(); git(path, 'init', '-b', 'main'); git(path, 'config', 'user.email', 'test@localhost'); git(path, 'config', 'user.name', 'Test');
  writeFileSync(join(path, 'file.txt'), 'one\n'); git(path, 'add', '.'); git(path, 'commit', '-m', 'initial'); return path;
}

test('managed worktree starts from resolved commit and preserves dirty source; removal refuses changes', async () => {
  const cwd = repository();
  const base = git(cwd, 'rev-parse', 'HEAD');
  writeFileSync(join(cwd, 'file.txt'), 'source uncommitted\n');
  const manager = new ManagedWorktrees({ root: join(directory(), 'worktrees') });
  const created = await manager.create({ cwd, name: 'test-task' });
  assert.equal(created.sourceDirty, true);
  assert.equal(created.baseCommit, base);
  assert.match(created.branch, /^codex\/test-task-/u);
  assert.equal(readFileSync(join(created.path, 'file.txt'), 'utf8'), 'one\n');
  assert.equal(readFileSync(join(cwd, 'file.txt'), 'utf8'), 'source uncommitted\n');
  assert.equal(git(cwd, 'branch', '--show-current'), 'main');
  const restarted = new ManagedWorktrees({ root: manager.root });
  assert.deepEqual(await restarted.list(), [created]);
  writeFileSync(join(created.path, 'new.txt'), 'preserve');
  await assert.rejects(restarted.remove(created.id), /preserve worktree changes/u);
  assert.equal(existsSync(join(created.path, 'new.txt')), true);
  rmSync(join(created.path, 'new.txt'));
  await restarted.remove(created.id);
  assert.equal(existsSync(created.path), false);
  assert.deepEqual(await restarted.list(), []);
  assert.equal(git(cwd, 'rev-parse', created.branch), base);
});

test('worktree rejects non-Git, invalid refs and path-shaped names without creating checkout', async () => {
  const manager = new ManagedWorktrees({ root: join(directory(), 'worktrees') });
  await assert.rejects(manager.create({ cwd: directory() }), /not a Git/u);
  const cwd = repository();
  await assert.rejects(manager.create({ cwd, from: '--output=evil' }));
  await assert.rejects(manager.create({ cwd, from: 'does-not-exist' }));
  await assert.rejects(manager.create({ cwd, name: '../outside' }));
  assert.deepEqual(await manager.list(), []);
});

test('worktree checkout suppresses repository hooks and custom smudge process', async () => {
  const cwd = repository();
  const marker = join(directory(), 'executed');
  git(cwd, 'config', 'filter.probe.smudge', 'touch ' + marker);
  git(cwd, 'config', 'filter.probe.clean', 'cat');
  writeFileSync(join(cwd, '.gitattributes'), '*.txt filter=probe\n');
  git(cwd, 'add', '.'); git(cwd, 'commit', '-m', 'filter');
  const hooks = join(cwd, '.git', 'hooks'); mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o755 });
  const manager = new ManagedWorktrees({ root: join(directory(), 'worktrees') });
  const created = await manager.create({ cwd });
  assert.equal(existsSync(marker), false);
  assert.equal(readFileSync(join(created.path, 'file.txt'), 'utf8'), 'one\n');
  await manager.remove(created.id);
});

test('review supports uncommitted, commit including root, and merge-base targets without modifying repository', async () => {
  const cwd = repository();
  const initial = git(cwd, 'rev-parse', 'HEAD');
  const rootReview = await collectReview({ cwd, target: { kind: 'commit', commit: initial } });
  assert.equal(rootReview.baseCommit, null);
  assert.match(rootReview.diff, /\+one/u);
  writeFileSync(join(cwd, 'file.txt'), 'two\n'); git(cwd, 'add', '.'); git(cwd, 'commit', '-m', 'second');
  const current = git(cwd, 'rev-parse', 'HEAD');
  const baseReview = await collectReview({ cwd, target: { kind: 'base', base: initial } });
  assert.equal(baseReview.headCommit, current);
  assert.equal(baseReview.baseCommit, initial);
  assert.deepEqual(baseReview.files, ['file.txt']);
  const commitReview = await collectReview({ cwd, target: { kind: 'commit', commit: current } });
  assert.equal(commitReview.baseCommit, initial);
  writeFileSync(join(cwd, 'file.txt'), 'three\n');
  writeFileSync(join(cwd, 'new.txt'), 'untracked content');
  writeFileSync(join(cwd, '.env'), 'SECRET=private');
  const before = git(cwd, 'status', '--porcelain=v1');
  const review = await collectReview({ cwd, target: { kind: 'uncommitted' } });
  assert.match(review.diff, /\+three/u);
  assert.deepEqual([...review.files].sort(), ['file.txt', 'new.txt']);
  assert.equal(review.untracked[0]?.content, 'untracked content');
  assert.equal(reviewInstructions(review).includes('SECRET=private'), false);
  assert.match(reviewInstructions(review), /read-only review/u);
  assert.equal(git(cwd, 'status', '--porcelain=v1'), before);
});

test('review capability wrapper blocks writes, shell and disguised read names at prepare and execute', async () => {
  const effects: string[] = [];
  const registry: ToolRegistry = {
    list: () => ['read_file', 'shell', 'write_file', 'mcp_read_looking_name'].map(name => ({ name, description: name, inputSchema: {}, requiresApproval: name === 'shell' || name === 'write_file' })),
    async prepare(call, input) { return { call, input }; },
    async execute(prepared, context) { effects.push(prepared.call.name); assert.equal(context.invokeTool, undefined); return { content: 'read', isError: false }; },
  };
  const tools = readonlyReviewTools(registry);
  assert.deepEqual(tools.list().map(tool => tool.name), ['read_file']);
  const context = { runId: 'run', sessionId: 'session', toolCallId: 'read', signal: new AbortController().signal };
  for (const name of ['shell', 'write_file', 'mcp_read_looking_name']) await assert.rejects(tools.prepare({ id: name, name, argumentsJson: '{}' }, {}));
  await assert.rejects(tools.execute({ call: { id: 'read', name: 'read_file', argumentsJson: '{}' }, input: {} }, context));
  const prepared = await tools.prepare({ id: 'read', name: 'read_file', argumentsJson: '{}' }, {});
  assert.equal((await tools.execute(prepared, context)).content, 'read');
  assert.deepEqual(effects, ['read_file']);
});

test('merge review compares against the recorded first parent', async () => {
  const cwd = repository();
  const parent = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'checkout', '-qb', 'feature');
  writeFileSync(join(cwd, 'feature.txt'), 'merged content\n');
  git(cwd, 'add', '.'); git(cwd, 'commit', '-m', 'feature');
  git(cwd, 'checkout', '-q', 'main');
  git(cwd, 'merge', '--no-ff', 'feature', '-m', 'merge');
  const review = await collectReview({ cwd, target: { kind: 'commit', commit: 'HEAD' } });
  assert.equal(review.baseCommit, parent);
  assert.deepEqual(review.files, ['feature.txt']);
  assert.match(review.diff, /\+merged content/u);
});
