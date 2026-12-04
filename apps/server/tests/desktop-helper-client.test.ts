import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DesktopError } from '../src/desktop/types.ts';
import { DesktopHelperConnection, type DesktopHelperConnectOptions } from '../src/desktop/helper-client.ts';

const fixture = fileURLToPath(new URL('./fixtures/fake-desktop-helper.mjs', import.meta.url));
const directories: string[] = [];
const connections: DesktopHelperConnection[] = [];
const saved = new Map<string, string | undefined>();

function setEnv(name: string, value: string): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  process.env[name] = value;
}

function tempDir(): string {
  // Keep the Unix socket path below macOS's 104-byte sockaddr_un limit.
  const path = mkdtempSync('/tmp/hhc-');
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
