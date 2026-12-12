import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { createLocalTools } from '../src/tools/local-tools.ts';
import { sandboxAvailable } from '../src/execution/index.ts';
import { callTool, cleanupTestWorkspaces, context, createTestWorkspace, prepare } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);
const osSandbox = { skip: !sandboxAvailable() };
const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
const taskId = (content: string): string => {
  const id = /task (task_[0-9a-f-]+)/u.exec(content)?.[1];
  assert.ok(id, content);
  return id;
};

test('macOS workspace-write enforces writes and protected reads in the OS, including symlinks and rename', osSandbox, async () => {
  const { workspace, protectedDir, root } = createTestWorkspace();
  const secret = join(protectedDir, 'fixture.txt');
  writeFileSync(secret, 'not-for-command');
  writeFileSync(join(workspace, '.env'), 'not-for-command');
  symlinkSync(protectedDir, join(workspace, 'linked-private'));
  symlinkSync(root, join(workspace, 'outside-link'));
  const tools = createLocalTools({ workspace, protectedPaths: [protectedDir], executionPolicy: { mode: 'workspace-write', network: 'off' } });
  try {
    const normal = await callTool(tools, 'shell', { command: 'printf allowed > allowed.txt; cat allowed.txt' });
    assert.equal(normal.isError, false, normal.content);
    assert.equal(readFileSync(join(workspace, 'allowed.txt'), 'utf8'), 'allowed');
    for (const command of [
      'printf blocked > ../outside.txt',
      'printf blocked > outside-link/escaped.txt',
      'cat ' + quote(secret),
      'cat linked-private/fixture.txt',
      'cat .env',
      'mv .env moved-env && cat moved-env',
      'printf changed > ' + quote(secret),
    ]) {
      const result = await callTool(tools, 'shell', { command });
      assert.equal(result.isError, true, command + '\n' + result.content);
      assert.doesNotMatch(result.content, /not-for-command/u);
    }
    assert.equal(existsSync(join(root, 'outside.txt')), false);
    assert.equal(existsSync(join(root, 'escaped.txt')), false);
    assert.equal(readFileSync(secret, 'utf8'), 'not-for-command');
    assert.equal(existsSync(join(workspace, '.env')), true);
  } finally { await tools.close(); }
});

test('read-only denies a real write and full-access allows a temporary write outside workspace', osSandbox, async () => {
  const { workspace, root } = createTestWorkspace();
  writeFileSync(join(workspace, 'readable'), 'readable-value');
  const readonly = createLocalTools({ workspace, executionPolicy: { mode: 'read-only', network: 'off' } });
  const full = createLocalTools({ workspace, executionPolicy: { mode: 'full-access', network: 'on' } });
  try {
    const read = await callTool(readonly, 'shell', { command: 'cat readable' });
    assert.equal(read.isError, false, read.content);
    const denied = await callTool(readonly, 'shell', { command: 'printf denied > denied.txt' });
    assert.equal(denied.isError, true, denied.content);
    assert.equal(existsSync(join(workspace, 'denied.txt')), false);
    const allowed = await callTool(full, 'shell', { command: 'printf full > ../full.txt' });
    assert.equal(allowed.isError, false, allowed.content);
    assert.equal(readFileSync(join(root, 'full.txt'), 'utf8'), 'full');
  } finally { await readonly.close(); await full.close(); }
});

test('network off blocks direct loopback TCP while network on reaches only the test-owned server', osSandbox, async () => {
  const { workspace } = createTestWorkspace();
  let requests = 0;
  const server = createServer((_request, response) => { requests += 1; response.end('fixture-network-ok'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const off = createLocalTools({ workspace, executionPolicy: { mode: 'workspace-write', network: 'off' } });
  const on = createLocalTools({ workspace, executionPolicy: { mode: 'workspace-write', network: 'on' } });
  try {
    const command = '/usr/bin/curl --noproxy "*" --max-time 2 -fsS http://127.0.0.1:' + address.port;
    const denied = await callTool(off, 'shell', { command });
    assert.equal(denied.isError, true, denied.content);
    assert.equal(requests, 0, 'no traffic should reach the fixture');
    for (const pty of [false, true]) {
      const started = await callTool(off, 'task_start', { command, pty });
      assert.equal(started.isError, false, started.content);
      const waited = await callTool(off, 'task_wait', { taskId: taskId(started.content), timeoutMs: 3000 });
      assert.match(waited.content, /\[failed\]/u);
      assert.equal(requests, 0, 'background pipe and PTY must also deny network traffic');
    }
    const allowed = await callTool(on, 'shell', { command });
    assert.equal(allowed.isError, false, allowed.content);
    assert.match(allowed.content, /fixture-network-ok/u);
    assert.equal(requests, 1);
  } finally {
    await off.close(); await on.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('pipe and PTY background tasks inherit the same read-only OS policy as foreground shell', osSandbox, async () => {
  const { workspace } = createTestWorkspace();
  const tools = createLocalTools({ workspace, executionPolicy: { mode: 'read-only', network: 'off' } });
  try {
    for (const pty of [false, true]) {
      const started = await callTool(tools, 'task_start', { command: 'printf forbidden > denied-' + pty, pty });
      assert.equal(started.isError, false, started.content);
      const waited = await callTool(tools, 'task_wait', { taskId: taskId(started.content), timeoutMs: 3000 });
      assert.match(waited.content, /\[failed\]/u);
      assert.match(waited.content, /Operation not permitted/u);
      assert.equal(existsSync(join(workspace, 'denied-' + pty)), false);
    }
  } finally { await tools.close(); }
});

test('mutating host policy while approval is pending cannot upgrade old shell or task permissions', osSandbox, async () => {
  const { workspace } = createTestWorkspace();
  const policy = { mode: 'read-only' as 'read-only' | 'full-access', network: 'off' as 'off' | 'on', protectedPaths: [] as string[] };
  const tools = createLocalTools({ workspace, executionPolicy: policy });
  try {
    const shell = await prepare(tools, 'shell', { command: 'printf forbidden > shell-denied' });
    const task = await prepare(tools, 'task_start', { command: 'printf forbidden > task-denied', pty: true });
    policy.mode = 'full-access'; policy.network = 'on'; policy.protectedPaths.push('/new-config-only');
    assert.equal(tools.executionPolicy.mode, 'read-only');
    assert.equal(Object.isFrozen(tools.executionPolicy), true);
    assert.equal(Object.isFrozen(tools.executionPolicy.protectedPaths), true);
    const shellResult = await tools.execute(shell, context(shell.call.id));
    assert.equal(shellResult.isError, true, shellResult.content);
    const taskResult = await tools.execute(task, context(task.call.id));
    const waited = await callTool(tools, 'task_wait', { taskId: taskId(taskResult.content), timeoutMs: 3000 });
    assert.match(waited.content, /\[failed\]/u);
    assert.equal(existsSync(join(workspace, 'shell-denied')), false);
    assert.equal(existsSync(join(workspace, 'task-denied')), false);
  } finally { await tools.close(); }
});

test('substituting a workspace path after approval refuses the command', osSandbox, async () => {
  const { workspace, root } = createTestWorkspace();
  const tools = createLocalTools({ workspace, executionPolicy: { mode: 'workspace-write', network: 'off' } });
  try {
    const call = await prepare(tools, 'shell', { command: 'printf forbidden > escaped' });
    renameSync(workspace, join(root, 'original'));
    mkdirSync(workspace);
    const result = await tools.execute(call, context(call.call.id));
    assert.equal(result.isError, true, result.content);
    assert.match(result.content, /workspace changed/u);
    assert.equal(existsSync(join(workspace, 'escaped')), false);
  } finally { await tools.close(); }
});
