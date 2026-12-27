import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { launchExecution, executionEnvironment, sandboxAvailable, snapshotExecutionPolicy } from '../src/execution/index.ts';
import { windowsCommand } from '../src/execution/windows-command.ts';
import { createLocalTools } from '../src/tools/local-tools.ts';
import { callTool, cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

test('ambient execution environment is an allowlist and every credential-like name is removed', () => {
  const input = { PATH: '/usr/bin:/bin', HOME: '/tmp', LANG: 'C', LC_ALL: 'C',
    OPENAI_API_KEY: 'fixture', CUSTOM_TOKEN: 'fixture', PASSWORD: 'fixture', INTERNAL_VALUE: 'not-needed', NODE_OPTIONS: '--inspect' };
  assert.deepEqual(executionEnvironment(input), { PATH: '/usr/bin:/bin', HOME: '/tmp', LANG: 'C', LC_ALL: 'C' });
  const explicit = executionEnvironment(input, true);
  assert.equal(explicit.INTERNAL_VALUE, 'not-needed');
  assert.equal(explicit.CUSTOM_TOKEN, undefined);
  assert.equal(explicit.OPENAI_API_KEY, undefined);
  assert.equal(explicit.PASSWORD, undefined);
  assert.equal(explicit.NODE_OPTIONS, undefined);
});

test('Windows folds Path into one PATH and filters mixed-case loaders without changing explicit custom names', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(original);
  try {
    Object.defineProperty(process, 'platform', { ...original, value: 'win32' });
    const source = { Path: 'host-tools', Node_Options: '--inspect', Bash_Env: 'startup.sh', userValue: 'explicit' };
    assert.deepEqual(executionEnvironment(source), { PATH: 'host-tools' });
    assert.deepEqual(executionEnvironment(source, true), { PATH: 'host-tools', userValue: 'explicit' });
    assert.deepEqual(executionEnvironment({ ...source, PATH: 'override' }), { PATH: 'override' });
    assert.deepEqual(executionEnvironment({ PATH: 'override', ...source }), { PATH: 'override' });
    assert.equal(source.Path, 'host-tools');
  } finally { Object.defineProperty(process, 'platform', original); }
});

test('shell and background process never inherit server secrets or arbitrary ambient variables', async () => {
  const { workspace } = createTestWorkspace();
  const keys = ['HELMHARNESS_EXECUTION_CANARY', 'HELMHARNESS_CUSTOM_API_KEY'];
  const saved = keys.map(key => process.env[key]);
  process.env.HELMHARNESS_EXECUTION_CANARY = 'ambient-canary-value';
  process.env.HELMHARNESS_CUSTOM_API_KEY = 'ambient-secret-value';
  const tools = createLocalTools({ workspace });
  try {
    const command = 'printf "visible|%s|%s" "$HELMHARNESS_EXECUTION_CANARY" "$HELMHARNESS_CUSTOM_API_KEY"';
    const shell = await callTool(tools, 'shell', { command });
    assert.equal(shell.isError, false, shell.content);
    assert.match(shell.content, /visible\|\|/u);
    const started = await callTool(tools, 'task_start', { command });
    const id = /task (task_[0-9a-f-]+)/u.exec(started.content)?.[1];
    assert.ok(id, started.content);
    const waited = await callTool(tools, 'task_wait', { taskId: id, timeoutMs: 3000 });
    assert.match(waited.content, /visible\|\|/u);
  } finally {
    await tools.close();
    keys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
  }
});

test('the launcher rejects sibling directories using the native separator before starting a process', () => {
  const { workspace, protectedDir } = createTestWorkspace();
  assert.throws(() => launchExecution({
    command: 'exit 0', cwd: protectedDir, shellPath: '/bin/sh', environment: {},
    policy: snapshotExecutionPolicy(workspace),
  }), /cwd escapes the policy workspace/u);
});

if (process.platform === 'win32') {
  test('Windows command host avoids executable search and workspace-supplied interpreters', () => {
    const { workspace } = createTestWorkspace();
    for (const name of ['sh.exe', 'python.exe']) writeFileSync(join(workspace, name), 'fixture');
    for (const shell of ['sh.exe', join(workspace, 'sh.exe')]) {
      assert.throws(() => windowsCommand(workspace, shell, 'exit 0', { PATH: workspace }), /trusted absolute shell/u);
    }
    const launch = windowsCommand(workspace, '/bin/sh', 'exit 0', { PATH: workspace });
    assert.notEqual(launch.file, join(workspace, 'python.exe'));
    assert.notEqual(launch.cwd, workspace);
    assert.deepEqual(launch.args.slice(0, 3), ['-I', '-S', '-B']);
    assert.match(launch.args.at(-2) ?? '', /[\\/]Git[\\/]usr[\\/]bin[\\/]sh\.exe$/iu);
  });
}

if (!sandboxAvailable()) {
  test('real protected tools refuse foreground, pipe and PTY before launch or log allocation', async () => {
    const { workspace, root, protectedDir } = createTestWorkspace();
    const taskLogDir = join(root, 'logs');
    const registry = createLocalTools({ workspace, protectedPaths: [protectedDir], taskLogDir });
    try {
      const command = 'echo forbidden > marker';
      const results = [
        await callTool(registry, 'shell', { command }),
        await callTool(registry, 'task_start', { command }),
        await callTool(registry, 'task_start', { command, pty: true }),
      ];
      for (const result of results) {
        assert.equal(result.isError, true);
        assert.match(result.content, /OS sandbox unavailable.*Execution refused/u);
      }
      assert.equal(existsSync(join(workspace, 'marker')), false);
      assert.equal(existsSync(taskLogDir), false);
      assert.match((await callTool(registry, 'task_list', {})).content, /No background tasks/u);
    } finally { await registry.close(); }
  });
}

test('unsupported OS sandbox fails closed before spawning, including full-access with network off', () => {
  const { workspace } = createTestWorkspace();
  const marker = join(workspace, 'must-not-exist');
  const policies = [
    snapshotExecutionPolicy(workspace, { mode: 'read-only', network: 'off' }),
    snapshotExecutionPolicy(workspace, { mode: 'workspace-write', network: 'off' }),
    snapshotExecutionPolicy(workspace, { mode: 'full-access', network: 'off' }),
    snapshotExecutionPolicy(workspace, { mode: 'full-access', network: 'on' }),
    snapshotExecutionPolicy(workspace, undefined, [join(workspace, '.helmharness')]),
  ];
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(original);
  try {
    Object.defineProperty(process, 'platform', { ...original, value: 'unsupported-test-os' });
    for (const policy of policies) {
      assert.throws(() => launchExecution({ command: 'touch must-not-exist', cwd: workspace,
        shellPath: '/bin/sh', environment: {}, policy }), /OS sandbox unavailable.*Execution refused/u);
    }
    assert.equal(existsSync(marker), false);
  } finally { Object.defineProperty(process, 'platform', original); }
});
