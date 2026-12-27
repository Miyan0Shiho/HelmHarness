import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { createLocalTools } from '../src/tools/local-tools.ts';
import { TaskLog } from '../src/tools/task-log.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

test('a split UTF-8 character remains available to the next read, even at one byte per page', () => {
  const { workspace } = createTestWorkspace();
  const log = new TaskLog(workspace, 'unicode', 1024, { used: 0, limit: 1024 });
  try {
    for (const glyph of ['Ω', '好', '🌏']) {
      const bytes = Buffer.from(glyph);
      const offset = log.totalBytes;
      for (const byte of bytes.subarray(0, -1)) {
        log.append(Buffer.from([byte]));
        const page = log.read(offset, 1);
        assert.equal(page.text, '');
        assert.equal(page.nextOffset, offset);
        assert.doesNotMatch(log.readTail().text, /�/u);
      }
      log.append(bytes.subarray(-1));
      const complete = log.read(offset, 1);
      assert.equal(complete.text, glyph);
      assert.equal(complete.nextOffset, offset + bytes.length);
    }
    log.seal();
    assert.equal(log.readTail().text, 'Ω好🌏');
    assert.equal(log.read(0, 1024).text, 'Ω好🌏');
    assert.equal(log.error, null);
  } finally {
    log.remove();
  }
});

test('a byte cap in the middle of a glyph reports its exact cursor, retaining a complete rolling tail', () => {
  const { workspace } = createTestWorkspace();
  const budget = { used: 0, limit: 4 };
  const log = new TaskLog(workspace, 'cap', 32, budget);
  try {
    log.append(Buffer.from('A🌏B'));
    log.seal();
    const page = log.read(0, 32);
    assert.equal(page.text, 'A');
    assert.equal(page.nextOffset, 4);
    assert.equal(page.storedBytes, 4);
    assert.equal(budget.used, 4);
    assert.equal(page.discardedBytes, 2);
    assert.equal(log.readTail().text, 'A🌏B');
    assert.equal(log.readTail(5).text, '🌏B');
  } finally {
    log.remove();
  }
});

test('the compact tail handles tiny and oversize chunks, multiple wraps and a shared spool quota', () => {
  const { workspace } = createTestWorkspace();
  const budget = { used: 0, limit: 32 };
  const log = new TaskLog(workspace, 'stream', 24, budget);
  const other = new TaskLog(workspace, 'remaining', 24, budget);
  try {
    const bytes = Buffer.from('0123456789ABCDEF'.repeat(10_000));
    for (let i = 0; i < bytes.length; i++) log.append(bytes.subarray(i, i + 1));
    assert.equal(log.readTail().text, bytes.subarray(-128 * 1024).toString());
    const more = Buffer.from('abcdef'.repeat(25_000));
    log.append(more);
    log.append(Buffer.from('end'));
    log.seal();
    assert.equal(log.readTail().text, (more.toString() + 'end').slice(-128 * 1024));
    assert.equal(log.readTail(4).text, 'fend');
    assert.equal(log.readTail(4).tailStartOffset, bytes.length + more.length - 1);
    assert.equal(log.read(0, 100).text, bytes.subarray(0, 24).toString());
    other.append(Buffer.from('another task'));
    other.seal();
    assert.equal(other.storedBytes, 8);
    assert.equal(other.discardedBytes, 4);
    assert.equal(other.read(0, 20).text, 'another ');
    assert.equal(other.readTail().text, 'another task');
    assert.equal(budget.used, 32);
  } finally {
    log.remove();
    other.remove();
  }
});

test('sealed logs release their handles and never reopen or unlink a replacement file', () => {
  const { workspace } = createTestWorkspace();
  const dir = join(workspace, 'logs');
  mkdirSync(dir);
  const moved = join(workspace, 'elsewhere');
  const log = new TaskLog(dir, 'done', 128, { used: 0, limit: 128 });
  try {
    log.append(Buffer.from('owned'));
    log.seal();
    renameSync(dir, moved);
    mkdirSync(dir);
    writeFileSync(log.path, 'alien');
    const page = log.read(0, 128);
    assert.equal(page.text, '');
    assert.match(page.error ?? '', /changed/u);
    assert.equal(log.readTail().text, '');
    log.remove();
    assert.equal(readFileSync(log.path, 'utf8'), 'alien');
    assert.equal(readFileSync(join(moved, 'done.log'), 'utf8'), 'owned');
  } finally {
    log.close();
  }
});

test('pipe EOF excludes a racing input and all close callers wait for the same cleanup', async () => {
  const { workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace });
  const { tasks } = registry;
  try {
    const request = { cwd: workspace, command: 'cat', timeoutMs: 15_000, name: null };
    const task = tasks.start(request);
    const first = tasks.input(task.id, 'first', true);
    await assert.rejects(tasks.input(task.id, 'late', false), /already closed/u);
    await first;
    assert.equal((await tasks.wait(task.id, 10_000)).status, 'completed');
    assert.equal(tasks.read(task.id, 0, 100).text, 'first');
    tasks.start({ ...request, command: 'sleep 5' });
    const closing = tasks.close();
    assert.equal(tasks.close(), closing);
    await tasks.close();
    assert.deepEqual(tasks.list(), []);
    assert.equal(tasks.logDirectory, null);
  } finally {
    await registry.close();
  }
});

test('registry shutdown removes only unchanged owned logs, preserving unrelated files and replacements', async () => {
  const { root, workspace } = createTestWorkspace();
  const registry = createLocalTools({ workspace, taskLogDir: join(root, 'logs') });
  const { tasks } = registry;
  try {
    const request = { cwd: workspace, command: 'echo owned', timeoutMs: 15_000, name: null };
    const a = tasks.start(request);
    const b = tasks.start(request);
    const c = tasks.start(request);
    for (const task of [a, b, c]) assert.equal((await tasks.wait(task.id, 10_000)).status, 'completed');
    const directory = tasks.logDirectory;
    assert.ok(directory);
    const aPath = join(directory, a.id + '.log');
    const bPath = join(directory, b.id + '.log');
    const cPath = join(directory, c.id + '.log');
    const unknown = join(directory, 'unknown');
    mkdirSync(unknown);
    writeFileSync(join(unknown, 'note'), 'retain');
    renameSync(aPath, join(root, 'archived.log'));
    writeFileSync(aPath, 'other');
    writeFileSync(bPath, 'changed after the task completed');
    await registry.close();
    assert.equal(existsSync(cPath), false);
    assert.equal(readFileSync(aPath, 'utf8'), 'other');
    assert.equal(readFileSync(bPath, 'utf8'), 'changed after the task completed');
    assert.equal(readFileSync(join(unknown, 'note'), 'utf8'), 'retain');
  } finally {
    await registry.close();
  }
});
