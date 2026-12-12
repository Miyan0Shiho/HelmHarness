import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { launchExecution, executionEnvironment, snapshotExecutionPolicy } from '../src/execution/index.ts';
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

test('unsupported OS sandbox fails closed before spawning, including full-access with network off', () => {
  const { workspace } = createTestWorkspace();
  const marker = join(workspace, 'must-not-exist');
  const policies = [
    snapshotExecutionPolicy(workspace, { mode: 'read-only', network: 'off' }),
    snapshotExecutionPolicy(workspace, { mode: 'workspace-write', network: 'off' }),
    snapshotExecutionPolicy(workspace, { mode: 'full-access', network: 'off' }),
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
