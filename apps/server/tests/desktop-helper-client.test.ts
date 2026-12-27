import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DesktopError } from '../src/desktop/types.ts';
import { DesktopHelperConnection, type DesktopHelperConnectOptions } from '../src/desktop/helper-client.ts';
import { desktopRuntimePath } from './desktop-fixture.ts';

const fixture = fileURLToPath(new URL('./fixtures/fake-desktop-helper.mjs', import.meta.url));
const directories: string[] = [];
const connections: DesktopHelperConnection[] = [];
const saved = new Map<string, string | undefined>();

function setEnv(name: string, value: string): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  process.env[name] = value;
}

function tempDir(): string {
  const path = desktopRuntimePath();
  directories.push(path);
  return path;
}

function options(directory: string): DesktopHelperConnectOptions {
  return {
    executablePath: process.execPath,
    executableArgs: [fixture],
    runtimeDirectory: directory,
    connectTimeoutMs: 10_000,
    limits: { timeoutMs: 5000, graceMs: 250, screenshotTimeoutMs: 2000 },
  };
}

afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
});

test('an unprotected runtime directory is rejected before the helper starts', async () => {
  const directory = tempDir();
  if (process.platform === 'win32') mkdirSync(directory);
  else chmodSync(directory, 0o755);
  await assert.rejects(DesktopHelperConnection.connect(options(directory)), { code: 'DESKTOP_HELPER_START_FAILED' });
});

test('connects over the launch/socket protocol and exposes read-only capabilities', async () => {
  const directory = tempDir();
  const log = join(directory, 'calls.jsonl');
  setEnv('FAKE_HELPER_LOG', log);
  const connection = await DesktopHelperConnection.connect(options(directory));
  connections.push(connection);
  assert.equal(connection.info.serverPid > 0, true);
  assert.equal(connection.info.runtimeDirectory, directory);
  assert.match(connection.info.runtimeKey, /^[0-9a-f]{64}$/);
  const capabilities = await connection.request('getCapabilities', {});
  assert.deepEqual((capabilities as { result?: unknown }).result ?? capabilities, {
    permissions: { accessibility: true, screenRecording: true }, sessionLocked: false,
  });
  const apps = await connection.request('listApps', {});
  assert.equal(Array.isArray(apps), true);
  assert.equal((apps as unknown[]).length, 1);
  assert.equal(existsSync(log), true);
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { method: string });
  assert.deepEqual(calls.map(call => call.method), ['getCapabilities', 'listApps']);
});

test('response byte limits apply to a complete frame and fragmented UTF-8 before dispatching the next request', async () => {
  const directory = tempDir();
  const connection = await DesktopHelperConnection.connect({ ...options(directory), limits: { maxResponseBytes: 256 } });
  connections.push(connection);
  const exact = '🌏'.repeat(58) + 'x';
  assert.equal(Buffer.byteLength(JSON.stringify({ id: 'd1', result: exact })), 256);
  assert.equal(await connection.request('fixturePayload', { text: exact, split: true }), exact);
  const rejected = assert.rejects(connection.request('fixturePayload', { text: exact + 'x' }), { code: 'DESKTOP_PROTOCOL' });
  const queued = assert.rejects(connection.request('listApps', {}), { code: 'DESKTOP_CLOSED' });
  await Promise.all([rejected, queued]);
  assert.equal(connection.closed, true);
});

test('cancellation sends a cancel frame and reports a partial-or-unknown outcome', async () => {
  const directory = tempDir();
  const log = join(directory, 'calls.jsonl');
  setEnv('FAKE_HELPER_LOG', log);
  setEnv('FAKE_DELAY_MS', '5000');
  const connection = await DesktopHelperConnection.connect(options(directory));
  connections.push(connection);
  const controller = new AbortController();
  const pending = connection.request('click', { appHandle: 'app-1', windowId: '101', x: 1, y: 1 }, {
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(pending, (error: unknown) => {
    assert.equal(error instanceof DesktopError, true);
    assert.equal((error as DesktopError).code, 'DESKTOP_CANCELLED');
    assert.equal((error as DesktopError).details.outcome, 'partial-or-unknown');
    return true;
  });
});

test('a wedged operation is reported as an unknown outcome instead of being retried', async () => {
  const directory = tempDir();
  const connection = await DesktopHelperConnection.connect(options(directory));
  connections.push(connection);
  const controller = new AbortController();
  const pending = connection.request('hang', {}, { signal: controller.signal, timeoutMs: 5000 });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(pending, (error: unknown) => {
    assert.equal(error instanceof DesktopError, true);
    assert.equal((error as DesktopError).code, 'DESKTOP_OUTCOME_UNKNOWN');
    return true;
  });
});

test('rejects requests after close', async () => {
  const directory = tempDir();
  const connection = await DesktopHelperConnection.connect(options(directory));
  await connection.close();
  await assert.rejects(connection.request('getCapabilities', {}), (error: unknown) => {
    assert.equal(error instanceof DesktopError, true);
    assert.equal((error as DesktopError).code, 'DESKTOP_CLOSED');
    return true;
  });
});

test('a confirmed empty release is valid but a closed connection cannot confirm release', async () => {
  const directory = tempDir();
  const connection = await DesktopHelperConnection.connect(options(directory));
  connections.push(connection);
  assert.deepEqual(await connection.releaseHeldInputs(), []);
  await connection.request('sendKeyEvent', { key: 'Shift', direction: 'down' });
  assert.deepEqual(await connection.releaseHeldInputs(), ['key:Shift']);
  assert.deepEqual(await connection.releaseHeldInputs(), []);
  await connection.close();
  await assert.rejects(connection.releaseHeldInputs(), { code: 'DESKTOP_CLOSED' });
});

for (const failure of ['error', 'malformed', 'malformed-entry', 'hang', 'disconnect']) {
  test('unconfirmed held-input release closes the helper connection: ' + failure, async () => {
    const directory = tempDir();
    const log = join(directory, 'calls.jsonl');
    setEnv('FAKE_HELPER_LOG', log);
    setEnv('FAKE_RELEASE_FAILURE', failure);
    const connection = await DesktopHelperConnection.connect(options(directory));
    connections.push(connection);
    await connection.request('sendKeyEvent', { key: 'Shift', direction: 'down' });
    const releasing = connection.releaseHeldInputs();
    const releaseRejected = assert.rejects(releasing, (error: unknown) => {
      assert.ok(error instanceof DesktopError);
      assert.equal(error.code, 'DESKTOP_OUTCOME_UNKNOWN');
      assert.equal(error.details.releaseConfirmed, false);
      assert.equal(error.details.outcome, 'unknown');
      if (failure === 'error') assert.equal(error.details.nativeCode, 'INPUT_CLEANUP_FAILED');
      return true;
    });
    const queuedRejected = assert.rejects(connection.request('typeText', { text: 'queued after release' }),
      { code: 'DESKTOP_CLOSED' });
    await Promise.all([releaseRejected, queuedRejected]);
    assert.equal(connection.closed, true);
    assert.equal(readFileSync(log, 'utf8').includes('queued after release'), false,
      'the request after a failed release must be rejected before native dispatch');
    await assert.rejects(connection.request('typeText', { text: 'must not dispatch' }), { code: 'DESKTOP_CLOSED' });
  });
}

for (const failure of ['error', 'hang']) {
  test('close disconnects after a best-effort release failure and remains idempotent: ' + failure, async () => {
    const directory = tempDir();
    const log = join(directory, 'calls.jsonl');
    setEnv('FAKE_HELPER_LOG', log);
    setEnv('FAKE_RELEASE_FAILURE', failure);
    const connection = await DesktopHelperConnection.connect(options(directory));
    connections.push(connection);
    await connection.request('sendKeyEvent', { key: 'Shift', direction: 'down' });
    const closing = connection.close();
    const duplicateClose = connection.close();
    await assert.rejects(connection.request('typeText', { text: 'must not dispatch during close' }), { code: 'DESKTOP_CLOSED' });
    await Promise.all([closing, duplicateClose]);
    await connection.close();
    assert.equal(connection.closed, true);
    const deadline = Date.now() + 2000;
    while (!readFileSync(log, 'utf8').includes('"method":"disconnect"')) {
      assert.ok(Date.now() < deadline, 'close must disconnect even without a confirmed release');
      await delay(5);
    }
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { method: string });
    assert.equal(calls.filter(call => call.method === 'releaseHeldInputs').length, 1);
    assert.equal(calls.some(call => call.method === 'releaseHeldInputs:done'), false);
    assert.equal(readFileSync(log, 'utf8').includes('must not dispatch during close'), false);
  });
}
