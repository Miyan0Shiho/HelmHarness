import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { PermissionMode } from '@helmharness/contracts';
import { PermissionManager, isSafeReadOnlyShellCommand, suggestRulePattern } from '../src/permissions/index.ts';

function fixture(t: TestContext, mode: PermissionMode) {
  const dir = mkdtempSync(join(tmpdir(), 'hh-perm-eval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manager = new PermissionManager(dir);
  const sessionId = 'example';
  manager.setMode(sessionId, mode);
  const check = (toolName: string, input: Record<string, string> = {}, requiresApproval = true) =>
    manager.evaluate({ sessionId, toolName, input, definitionRequiresApproval: requiresApproval }).kind;
  return { manager, check, sessionId };
}

test('starting, resuming or redirecting a goal always requires a fresh user decision outside Plan', t => {
  for (const mode of ['ask', 'auto-edit', 'sandbox-auto'] as const) {
    const { manager, sessionId, check } = fixture(t, mode);
    manager.addRule(sessionId, { tool: '*', scope: 'session', effect: 'allow' });
    for (const action of ['create', 'resume', 'edit']) {
      const toolName = action === 'create' ? 'create_goal' : 'update_goal';
      assert.deepEqual(manager.evaluate({ sessionId, toolName, input: { action }, definitionRequiresApproval: false }),
        { kind: 'ask', userOnly: true });
    }
    for (const action of ['pause', 'progress', 'blocked', 'complete']) {
      assert.equal(check('update_goal', { action }, false), 'allow');
    }
    manager.addRule(sessionId, { tool: 'create_goal', scope: 'session', effect: 'deny' });
    assert.equal(check('create_goal', {}, false), 'deny');
  }
});

test('Plan blocks state changes independently of approval metadata or explicit allows', t => {
  const { manager, sessionId, check } = fixture(t, 'plan');
  manager.addRule(sessionId, { tool: '*', scope: 'session', effect: 'allow' });
  for (const tool of ['memory_note', 'create_goal', 'update_goal', 'artifact_publish', 'run_code', 'unknown_tool']) {
    assert.equal(check(tool, {}, false), 'deny', tool);
    assert.equal(check(tool), 'deny', tool);
  }
  assert.equal(check('task_start', { command: 'pwd' }), 'deny');
  assert.equal(check('shell', { command: 'pwd' }), 'allow');
  for (const tool of ['read_file', 'ask_user', 'get_goal', 'memory_search']) {
    assert.equal(check(tool, {}, false), 'allow', tool);
  }
});

test('Plan preserves required approvals for remote reads', t => {
  const { check, manager, sessionId } = fixture(t, 'plan');
  for (const tool of ['web_search', 'web_fetch', 'read_mcp_resource']) {
    assert.equal(check(tool), 'ask', tool);
  }
  manager.addRule(sessionId, { tool: 'web_*', scope: 'session', effect: 'deny' });
  assert.equal(check('web_search'), 'deny');
});

test('only recognized read-only forms qualify for automatic shell approval', t => {
  const { check } = fixture(t, 'auto-edit');
  for (const command of ['pwd', 'ls -la', 'cat README.md', 'git status --short', 'git log -n 5', 'git diff --stat', 'node -v']) {
    assert.equal(isSafeReadOnlyShellCommand(command), true, command);
    assert.equal(check('shell', { command }), 'allow');
  }
  for (const command of ['git branch feature', 'git tag v2', 'git log --output=log.txt', 'env node -v', 'date -s today',
    'find . -fprint report', 'rg --pre filter pattern', 'git diff | cat', 'git status\nls', 'echo $HOME']) {
    assert.equal(isSafeReadOnlyShellCommand(command), false, command);
    assert.equal(check('shell', { command }), 'ask');
  }
  assert.equal(check('task_start', { command: 'git status' }), 'ask');
});

test('suggested shell rules end at argument boundaries and cannot silently include another command', t => {
  const { manager, sessionId, check } = fixture(t, 'ask');
  const pattern = suggestRulePattern('shell', { command: 'pnpm test --filter runtime' });
  assert.equal(pattern, 'pnpm test');
  manager.addRule(sessionId, { effect: 'allow', tool: 'shell', pattern, scope: 'persistent' });
  assert.equal(check('shell', { command: 'pnpm test' }), 'allow');
  assert.equal(check('shell', { command: 'pnpm test --filter contracts' }), 'allow');
  for (const command of ['pnpm tester', 'pnpm test && git status', 'pnpm test > report.txt', 'pnpm test\nls']) {
    assert.equal(check('shell', { command }), 'ask');
  }
  assert.equal(suggestRulePattern('shell', { command: 'git status && git diff' }), undefined);
});

test('a literal permission target does not include filenames or domains sharing a prefix', t => {
  const { manager, sessionId, check } = fixture(t, 'ask');
  for (const [tool, field, pattern] of [
    ['write_file', 'path', 'notes.md'], ['web_fetch', 'url', 'https://site.example'],
  ] as const) {
    manager.addRule(sessionId, { effect: 'allow', tool, pattern, scope: 'session' });
    assert.equal(check(tool, { [field]: pattern }), 'allow');
    assert.equal(check(tool, { [field]: pattern + '.other' }), 'ask');
  }
});

test('path globs match normalized paths only and do not treat a literal marker as wildcard syntax', t => {
  const { manager, sessionId, check } = fixture(t, 'ask');
  manager.addRule(sessionId, { effect: 'allow', tool: 'write_file', pattern: 'src/**', scope: 'persistent' });
  manager.addRule(sessionId, { effect: 'deny', tool: 'write_file', pattern: 'src/private/*', scope: 'session' });
  manager.addRule(sessionId, { effect: 'allow', tool: 'write_file', pattern: '__DOUBLE_STAR__', scope: 'session' });
  assert.equal(check('write_file', { path: './src/new/a.ts' }), 'allow');
  assert.equal(check('write_file', { path: 'src/private/a.ts' }), 'deny');
  assert.equal(check('write_file', { path: 'src/new/../private/a.ts' }), 'deny');
  assert.equal(check('write_file', { path: 'src/../outside.txt' }), 'ask');
  assert.equal(check('write_file', { path: 'other.txt' }), 'ask');
  if (process.platform === 'win32') assert.equal(check('write_file', { path: 'src\\private\\a.ts' }), 'deny');
});
