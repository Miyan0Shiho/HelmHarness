import assert from 'node:assert/strict';
import type { Socket } from 'node:net';
import { ToolInputError } from '@helmharness/runtime';
import { afterEach, test } from 'node:test';
import { createLocalTools } from '../src/tools/local-tools.ts';
import {
  executionEnvironment, killExecutionGroup, launchExecution, sandboxAvailable, snapshotExecutionPolicy, type ExecutionPolicy,
} from '../src/execution/index.ts';
import { assertDead, callTool, cleanupTestWorkspaces, context, createTestWorkspace, prepare, startBackgroundSleep, waitUntil, waitUntilDead } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);
const taskId = (content: string): string => {
  const id = /task (task_[0-9a-f-]+)/u.exec(content)?.[1];
  assert.ok(id, content);
  return id;
};
const pidFrom = (content: string): number => {
  const pid = Number(/pid=(\d+)/u.exec(content)?.[1]);
  assert.ok(pid > 0, content);
  return pid;
};

async function checkInteractiveTerminal(executionPolicy?: ExecutionPolicy) {
  const { workspace } = createTestWorkspace();
  const tools = createLocalTools({ workspace, ...(executionPolicy ? { executionPolicy } : {}) });
  try {
    const started = await callTool(tools, 'task_start', {
      // A resize interrupts the first MSYS read with status 128 (SIGWINCH).
      command: 'test -t 0 && test -t 1 && test -t 2 || exit 9; printf "TTY-READY\\n"; stty size; ' +
        'read line || { [ "$?" -eq 128 ] && read line; } || exit 8; stty size; printf "received:%s\\n" "$line"',
      pty: true, cols: 91, rows: 33,
    });
    assert.equal(started.isError, false, started.content);
    assert.match(started.content, /terminal: PTY 91x33/u);
    const id = taskId(started.content);
    assert.equal(await waitUntil(async () => (await callTool(tools, 'task_read', { taskId: id })).content.includes('33 91')), true);
    const resized = await callTool(tools, 'task_resize', { taskId: id, cols: 118, rows: 41 });
    assert.equal(resized.isError, false, resized.content);
    assert.match(resized.content, /terminal: PTY 118x41/u);
    const input = await callTool(tools, 'task_input', {
      taskId: id, text: process.platform === 'win32' ? 'hello-terminal\r' : 'hello-terminal\n',
    });
    assert.equal(input.isError, false, input.content);
    const waited = await callTool(tools, 'task_wait', { taskId: id, timeoutMs: 3000 });
    assert.match(waited.content, /\[completed\]/u);
    assert.match(waited.content, /TTY-READY/u);
    assert.match(waited.content, /41 118/u);
    assert.match(waited.content, /received:hello-terminal/u);
    const late = await callTool(tools, 'task_resize', { taskId: id, cols: 80, rows: 24 });
    assert.equal(late.isError, true);
    assert.match(late.content, /already ended/u);
  } finally { await tools.close(); }
}

test('PTY provides real isatty, terminal dimensions, resize and interactive input under workspace policy', { skip: !sandboxAvailable() }, async () => {
  await checkInteractiveTerminal({ mode: 'workspace-write', network: 'off' });
});

test('unrestricted PTY runs a real terminal with resize and input', async () => {
  await checkInteractiveTerminal();
});

test('PTY eof sends terminal EOT without falsely reporting a closed pipe', async () => {
  const { workspace } = createTestWorkspace();
  const tools = createLocalTools({ workspace });
  try {
    const started = await callTool(tools, 'task_start', { command: 'printf "ready\\n"; cat; printf "eof-received\\n"', pty: true });
    const id = taskId(started.content);
    assert.equal(await waitUntil(async () =>
      (await callTool(tools, 'task_read', { taskId: id })).content.split('--- output ---')[1]?.includes('ready') === true), true);
    const input = await callTool(tools, 'task_input', { taskId: id, text: '', eof: true });
    assert.equal(input.isError, false, input.content);
    assert.match(input.content, /sent EOT/u);
    const waited = await callTool(tools, 'task_wait', { taskId: id, timeoutMs: 3000 });
    assert.match(waited.content, /eof-received/u);
    assert.match(waited.content, /\[completed\]/u);
  } finally { await tools.close(); }
});

test('PTY stop cleans shell and its background process group even when TERM is ignored', async () => {
  const { workspace } = createTestWorkspace();
  const tools = createLocalTools({ workspace, taskGraceMs: 100 });
  try {
    const started = await callTool(tools, 'task_start', { command: 'trap "" HUP TERM; ' + startBackgroundSleep('child:') + '; wait', pty: true });
    const id = taskId(started.content);
    const parent = pidFrom(started.content);
    let child = 0;
    assert.equal(await waitUntil(async () => {
      const output = await callTool(tools, 'task_read', { taskId: id });
      child = Number(/child:(\d+)/u.exec(output.content)?.[1]);
      return child > 0;
    }), true);
    assert.doesNotThrow(() => process.kill(child, 0));
    const stopped = await callTool(tools, 'task_stop', { taskId: id });
    assert.equal(stopped.isError, false, stopped.content);
    assert.match(stopped.content, /\[stopped\]/u);
    assertDead(await waitUntilDead(parent), 'PTY shell should be dead');
    assertDead(await waitUntilDead(child), 'PTY background child should be dead');
  } finally { await tools.close(); }
});

test('PTY cleanup includes interactive job-control groups', async () => {
  const { workspace } = createTestWorkspace();
  const tools = createLocalTools({ workspace, taskGraceMs: 100 });
  try {
    const script = 'trap "" HUP TERM; ' + startBackgroundSleep('job:', '/bin/sh -c \'trap "" HUP TERM; sleep 30\'') + '; wait';
    const command = '/bin/bash --noprofile --norc -i -c ' + "'" + script.replaceAll("'", "'\\''") + "'";
    const started = await callTool(tools, 'task_start', { command, pty: true });
    const id = taskId(started.content);
    let child = 0;
    assert.equal(await waitUntil(async () => {
      child = Number(/job:(\d+)/u.exec((await callTool(tools, 'task_read', { taskId: id })).content)?.[1]);
      return child > 0;
    }), true);
    assert.doesNotThrow(() => process.kill(child, 0));
    await callTool(tools, 'task_stop', { taskId: id });
    assertDead(await waitUntilDead(child), 'job-control child in a separate process group should be dead');
  } finally { await tools.close(); }
});

test('PTY timeout and registry close release owned processes; cancellation before start launches nothing', async () => {
  const { workspace } = createTestWorkspace();
  const tools = createLocalTools({ workspace, taskGraceMs: 100 });
  try {
    const aborted = new AbortController(); aborted.abort();
    const cancelled = await callTool(tools, 'task_start', { command: 'sleep 30', pty: true }, aborted.signal);
    assert.equal(cancelled.isError, true);
    assert.match((await callTool(tools, 'task_list', {})).content, /No background tasks/u);
    const timed = await callTool(tools, 'task_start', { command: 'sleep 30', pty: true, timeoutMs: 100 });
    const timedPid = pidFrom(timed.content);
    const waited = await callTool(tools, 'task_wait', { taskId: taskId(timed.content), timeoutMs: 3000 });
    assert.match(waited.content, /\[timed-out\]/u);
    assertDead(await waitUntilDead(timedPid), 'timed-out PTY should be dead');
    const active = await callTool(tools, 'task_start', { command: 'sleep 30', pty: true });
    const pid = pidFrom(active.content);
    await tools.close();
    assertDead(await waitUntilDead(pid), 'registry close should terminate PTY');
  } finally { await tools.close(); }
});

if (process.platform === 'win32') {
  test('a terminated ConPTY releases its public exit event even if the output relay stays half-open', async () => {
    const { workspace } = createTestWorkspace();
    const handle = launchExecution({
      command: 'echo terminal-ready; sleep 30', cwd: workspace, shellPath: '/bin/sh',
      environment: executionEnvironment(process.env), policy: snapshotExecutionPolicy(workspace), pty: true,
    });
    assert.equal(handle.kind, 'pty');
    const { terminal } = handle;
    // Exercise the real native process and node-pty relay. Suppress automatic
    // half-close on EOF to make the delayed-close ordering deterministic.
    const agent = (terminal as typeof terminal & { _agent: { outSocket: Socket; exitCode?: number } })._agent;
    let text = '';
    let exited = false;
    terminal.onData(chunk => { text += chunk; });
    terminal.onExit(() => { exited = true; });
    try {
      agent.outSocket.allowHalfOpen = true;
      assert.ok(await waitUntil(() => text.includes('terminal-ready')));
      assert.equal(agent.exitCode, undefined);
      assert.equal(exited, false);
      killExecutionGroup(handle, 'SIGTERM');
      assert.ok(await waitUntil(() => exited, 150, 20), 'the native exit did not reach node-pty');
      assert.equal(typeof agent.exitCode, 'number');
      assert.ok(agent.outSocket.destroyed);
      assertDead(await waitUntilDead(handle.pid), 'the actual Windows supervisor must have exited');
    } finally {
      killExecutionGroup(handle, 'SIGKILL');
      agent.outSocket.destroy();
    }
  });
}

test('normal PTY exit cleans its remaining background children', async () => {
  const { workspace } = createTestWorkspace();
  const tools = createLocalTools({ workspace });
  try {
    const started = await callTool(tools, 'task_start', {
      command: 'trap "" HUP; ' + startBackgroundSleep('orphan:', 'sleep 30 >/dev/null 2>&1'), pty: true,
    });
    const id = taskId(started.content);
    const waited = await callTool(tools, 'task_wait', { taskId: id, timeoutMs: 3000 });
    assert.match(waited.content, /\[completed\]/u);
    const child = Number(/orphan:(\d+)/u.exec(waited.content)?.[1]);
    assert.ok(child > 0, waited.content);
    assertDead(await waitUntilDead(child), 'normal terminal exit should clean its remaining child');
  } finally { await tools.close(); }
});

test('resize rejects pipe tasks, cross-session ids, invalid sizes and post-approval mutations', async () => {
  const { workspace } = createTestWorkspace();
  const tools = createLocalTools({ workspace });
  const other = createLocalTools({ workspace });
  try {
    const started = await callTool(tools, 'task_start', { command: 'sleep 30' });
    const id = taskId(started.content);
    const pipe = await callTool(tools, 'task_resize', { taskId: id, cols: 80, rows: 24 });
    assert.equal(pipe.isError, true);
    assert.match(pipe.content, /does not have a PTY/u);
    await assert.rejects(callTool(other, 'task_resize', { taskId: id, cols: 80, rows: 24 }), ToolInputError);
    await assert.rejects(callTool(tools, 'task_start', { command: 'true', cols: 80 }), ToolInputError);
    await assert.rejects(callTool(tools, 'task_start', { command: 'true', pty: true, rows: 0 }), ToolInputError);
    const prepared = await prepare(tools, 'task_start', { command: 'true', pty: false });
    await assert.rejects(tools.execute({ ...prepared, input: { command: 'true', pty: true } }, context(prepared.call.id)), ToolInputError);
  } finally { await tools.close(); await other.close(); }
});
