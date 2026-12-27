import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { ToolInputError } from '@helmharness/runtime';
import { createLocalTools } from '../src/tools/local-tools.ts';
import { assertPrivateFile } from './file-permissions.ts';
import {
  assertDead, callTool, cleanupTestWorkspaces, context, createTestWorkspace, prepare, startBackgroundSleep, waitUntil, waitUntilDead,
} from './tool-harness.ts';

afterEach(() => cleanupTestWorkspaces());

function taskIdFrom(content: string): string {
  const match = /task (task_[0-9a-f-]+)/u.exec(content);
  assert.ok(match, 'expected a task id in: ' + content);
  return match[1] as string;
}

function pidFrom(content: string): number {
  const match = /pid=(\d+)/u.exec(content);
  assert.ok(match, 'expected a pid in: ' + content);
  return Number(match[1]);
}

function outputBytesFrom(content: string): number {
  const match = /output: (\d+) bytes/u.exec(content);
  assert.ok(match, 'expected output counters in: ' + content);
  return Number(match[1]);
}

test('task_start, task_read, task_wait and task_list report a real lifecycle', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace, maxTaskOutputBytes: 4096 });
  try {
    const started = await callTool(registry, 'task_start', {
      command: 'printf "hello\\n"; sleep 0.15; printf "done\\n"',
    });
    assert.equal(started.isError, false, started.content);
    assert.match(started.content, /\[running\]/);
    const taskId = taskIdFrom(started.content);

    const gotHello = await waitUntil(async () => {
      const page = await callTool(registry, 'task_read', { taskId, offset: 0, limit: 64 });
      return page.content.includes('hello');
    });
    assert.equal(gotHello, true, 'expected hello output');
    const first = await callTool(registry, 'task_read', { taskId, offset: 0, limit: 5 });
    assert.match(first.content, /log range: offset 0/);
    assert.match(first.content, /hello/);

    const waited = await callTool(registry, 'task_wait', { taskId, timeoutMs: 3000 });
    assert.equal(waited.isError, false);
    assert.match(waited.content, /\[completed\]/);
    assert.match(waited.content, /exit code: 0/);
    assert.match(waited.content, /done/);

    const listed = await callTool(registry, 'task_list', {});
    assert.match(listed.content, new RegExp(taskId));
    assert.match(listed.content, /\[completed\]/);
  } finally {
    await registry.close();
  }
});

test('task_read pages retained output by byte offset', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace });
  try {
    const started = await callTool(registry, 'task_start', { command: 'printf 0123456789' });
    const taskId = taskIdFrom(started.content);
    await callTool(registry, 'task_wait', { taskId, timeoutMs: 3000 });
    const page = await callTool(registry, 'task_read', { taskId, offset: 2, limit: 3 });
    assert.match(page.content, /log range: offset 2, next offset 5/);
    assert.match(page.content, /--- output ---\n234/);
    const next = await callTool(registry, 'task_read', { taskId, offset: 5, limit: 3 });
    assert.match(next.content, /log range: offset 5, next offset 8/);
    assert.match(next.content, /--- output ---\n567/);
  } finally {
    await registry.close();
  }
});

test('task_read makes progress and preserves Unicode when the page is smaller than one character', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace });
  try {
    const started = await callTool(registry, 'task_start', { command: "printf '你好🌏'" });
    const taskId = taskIdFrom(started.content);
    await callTool(registry, 'task_wait', { taskId, timeoutMs: 3000 });
    let offset = 0;
    let text = '';
    while (offset < Buffer.byteLength('你好🌏')) {
      const page = await callTool(registry, 'task_read', { taskId, offset, limit: 1 });
      const match = /next offset (\d+)/u.exec(page.content);
      assert.ok(match);
      const next = Number(match[1]);
      assert.ok(next > offset, 'A non-empty UTF-8 page must advance its cursor.');
      text += page.content.split('--- output ---\n')[1];
      offset = next;
    }
    assert.equal(text, '你好🌏');
  } finally { await registry.close(); }
});

test('task_input writes stdin and eof for a non-PTY command', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace });
  try {
    const started = await callTool(registry, 'task_start', {
      command: 'read line; printf "got:%s" "$line"',
    });
    const taskId = taskIdFrom(started.content);
    const input = await callTool(registry, 'task_input', { taskId, text: 'hello\\n', eof: true });
    assert.equal(input.isError, false, input.content);
    assert.match(input.content, /stdin: closed/);
    const waited = await callTool(registry, 'task_wait', { taskId, timeoutMs: 3000 });
    assert.match(waited.content, /got:hello/);
    assert.match(waited.content, /\[completed\]/);
  } finally {
    await registry.close();
  }
});

test('the log cap keeps old bytes and never kills the task', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace, maxTaskOutputBytes: 2048 });
  try {
    const started = await callTool(registry, 'task_start', {
      command: 'i=0; while :; do i=$((i+1)); echo "line $i"; done',
    });
    const taskId = taskIdFrom(started.content);
    const pid = pidFrom(started.content);
    const grew = await waitUntil(async () => {
      const page = await callTool(registry, 'task_read', { taskId, offset: 0, limit: 128 });
      return outputBytesFrom(page.content) > 4096;
    });
    assert.equal(grew, true, 'task should produce more output than the retention cap');
    const page = await callTool(registry, 'task_read', { taskId, offset: 0, limit: 128 });
    assert.match(page.content, /\[running\]/);
    assert.match(page.content, /not stored after the log cap/);
    assert.match(page.content, /line 1/);
    assert.equal(await waitUntilDead(pid, 2), false, 'the task must still be alive');
    const beyond = await callTool(registry, 'task_read', { taskId, offset: 1_000_000, limit: 128 });
    assert.match(beyond.content, /offset is beyond the stored log/);
    const stopped = await callTool(registry, 'task_stop', { taskId, signal: 'SIGTERM' });
    assert.equal(stopped.isError, false, stopped.content);
    assert.match(stopped.content, /\[stopped\]/);
    assertDead(await waitUntilDead(pid), 'the process group should be dead after task_stop');
  } finally {
    await registry.close();
  }
});

test('task_stop terminates the whole process group', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace, taskGraceMs: 300 });
  try {
    const started = await callTool(registry, 'task_start', {
      command: startBackgroundSleep() + '; wait',
    });
    const taskId = taskIdFrom(started.content);
    const found = await waitUntil(async () => {
      const page = await callTool(registry, 'task_read', { taskId, offset: 0, limit: 4096 });
      return /\n\s*(\d+)\s*$/u.test(page.content);
    });
    assert.equal(found, true, 'expected the background pid');
    const page = await callTool(registry, 'task_read', { taskId, offset: 0, limit: 4096 });
    const backgroundPid = Number((/\n\s*(\d+)\s*$/u.exec(page.content) ?? [])[1]);
    assert.ok(backgroundPid > 0, page.content);
    assert.doesNotThrow(() => process.kill(backgroundPid, 0));
    const stopped = await callTool(registry, 'task_stop', { taskId });
    assert.match(stopped.content, /\[stopped\]/);
    assertDead(await waitUntilDead(backgroundPid), 'the background child should be dead');
  } finally {
    await registry.close();
  }
});

test('cancellation before start spawns no process and tasks stay session-isolated', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace });
  const other = createLocalTools({ workspace });
  try {
    const controller = new AbortController();
    controller.abort();
    const prepared = await prepare(registry, 'task_start', { command: 'sleep 30' });
    const cancelled = await registry.execute(prepared, {
      runId: 'run_1', sessionId: 'ses_1', toolCallId: prepared.call.id, signal: controller.signal,
    });
    assert.equal(cancelled.isError, true);
    assert.match(cancelled.content, /cancelled before it started/);
    const listed = await callTool(registry, 'task_list', {});
    assert.match(listed.content, /No background tasks/);

    const started = await callTool(registry, 'task_start', { command: 'sleep 30' });
    const taskId = taskIdFrom(started.content);
    const pid = pidFrom(started.content);
    await assert.rejects(callTool(other, 'task_read', { taskId }), ToolInputError);
    await assert.rejects(callTool(other, 'task_stop', { taskId }), ToolInputError);
    assert.equal(await waitUntilDead(pid, 2), false, 'the task should not have been stopped by the other registry');
    await registry.close();
    assertDead(await waitUntilDead(pid), 'registry.close should terminate the task');
  } finally {
    await registry.close();
    await other.close();
  }
});

test('registry.close releases every background process and is idempotent', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace, taskGraceMs: 300 });
  const first = await callTool(registry, 'task_start', { command: 'sleep 30' });
  const second = await callTool(registry, 'task_start', { command: 'sleep 30' });
  const pids = [pidFrom(first.content), pidFrom(second.content)];
  await registry.close();
  await registry.close();
  for (const pid of pids) assertDead(await waitUntilDead(pid), 'close should kill pid ' + pid);
  const listed = await callTool(registry, 'task_list', {});
  assert.match(listed.content, /No background tasks/);
  await assert.rejects(callTool(registry, 'task_start', { command: 'sleep 1' }), ToolInputError);
});

test('task timeout reaches a terminal timed-out state', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace, taskGraceMs: 300 });
  try {
    const started = await callTool(registry, 'task_start', { command: 'sleep 30', timeoutMs: 200 });
    const taskId = taskIdFrom(started.content);
    const pid = pidFrom(started.content);
    const waited = await callTool(registry, 'task_wait', { taskId, timeoutMs: 4000 });
    assert.match(waited.content, /\[timed-out\]/);
    assertDead(await waitUntilDead(pid), 'the timed-out process should be dead');
  } finally {
    await registry.close();
  }
});

test('task_wait cancellation returns promptly without killing the task', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace });
  try {
    const started = await callTool(registry, 'task_start', { command: 'sleep 30' });
    const taskId = taskIdFrom(started.content);
    const pid = pidFrom(started.content);
    const prepared = await prepare(registry, 'task_wait', { taskId, timeoutMs: 30_000 });
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = registry.execute(prepared, context(prepared.call.id, controller.signal));
    setTimeout(() => controller.abort(), 100);
    const result = await pending;
    assert.equal(result.isError, true);
    assert.match(result.content, /Wait cancelled/);
    assert.match(result.content, /task continues/);
    assert.ok(Date.now() - startedAt < 3000, 'wait cancellation should be prompt');
    assert.equal(await waitUntilDead(pid, 2), false, 'cancelling a wait must not kill the task');
    const listed = await callTool(registry, 'task_list', {});
    assert.match(listed.content, new RegExp(taskId));
    assert.match(listed.content, /\[running\]/);
    await callTool(registry, 'task_stop', { taskId });
  } finally {
    await registry.close();
  }
});

test('task_input cancelled before execution writes nothing and leaves stdin usable', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace });
  try {
    const started = await callTool(registry, 'task_start', {
      command: 'read line; printf "got:%s" "$line"',
    });
    const taskId = taskIdFrom(started.content);
    const aborted = new AbortController();
    aborted.abort();
    const prepared = await prepare(registry, 'task_input', { taskId, text: 'bad\\n', eof: true });
    const cancelled = await registry.execute(prepared, context(prepared.call.id, aborted.signal));
    assert.equal(cancelled.isError, true);
    assert.match(cancelled.content, /before any input was written/i);
    assert.doesNotMatch(cancelled.content, /stdin: closed/);

    const sent = await callTool(registry, 'task_input', { taskId, text: 'ok\\n', eof: true });
    assert.equal(sent.isError, false, sent.content);
    const waited = await callTool(registry, 'task_wait', { taskId, timeoutMs: 3000 });
    assert.match(waited.content, /got:ok/);
    assert.doesNotMatch(waited.content, /got:bad/);
  } finally {
    await registry.close();
  }
});

test('task logs spool to an explicit directory, keep the beginning, and are session-isolated', async () => {
  const { root, workspace } = createTestWorkspace();
  const logRoot = join(root, 'task-logs');
  const registry = createLocalTools({
    workspace,
    taskLogDir: logRoot,
    maxTaskLogBytes: 1024,
    maxTaskLogTotalBytes: 4096,
    environment: { ...process.env, OPENAI_API_KEY: 'fixture-secret' },
  });
  const other = createLocalTools({ workspace, taskLogDir: logRoot });
  try {
    const started = await callTool(registry, 'task_start', {
      command: 'printf "%s|" "$OPENAI_API_KEY"; i=0; while [ $i -lt 500 ]; do echo "line-$i"; i=$((i+1)); done',
    });
    const taskId = taskIdFrom(started.content);
    await callTool(registry, 'task_wait', { taskId, timeoutMs: 5000 });
    const page = await callTool(registry, 'task_read', { taskId, offset: 0, limit: 64 });
    assert.match(page.content, /stored 1024 of /);
    assert.match(page.content, /not stored after the log cap/);
    assert.match(page.content, /\|line-0/);
    assert.doesNotMatch(page.content, /fixture-secret/);

    await callTool(other, 'task_start', { command: 'sleep 30' });
    const sessions = readdirSync(logRoot);
    assert.equal(sessions.length, 2, 'each registry must own a separate log directory');
    const logDir = sessions.find(name => existsSync(join(logRoot, name, taskId + '.log')));
    assert.ok(logDir, 'expected the task log file under one session directory');
    const logFile = join(logRoot, logDir, taskId + '.log');
    assertPrivateFile(logFile, true);
    assert.match(readFileSync(logFile, 'utf8'), /\|line-0/);
    assert.doesNotMatch(readFileSync(logFile, 'utf8'), /fixture-secret/);

    await other.close();
    assert.equal(readdirSync(logRoot).length, 1);
    await registry.close();
    assert.deepEqual(readdirSync(logRoot), []);
  } finally {
    await other.close();
    await registry.close();
  }
});

test('registry refuses to append to or delete a replacement task log directory', async () => {
  const { root, workspace } = createTestWorkspace();
  const logRoot = join(root, 'task-logs');
  const registry = createLocalTools({ workspace, taskLogDir: logRoot });
  try {
    const started = await callTool(registry, 'task_start', { command: 'echo ready' });
    const taskId = taskIdFrom(started.content);
    await callTool(registry, 'task_wait', { taskId, timeoutMs: 5000 });
    const name = readdirSync(logRoot)[0];
    assert.ok(name);
    const path = join(logRoot, name);
    // Windows permits moving an open log file with delete sharing, but
    // denies renaming its containing directory while it still lives there.
    renameSync(join(path, taskId + '.log'), join(logRoot, 'archived.log'));
    renameSync(path, join(logRoot, 'original'));
    mkdirSync(path);
    const marker = join(path, 'external');
    writeFileSync(marker, 'unrelated');
    const other = await callTool(registry, 'task_start', { command: 'echo refused' });
    assert.equal(other.isError, true);
    assert.match(other.content, /log directory changed/u);
    await registry.close();
    assert.deepEqual(readdirSync(path), ['external']);
    assert.equal(readFileSync(marker, 'utf8'), 'unrelated');
  } finally { await registry.close(); }
});

test('unknown task ids are rejected before execution', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace });
  try {
    for (const [name, input] of [
      ['task_read', { taskId: 'task_missing' }],
      ['task_input', { taskId: 'task_missing', text: 'x' }],
      ['task_wait', { taskId: 'task_missing' }],
      ['task_stop', { taskId: 'task_missing' }],
    ] as const) {
      await assert.rejects(callTool(registry, name, input), ToolInputError);
    }
  } finally {
    await registry.close();
  }
});
