import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { JsonObject, PreparedToolCall, ToolExecutionContext } from '@helmharness/runtime';
import { ToolInputError } from '@helmharness/runtime';
import { createLocalTools, type LocalToolRegistry } from '../src/tools/local-tools.ts';
import { startBackgroundSleep } from './tool-harness.ts';
import { assertPrivateFile, setDirectoryWritable } from './file-permissions.ts';

const directories: string[] = [];

function tempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'helmharness-tools-'));
  directories.push(root);
  const workspace = join(root, 'workspace');
  const protectedDir = join(root, 'service-data');
  mkdirSync(workspace);
  mkdirSync(protectedDir);
  return { root, workspace, protectedDir };
}

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

let callSequence = 0;

function context(toolCallId: string, signal: AbortSignal = new AbortController().signal): ToolExecutionContext {
  return { runId: 'run_1', sessionId: 'ses_1', toolCallId, signal };
}

async function prepare(
  registry: LocalToolRegistry,
  name: string,
  input: JsonObject,
  id = 'call_' + String(++callSequence),
): Promise<PreparedToolCall> {
  return registry.prepare({ id, name, argumentsJson: JSON.stringify(input) }, input);
}

async function callTool(
  registry: LocalToolRegistry,
  name: string,
  input: JsonObject,
  signal: AbortSignal = new AbortController().signal,
): Promise<{ content: string; isError: boolean }> {
  const prepared = await prepare(registry, name, input);
  return registry.execute(prepared, context(prepared.call.id, signal));
}

function noTemporaryFiles(directory: string): boolean {
  return readdirSync(directory).every(name => !name.endsWith('.tmp'));
}

if (process.platform === 'win32') {
  test('Windows file tools reject ambiguous local names, devices and network paths before lookup', async () => {
    const { workspace } = tempWorkspace();
    const registry = createLocalTools({ workspace });
    try {
      for (const path of ['.env ', '.env.', '.env:alternate', 'file.txt:extra', 'subdir. /name', 'C:relative',
        'NUL', 'lpt1.txt', 'com³', 'CONIN$', 'aux .txt', '\\\\.\\NUL', '//server.invalid/share/file']) {
        await assert.rejects(
          prepare(registry, 'write_file', { path, content: 'unused' }),
          (error: unknown) => error instanceof ToolInputError && /Windows path|Network and device/u.test(error.message),
          path,
        );
      }
      assert.deepEqual(readdirSync(workspace), []);
    } finally { await registry.close(); }
  });
}

test('tool definitions, schema boundaries and prepare have no side effects', async () => {
  const { workspace } = tempWorkspace();
  const registry = createLocalTools({ workspace });
  assert.deepEqual(
    registry.list().map(definition => definition.name),
    [
      'list', 'read_file', 'write_file', 'shell', 'glob', 'grep', 'edit',
      'apply_patch', 'task_start', 'task_read', 'task_input', 'task_wait', 'task_stop', 'task_resize', 'task_list',
    ],
  );
  for (const name of ['write_file', 'shell', 'edit', 'apply_patch', 'task_start', 'task_input', 'task_stop']) {
    assert.equal(registry.list().find(definition => definition.name === name)?.requiresApproval, true, name);
  }
  for (const name of ['read_file', 'glob', 'grep', 'task_read', 'task_wait', 'task_list']) {
    assert.equal(registry.list().find(definition => definition.name === name)?.requiresApproval, false, name);
  }

  const preparedWrite = await prepare(registry, 'write_file', { path: 'new/deep/file.txt', content: 'hello' });
  assert.equal(existsSync(join(workspace, 'new')), false);
  await assert.rejects(
    registry.execute(
      { call: preparedWrite.call, input: { path: 'other.txt', content: 'evil' } },
      context(preparedWrite.call.id),
    ),
    ToolInputError,
  );
  assert.equal(existsSync(join(workspace, 'other.txt')), false);
  const preparedAgain = await prepare(registry, 'write_file', { path: 'new/deep/file.txt', content: 'hello' });
  const written = await registry.execute(preparedAgain, context(preparedAgain.call.id));
  assert.equal(written.isError, false);
  assert.equal(readFileSync(join(workspace, 'new/deep/file.txt'), 'utf8'), 'hello');

  const preparedShell = await prepare(registry, 'shell', { command: 'touch marker' });
  assert.equal(existsSync(join(workspace, 'marker')), false);
  const shell = await registry.execute(preparedShell, context(preparedShell.call.id));
  assert.equal(shell.isError, false);
  assert.equal(existsSync(join(workspace, 'marker')), true);

  await assert.rejects(
    registry.prepare({ id: 'bad_1', name: 'write_file', argumentsJson: '{}' }, { path: 'x', content: 'y', extra: true }),
    ToolInputError,
  );
  await assert.rejects(
    registry.prepare({ id: 'bad_2', name: 'read_file', argumentsJson: '{}' }, { path: 'x', limit: 0 }),
    ToolInputError,
  );
  await assert.rejects(
    registry.prepare({ id: 'bad_3', name: 'unknown', argumentsJson: '{}' }, {}),
    ToolInputError,
  );

  const other = createLocalTools({ workspace });
  const foreign = await prepare(other, 'list', {});
  await assert.rejects(registry.execute(foreign, context(foreign.call.id)), ToolInputError);
});

async function observeRead(registry: LocalToolRegistry, input: JsonObject) {
  const prepared = await prepare(registry, 'read_file', input);
  const snapshots: Parameters<NonNullable<ToolExecutionContext['onFileRead']>>[0][] = [];
  const result = await registry.execute(prepared, { ...context(prepared.call.id), onFileRead: mark => snapshots.push(mark) });
  assert.equal(snapshots.length, 1);
  assert.deepEqual(result, await callTool(registry, 'read_file', input));
  return { mark: snapshots[0]!, result };
}

test('read_file measures physical lines separately from addressable LF split positions', async () => {
  const { workspace } = tempWorkspace();
  const registry = createLocalTools({ workspace });
  const frozen = createLocalTools({ workspace, legacyReadHeader: true });
  assert.deepEqual(frozen.list(), registry.list());
  await assert.rejects(prepare(registry, 'read_file', { path: 'watch.csv', legacyReadHeader: true }), ToolInputError);
  const watch = 'id,name\n' + Array.from({ length: 26 }, (_, i) => i + ',item\n').join('');
  for (const [source, positions, physical, endsWithLf, lastEmpty, exact] of [
    ['', 1, 0, false, null, true],
    ['没有换行', 1, 1, false, false, true],
    ['\n', 2, 1, true, true, true],
    ['\n\n', 3, 2, true, true, true],
    ['a\n', 2, 1, true, false, true],
    ['a\n\n', 3, 2, true, true, true],
    ['a\n\nb', 3, 3, false, false, true],
    ['\r\n', 2, 1, true, true, true],
    ['a\r\n', 2, 1, true, false, true],
    ['a\r\n\r\n', 3, 2, true, true, true],
    ['a\n \r\n', 3, 2, true, false, true],
    ['a\n\r', 2, 2, false, false, true],
    ['a\n\r\r\n', 3, 2, true, false, true],
    [Buffer.from([0xff, 0x0a]), 2, 1, true, false, false],
    [Buffer.from([0xc2, 0x0a, 0x0d, 0x0a]), 3, 2, true, true, false],
    [watch, 28, 27, true, false, true],
    [watch.replaceAll('\n', '\r\n'), 28, 27, true, false, true],
    [watch + '\n', 29, 28, true, true, true],
  ] as const) {
    writeFileSync(join(workspace, 'watch.csv'), source);
    const { mark, result } = await observeRead(registry, { path: 'watch.csv' });
    assert.deepEqual([mark.lines, mark.physicalLines, mark.endsWithLf, mark.lastPhysicalLineEmpty, mark.exactUtf8],
      [positions, physical, endsWithLf, lastEmpty, exact]);
    const text = source.toString();
    const header = physical ? 'lines 1-' + physical + ' of ' + physical : 'EOF (0 lines)';
    assert.equal(result.content, 'watch.csv — ' + header + '\n' + text);
    assert.equal(mark.headerMode, 'physical');
    assert.deepEqual([mark.start, mark.end, mark.selectedChars, mark.returnedChars], [0, positions, text.length, text.length]);
    const legacy = await observeRead(frozen, { path: 'watch.csv' });
    assert.equal(legacy.result.content, 'watch.csv — lines 1-' + positions + ' of ' + positions + '\n' + text);
    assert.deepEqual(legacy.mark, { ...mark, headerMode: 'positions' });
  }
});

test('read_file selection, empty final position and character clipping retain whole-file facts', async () => {
  const { workspace } = tempWorkspace();
  const registry = createLocalTools({ workspace });
  const frozen = createLocalTools({ workspace, legacyReadHeader: true });
  const long = 'x'.repeat(200_001);
  writeFileSync(join(workspace, 'sample.txt'), long + '\r\nlast\n');
  const clipped = long.slice(0, 200_000) + '\n... (output truncated)';
  for (const [offset, limit, end, chars, expected, old] of [
    [0, 1, 1, 200_002, 'sample.txt — lines 1-1 of 2\n' + clipped, 'sample.txt — lines 1-1 of 3\n' + clipped],
    [0, 3, 3, 200_008, 'sample.txt — lines 1-2 of 2\n' + clipped, 'sample.txt — lines 1-3 of 3\n' + clipped],
    [1, 1, 2, 4, 'sample.txt — lines 2-2 of 2\nlast', 'sample.txt — lines 2-2 of 3\nlast'],
    [1, 2, 3, 5, 'sample.txt — lines 2-2 of 2\nlast\n', 'sample.txt — lines 2-3 of 3\nlast\n'],
    [2, 1, 3, 0, 'sample.txt — EOF (2 lines)\n', 'sample.txt — lines 3-3 of 3\n'],
    [3, 1, 3, 0, 'sample.txt: offset 3 is past the end (2 lines).', 'sample.txt: offset 3 is past the end (3 lines).'],
  ] as const) {
    const { mark, result } = await observeRead(registry, { path: 'sample.txt', offset, limit });
    assert.equal(result.content, expected);
    const legacy = await observeRead(frozen, { path: 'sample.txt', offset, limit });
    assert.equal(legacy.result.content, old);
    assert.deepEqual(legacy.mark, { ...mark, headerMode: 'positions' });
    assert.deepEqual([mark.lines, mark.physicalLines, mark.endsWithLf, mark.lastPhysicalLineEmpty], [3, 2, true, false]);
    assert.deepEqual([mark.start, mark.end, mark.selectedChars, mark.returnedChars],
      [offset, end, chars, Math.min(200_000, chars)]);
  }
});

test('read_file distinguishes a selected blank line, an EOF position and an out-of-bounds offset', async () => {
  const { workspace } = tempWorkspace();
  const registry = createLocalTools({ workspace });
  for (const [source, offset, limit, expected] of [
    ['', 0, 1, ' — EOF (0 lines)\n'],
    ['', 1, 1, ': offset 1 is past the end (0 lines).'],
    ['a', 1, 1, ': offset 1 is past the end (1 line).'],
    ['a\n', 1, 1, ' — EOF (1 line)\n'],
    ['\n', 0, 1, ' — lines 1-1 of 1\n'],
    ['\n', 0, 2, ' — lines 1-1 of 1\n\n'],
    ['a\n\n', 1, 1, ' — lines 2-2 of 2\n'],
    ['a\n\n', 1, 2, ' — lines 2-2 of 2\n\n'],
    ['a\r\n\r\n', 1, 1, ' — lines 2-2 of 2\n\r'],
    ['a\r\n\r\n', 1, 2, ' — lines 2-2 of 2\n\r\n'],
    ['a\r\n\r\n', 2, 1, ' — EOF (2 lines)\n'],
    ['a\r\n\r\n', 9, 1, ': offset 9 is past the end (2 lines).'],
  ] as const) {
    writeFileSync(join(workspace, 'read.txt'), source);
    const { mark, result } = await observeRead(registry, { path: 'read.txt', offset, limit });
    assert.deepEqual(result, { content: 'read.txt' + expected, isError: false });
    const positions = source.split('\n');
    const selected = positions.slice(offset, offset + limit);
    assert.deepEqual([mark.start, mark.end, mark.returnedChars],
      [Math.min(offset, positions.length), Math.min(offset + limit, positions.length), selected.join('\n').length]);
  }
});

test('list and read_file work on real files and block protected or escaping paths', async () => {
  const { root, workspace, protectedDir } = tempWorkspace();
  const registry = createLocalTools({ workspace, protectedPaths: [protectedDir] });
  writeFileSync(join(workspace, 'README.md'), 'alpha\nbeta\ngamma\n');
  mkdirSync(join(workspace, 'src'));
  writeFileSync(join(workspace, 'src', 'a.ts'), 'export {};\n');
  writeFileSync(join(workspace, '.env'), 'SECRET=fixture\n');
  writeFileSync(join(workspace, '.env.example'), 'SECRET=\n');
  writeFileSync(join(workspace, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(workspace, 'big.txt'), 'x'.repeat(2 * 1024 * 1024 + 1));
  mkdirSync(join(workspace, '.helmharness'));
  writeFileSync(join(workspace, '.helmharness', 'state.json'), '{}');
  const outside = join(root, 'outside.txt');
  writeFileSync(outside, 'outside secret');
  symlinkSync(outside, join(workspace, 'outside-link'));
  symlinkSync(join(workspace, 'src', 'a.ts'), join(workspace, 'alias.ts'));

  const rootList = await callTool(registry, 'list', {});
  assert.equal(rootList.isError, false);
  assert.match(rootList.content, /^f  README\.md$/m);
  assert.match(rootList.content, /^d  src\/$/m);
  assert.match(rootList.content, /^f  \.env\.example$/m);
  assert.match(rootList.content, /^l  alias\.ts$/m);
  assert.doesNotMatch(rootList.content, /^f  \.env$/m);
  assert.doesNotMatch(rootList.content, /\.helmharness/);

  const sourceList = await callTool(registry, 'list', { path: 'src' });
  assert.match(sourceList.content, /^f  a\.ts$/m);

  const read = await callTool(registry, 'read_file', { path: 'README.md', offset: 1, limit: 1 });
  assert.equal(read.content, 'README.md — lines 2-2 of 3\nbeta');
  assert.match(read.content, /beta/);
  assert.doesNotMatch(read.content, /alpha|gamma/);

  const past = await callTool(registry, 'read_file', { path: 'README.md', offset: 99 });
  assert.match(past.content, /past the end/);

  const binary = await callTool(registry, 'read_file', { path: 'binary.bin' });
  assert.equal(binary.isError, true);
  assert.match(binary.content, /binary/);

  const big = await callTool(registry, 'read_file', { path: 'big.txt' });
  assert.equal(big.isError, true);
  assert.match(big.content, /larger than/);

  const alias = await callTool(registry, 'read_file', { path: 'alias.ts' });
  assert.equal(alias.isError, false);
  assert.match(alias.content, /export/);

  const directoryRead = await callTool(registry, 'read_file', { path: 'src' });
  assert.equal(directoryRead.isError, true);
  assert.match(directoryRead.content, /Not a regular file/);

  await assert.rejects(callTool(registry, 'read_file', { path: '.env' }), ToolInputError);
  await assert.rejects(callTool(registry, 'list', { path: '.helmharness' }), ToolInputError);
  await assert.rejects(callTool(registry, 'read_file', { path: 'outside-link' }), ToolInputError);
  await assert.rejects(callTool(registry, 'read_file', { path: '../outside.txt' }), ToolInputError);
  await assert.rejects(callTool(registry, 'read_file', { path: outside }), ToolInputError);
  await assert.rejects(callTool(registry, 'write_file', { path: 'outside-link', content: 'x' }), ToolInputError);
});

test('write_file is atomic, protects secrets and rechecks symlink aliases before executing', async () => {
  const { workspace, protectedDir } = tempWorkspace();
  const registry = createLocalTools({ workspace, protectedPaths: [protectedDir] });

  const nested = await callTool(registry, 'write_file', { path: 'nested/dir/note.txt', content: 'first' });
  assert.equal(nested.isError, false);
  assert.equal(readFileSync(join(workspace, 'nested/dir/note.txt'), 'utf8'), 'first');
  assertPrivateFile(join(workspace, 'nested/dir/note.txt'));
  assert.equal(noTemporaryFiles(join(workspace, 'nested/dir')), true);

  const overwritten = await callTool(registry, 'write_file', { path: 'nested/dir/note.txt', content: 'second' });
  assert.equal(overwritten.isError, false);
  assert.equal(readFileSync(join(workspace, 'nested/dir/note.txt'), 'utf8'), 'second');
  assertPrivateFile(join(workspace, 'nested/dir/note.txt'));

  await assert.rejects(callTool(registry, 'write_file', { path: '.env', content: 'x' }), ToolInputError);
  await assert.rejects(callTool(registry, 'write_file', { path: 'nested/.env.local', content: 'x' }), ToolInputError);
  await assert.rejects(callTool(registry, 'write_file', { path: '..', content: 'x' }), ToolInputError);
  await assert.rejects(callTool(registry, 'write_file', { path: '../escape.txt', content: 'x' }), ToolInputError);
  const example = await callTool(registry, 'write_file', { path: '.env.example', content: 'SAFE=' });
  assert.equal(example.isError, false);

  mkdirSync(join(workspace, 'plain'));
  writeFileSync(join(workspace, 'plain', 'file.txt'), 'x');
  await assert.rejects(
    callTool(registry, 'write_file', { path: 'plain/file.txt/child.txt', content: 'x' }),
    ToolInputError,
  );

  mkdirSync(join(workspace, 'real'));
  symlinkSync(join(workspace, 'real'), join(workspace, 'alias'));
  const aliased = await callTool(registry, 'write_file', { path: 'alias/x.txt', content: 'through alias' });
  assert.equal(aliased.isError, false);
  assert.equal(readFileSync(join(workspace, 'real/x.txt'), 'utf8'), 'through alias');

  symlinkSync(protectedDir, join(workspace, 'service-link'));
  await assert.rejects(
    callTool(registry, 'write_file', { path: 'service-link/x.txt', content: 'x' }),
    ToolInputError,
  );

  mkdirSync(join(workspace, 'swap'));
  const prepared = await prepare(registry, 'write_file', { path: 'swap/new/file.txt', content: 'x' });
  renameSync(join(workspace, 'swap'), join(workspace, 'swap-old'));
  symlinkSync(protectedDir, join(workspace, 'swap'));
  await assert.rejects(registry.execute(prepared, context(prepared.call.id)), ToolInputError);

  const readOnly = join(workspace, 'readonly');
  mkdirSync(readOnly);
  setDirectoryWritable(readOnly, false);
  try {
    const blocked = await callTool(registry, 'write_file', { path: 'readonly/x.txt', content: 'x' });
    assert.equal(blocked.isError, true);
    assert.deepEqual(readdirSync(readOnly), []);
  } finally {
    setDirectoryWritable(readOnly, true);
  }

  const tooLarge = 'x'.repeat(2_000_001);
  await assert.rejects(callTool(registry, 'write_file', { path: 'large.txt', content: tooLarge }), ToolInputError);
});

test('shell strips provider keys, reports failures and validates its cwd', async () => {
  const { workspace } = tempWorkspace();
  mkdirSync(join(workspace, 'src'));
  const registry = createLocalTools({
    workspace,
    environment: {
      PATH: process.env.PATH ?? '',
      HELMHARNESS_API_KEY: 'fixture-service-secret',
      OPENAI_API_KEY: 'fixture-openai-secret',
      DEEPSEEK_API_KEY: 'fixture-deepseek-secret',
      SAFE_VALUE: 'visible',
    },
    maxOutputBytes: 4096,
    defaultTimeoutMs: 2000,
  });

  const environment = await callTool(registry, 'shell', {
    command: 'printf "%s|%s|%s|%s" "$SAFE_VALUE" "$HELMHARNESS_API_KEY" "$OPENAI_API_KEY" "$DEEPSEEK_API_KEY"',
  });
  assert.equal(environment.isError, false);
  assert.match(environment.content, /visible\|\|\|/);
  assert.doesNotMatch(environment.content, /fixture-/);

  const failure = await callTool(registry, 'shell', { command: 'printf "problem" >&2; exit 3' });
  assert.equal(failure.isError, true);
  assert.match(failure.content, /exit code: 3/);
  assert.match(failure.content, /--- stderr ---/);
  assert.match(failure.content, /problem/);

  const cwd = await callTool(registry, 'shell', { command: process.platform === 'win32' ? 'cygpath -aw "$PWD"' : 'pwd', cwd: 'src' });
  assert.equal(cwd.isError, false);
  assert.match(cwd.content, new RegExp(realpathSync(join(workspace, 'src')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  await assert.rejects(callTool(registry, 'shell', { command: 'pwd', cwd: '../..' }), ToolInputError);
  writeFileSync(join(workspace, 'plain.txt'), 'x');
  await assert.rejects(callTool(registry, 'shell', { command: 'pwd', cwd: 'plain.txt' }), ToolInputError);
});

test('shell timeout kills the process group and a late success cannot become success', async () => {
  const { workspace } = tempWorkspace();
  const registry = createLocalTools({ workspace, defaultTimeoutMs: 2000, maxOutputBytes: 16_384 });
  const timed = await callTool(registry, 'shell', {
    command: startBackgroundSleep() + '; wait',
    timeoutMs: 1000,
  });
  assert.equal(timed.isError, true);
  assert.match(timed.content, /timed out/);
  const stdout = timed.content.split('--- stdout ---')[1] ?? '';
  const pid = Number((/^\s*(\d+)/m.exec(stdout) ?? [])[1]);
  assert.ok(Number.isInteger(pid) && pid > 0, 'expected the background pid in output: ' + timed.content);
  assert.equal(await waitUntilDead(pid), true);

  const trapped = await callTool(registry, 'shell', {
    command: "trap 'exit 0' TERM; sleep 30",
    timeoutMs: 1000,
  });
  assert.equal(trapped.isError, true);
  assert.match(trapped.content, /timed out/);
});

test('shell cancellation and the output cap stop the process promptly', async () => {
  const { workspace } = tempWorkspace();
  const registry = createLocalTools({ workspace, defaultTimeoutMs: 5000, maxOutputBytes: 4096 });

  const controller = new AbortController();
  const prepared = await prepare(registry, 'shell', { command: 'sleep 30' });
  const startedAt = Date.now();
  const pending = registry.execute(prepared, context(prepared.call.id, controller.signal));
  setTimeout(() => controller.abort(), 100);
  const cancelled = await pending;
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.content, /cancelled/);
  assert.ok(Date.now() - startedAt < 3000, 'cancellation should not wait for the command');

  const cappedAt = Date.now();
  const capped = await callTool(registry, 'shell', { command: 'yes x' });
  assert.equal(capped.isError, true);
  assert.match(capped.content, /output limit/);
  assert.ok(Date.now() - cappedAt < 3000, 'the output cap should stop the command');
});

async function waitUntilDead(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      return true;
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 20));
  }
  return false;
}
