#!/usr/bin/env node
/**
 * Fixture desktop helper used by tests. It mirrors the real helper's
 * launch/ready/socket protocol and the subset of methods the desktop client
 * uses. It never touches macOS Accessibility, Screen Recording or input APIs.
 *
 * Environment:
 *   FAKE_HELPER_LOG           append each request as one JSON line
 *   FAKE_ACCESSIBILITY=0      report missing Accessibility permission
 *   FAKE_SCREEN_RECORDING=0   report missing Screen Recording permission
 *   FAKE_HELD_INPUTS=0        report no held keys/buttons on release
 *   FAKE_DELAY_MS             delay click/typeText replies (cancellable)
 *   FAKE_RELEASE_FAILURE      error, malformed, malformed-entry, hang or disconnect
 *   FAKE_RELEASE_FAILURE_FILE read the failure mode from this file on each release
 *   FAKE_RELEASE_FAILURE_KEY  fail only while this key is held by the connection
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const mode = argv[0];
const option = name => {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
};
const runtimeKey = option('--runtime-key');
const runtimeDirectory = option('--runtime-directory');
if (runtimeKey === undefined || runtimeDirectory === undefined) {
  process.stderr.write('fake-helper: --runtime-key and --runtime-directory are required\n');
  process.exit(2);
}
const pipe = option('--pipe');
const socketPath = pipe ?? join(runtimeDirectory, runtimeKey + '.sock');
const readyPath = join(runtimeDirectory, runtimeKey + '.ready');

function log(entry) {
  const file = process.env.FAKE_HELPER_LOG;
  if (file === undefined || file === '') return;
  appendFileSync(file, JSON.stringify({ t: Date.now(), ...entry }) + '\n');
}

function remember(record, connection) {
  if (mode === '--serve') log({ connection, ...record });
}

if (mode === '--ensure-shared') {
  mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
  if (await canConnect(socketPath)) {
    const ready = readReady();
    process.stdout.write(JSON.stringify({ type: 'ready', protocol: 1, runtimeKey, pid: ready.pid, instanceId: ready.instanceId }) + '\n');
    process.exit(0);
  }
  const child = spawn(process.execPath, [process.argv[1], '--serve', '--runtime-key', runtimeKey,
    '--runtime-directory', runtimeDirectory, ...(pipe ? ['--pipe', pipe] : [])],
    { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await canConnect(socketPath)) {
      const ready = readReady();
      process.stdout.write(JSON.stringify({ type: 'ready', protocol: 1, runtimeKey, pid: ready.pid, instanceId: ready.instanceId }) + '\n');
      process.exit(0);
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  process.stderr.write('fake-helper: server did not start\n');
  process.exit(1);
}

if (mode !== '--serve') {
  process.stderr.write('fake-helper: unknown mode ' + String(mode) + '\n');
  process.exit(2);
}

const instanceId = 'fixture-instance';
let connections = 0;
let connectionSeq = 0;
let idleTimer = null;
const server = createServer(socket => {
  connections += 1;
  if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
  const connectionId = 'conn-' + String(++connectionSeq);
  const held = new Map();
  let hello = false;
  let buffer = '';
  const timers = new Map();
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line === '') continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.type === 'hello') {
        hello = true;
        socket.write(JSON.stringify({ type: 'ready', protocol: 1, runtimeKey, pid: process.pid, instanceId }) + '\n');
        continue;
      }
      if (frame.type === 'cancel') {
        if (process.env.FAKE_IGNORE_CANCEL === '1') continue;
        const timer = timers.get(frame.id);
        if (timer !== undefined) {
          clearTimeout(timer);
          timers.delete(frame.id);
          reply(socket, frame.id, { error: { code: 'NATIVE_CANCELLED', message: 'fixture operation cancelled' } });
        }
        continue;
      }
      handle(socket, frame, timers, held, connectionId);
    }
  });
  socket.on('close', () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    connections -= 1;
    if (hello) log({ connection: connectionId, method: 'disconnect', released: [...held.values()] });
    if (connections === 0) {
      idleTimer = setTimeout(() => {
        server.close();
        cleanup();
      }, 1000);
      idleTimer.unref();
    }
  });
  socket.on('error', () => {});
});

server.on('error', error => {
  process.stderr.write('fake-helper: ' + error.message + '\n');
  process.exit(1);
});

server.listen(socketPath, () => {
  writeFileSync(readyPath, JSON.stringify({ pid: process.pid, instanceId }) + '\n', { mode: 0o600 });
  try { const mask = 0o700; void mask; } catch {}
});

function cleanup() {
  try { unlinkSync(readyPath); } catch {}
  if (!pipe) try { unlinkSync(socketPath); } catch {}
  process.exit(0);
}
process.on('SIGTERM', cleanup);
process.on('SIGINT', cleanup);

function reply(socket, id, value) {
  socket.write(JSON.stringify({ id, ...value }) + '\n');
}

function handle(socket, frame, timers, held, connectionId) {
  const { id, method, params } = frame;
  if (typeof id !== 'string' || typeof method !== 'string') return;
  remember({ method, params }, connectionId);
  const accessibility = process.env.FAKE_ACCESSIBILITY !== '0';
  const screenRecording = process.env.FAKE_SCREEN_RECORDING !== '0';
  const permissionError = !accessibility && method !== 'getCapabilities' && method !== 'permissionStatus' &&
    method !== 'listApps' && method !== 'findApps' && method !== 'getApp' && method !== 'listWindows' &&
    method !== 'screenshot' && method !== 'releaseHeldInputs' && method !== 'getHeldInputs'
    ? { error: { code: 'PERMISSION_DENIED', message: 'Accessibility permission is required' } }
    : null;
  if (permissionError !== null) {
    reply(socket, id, permissionError);
    return;
  }
  switch (method) {
    case 'fixturePayload': {
      const bytes = Buffer.from(JSON.stringify({ id, result: params.text }) + '\n');
      if (params.split) {
        const offset = bytes.indexOf(0xf0) + 1;
        socket.write(bytes.subarray(0, offset));
        setTimeout(() => socket.write(bytes.subarray(offset)), 20);
      } else {
        socket.write(bytes);
      }
      return;
    }
    case 'getCapabilities':
      reply(socket, id, { result: { permissions: { accessibility, screenRecording }, sessionLocked: false } });
      return;
    case 'permissionStatus':
      reply(socket, id, { result: { platform: 'darwin', accessibility, screenRecording,
        helper: { pid: process.pid, name: 'Fixture Helper', path: process.argv[1] },
        parent: { pid: process.ppid } } });
      return;
    case 'listApps':
      setTimeout(() => reply(socket, id, { result: [{ pid: 501, name: 'Fixture App', bundleId: 'com.example.fixture' }] }),
        Number(process.env.FAKE_LIST_APPS_DELAY_MS ?? 0));
      return;
    case 'findApps':
      reply(socket, id, { result: [{ id: 'com.example.fixture', displayName: 'Fixture App', path: '/tmp/Fixture.app', isRunning: true, pid: 501 }] });
      return;
    case 'getApp':
      reply(socket, id, { result: { appHandle: 'app-1', pid: 501, name: 'Fixture App', bundleId: 'com.example.fixture',
        running: true, authorization: { id: 'macos:bundle-id:fixture', name: 'Fixture App', persistable: true } } });
      return;
    case 'listWindows':
      reply(socket, id, { result: [windowRecord()] });
      return;
    case 'getState':
      reply(socket, id, { result: {
        appHandle: 'app-1', windowId: typeof params.windowId === 'string' ? params.windowId : null,
        focusedWindowId: '101', snapshotId: 'snap-' + String(Date.now()),
        tree: 'AX scope=window offsets=UTF-16\n- [0] AXWindow title=Fixture\n  - [1] AXButton title=OK actions=Press',
        elements: [{ elementId: '1', role: 'AXButton', title: 'OK', value: null, description: null,
          identifier: 'ok', bounds: [10, 10, 80, 30], actions: ['AXPress'], enabled: true, selected: null }],
        windows: [windowRecord()], truncated: false } });
      return;
    case 'listActions':
      reply(socket, id, { result: ['AXPress'] });
      return;
    case 'screenshot': {
      const requestedBytes = Number(process.env.FAKE_SCREENSHOT_BYTES ?? 0);
      const data = requestedBytes > 0
        ? Buffer.alloc(requestedBytes, 7).toString('base64')
        : 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      reply(socket, id, { result: { mimeType: 'image/png', data,
        pixelWidth: 1, pixelHeight: 1, bounds: { x: 0, y: 0, width: 800, height: 600 },
        coordinateSpace: 'window-points', windowId: typeof params.windowId === 'string' ? params.windowId : '101' } });
      return;
    }
    case 'sendKeyEvent': {
      if (params.direction === 'down') held.set('key:' + String(params.key), { kind: 'key', key: String(params.key) });
      else if (params.direction === 'up') held.delete('key:' + String(params.key));
      reply(socket, id, { result: { dispatched: true } });
      return;
    }
    case 'releaseHeldInputs':
    case 'getHeldInputs': {
      if (method === 'releaseHeldInputs') {
        const failureFile = process.env.FAKE_RELEASE_FAILURE_FILE;
        const failure = failureFile === undefined ? process.env.FAKE_RELEASE_FAILURE
          : existsSync(failureFile) ? readFileSync(failureFile, 'utf8').trim() : '';
        const failureKey = process.env.FAKE_RELEASE_FAILURE_KEY;
        if (failureKey === undefined || held.has('key:' + failureKey)) {
          if (failure === 'error') {
            reply(socket, id, { error: { code: 'INPUT_CLEANUP_FAILED', message: 'fixture held-input release failed' } });
            return;
          }
          if (failure === 'malformed' || failure === 'malformed-entry') {
            reply(socket, id, { result: failure === 'malformed' ? { released: [] } : [{ kind: 'key' }] });
            return;
          }
          if (failure === 'hang') return;
          if (failure === 'disconnect') {
            socket.destroy();
            return;
          }
        }
      }
      const answer = () => {
        const values = process.env.FAKE_HELD_INPUTS === '0' ? [] : [...held.values()];
        if (process.env.FAKE_HELD_INPUTS !== '0') held.clear();
        if (method === 'releaseHeldInputs') log({ connection: connectionId, method: 'releaseHeldInputs:done', released: values });
        reply(socket, id, { result: values });
      };
      if (method === 'releaseHeldInputs' && Number(process.env.FAKE_RELEASE_DELAY_MS ?? 0) > 0) {
        const timer = setTimeout(answer, Number(process.env.FAKE_RELEASE_DELAY_MS));
        timers.set(id, timer);
        return;
      }
      // Release clears the ledger; a read-only getHeldInputs must report before clearing.
      if (method === 'getHeldInputs') {
        reply(socket, id, { result: process.env.FAKE_HELD_INPUTS === '0' ? [] : [...held.values()] });
        return;
      }
      answer();
      return;
    }
    case 'hang':
      return;
    case 'nativeError':
      reply(socket, id, { error: { code: 'STALE_SNAPSHOT', message: 'fixture snapshot expired' } });
      return;
    default: {
      const delay = Number(process.env.FAKE_DELAY_MS ?? '0');
      const delayText = process.env.FAKE_DELAY_TEXT;
      const respond = () => {
        timers.delete(id);
        reply(socket, id, { result: { dispatched: true } });
      };
      const delayedText = method === 'typeText' && (delayText === undefined || String(params.text).includes(delayText));
      if (delay > 0 && (method === 'click' || delayedText)) {
        const timer = setTimeout(respond, delay);
        timers.set(id, timer);
        return;
      }
      respond();
    }
  }
}

function windowRecord() {
  return { windowId: '101', appName: 'Fixture App', title: 'Fixture Window',
    bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true, onCurrentSpace: true };
}

function readReady() {
  try {
    const value = JSON.parse(readFileSync(readyPath, 'utf8'));
    return { pid: typeof value.pid === 'number' ? value.pid : process.pid, instanceId: typeof value.instanceId === 'string' ? value.instanceId : 'fixture' };
  } catch {
    return { pid: process.pid, instanceId: 'fixture' };
  }
}

async function canConnect(path) {
  if (!pipe && !existsSync(path)) return false;
  return await new Promise(resolve => {
    import('node:net').then(({ Socket }) => {
      const socket = new Socket();
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => { socket.destroy(); resolve(false); });
      socket.connect(path);
    });
  });
}
