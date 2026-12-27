import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import type { JsonObject, PreparedToolCall, ToolExecutionContext, ToolResult } from '@helmharness/runtime';
import { DesktopManager, type DesktopSessionHandle } from '../src/desktop/coordinator.ts';
import { registerDesktopRoutes } from '../src/desktop/http.ts';
import { windowsPrivateLeaf } from '../src/private-path.ts';
import { desktopRuntimePath, desktopTestDirectory } from './desktop-fixture.ts';
import {
  isDesktopActionResponse,
  isDesktopManagerView,
} from '@helmharness/contracts';

const fixture = fileURLToPath(new URL('./fixtures/fake-desktop-helper.mjs', import.meta.url));
interface Harness { manager: DesktopManager; dir: string; runtime: string; log: string; }
const active: Harness[] = [];
const saved = new Map<string, string | undefined>();

function setEnv(name: string, value: string): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  process.env[name] = value;
}

function makeManager(env: Record<string, string> = {},
  options: { drainTimeoutMs?: number; leaseWaitMs?: number } = {}): Harness {
  const dir = desktopTestDirectory();
  const runtime = desktopRuntimePath();
  const log = join(dir, 'calls.jsonl');
  setEnv('FAKE_HELPER_LOG', log);
  for (const [name, value] of Object.entries(env)) setEnv(name, value);
  const manager = new DesktopManager({
    artifactsRoot: join(dir, 'artifacts'),
    defaultWorkspace: join(dir, 'workspace'),
    drainTimeoutMs: options.drainTimeoutMs ?? 1000,
    leaseWaitMs: options.leaseWaitMs ?? 80,
    helper: {
      executablePath: process.execPath,
      executableArgs: [fixture],
      runtimeDirectory: runtime,
      connectTimeoutMs: 10_000,
      limits: { timeoutMs: 5000, graceMs: 250, screenshotTimeoutMs: 15_000 },
    },
  });
  const harness = { manager, dir, runtime, log };
  active.push(harness);
  return harness;
}

afterEach(async () => {
  for (const entry of active.splice(0)) {
    await entry.manager.close();
    rmSync(entry.dir, { recursive: true, force: true });
    rmSync(entry.runtime, { recursive: true, force: true });
  }
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
});

let sequence = 0;

function session(harness: Harness, sessionId: string): DesktopSessionHandle {
  return harness.manager.session({ sessionId, cwd: join(harness.dir, sessionId) });
}

async function call(handle: DesktopSessionHandle, name: string, input: JsonObject,
  runId: string, sessionId: string): Promise<ToolResult> {
  const id = 'call_' + String(++sequence);
  const prepared: PreparedToolCall = await handle.tools.prepare(
    { id, name, argumentsJson: JSON.stringify(input) }, input);
  const context: ToolExecutionContext = { runId, sessionId, toolCallId: id, signal: new AbortController().signal };
  return await handle.tools.execute(prepared, context);
}

function parse(result: { content: string }): Record<string, unknown> {
  return JSON.parse(result.content) as Record<string, unknown>;
}

function errorCode(result: ToolResult): string | undefined {
  if (!result.isError) return undefined;
  const value = parse(result).error;
  return typeof value === 'object' && value !== null ? (value as { code?: string }).code : undefined;
}

function calls(log: string): Array<{ t: number; method?: string; params?: JsonObject; text?: string }> {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8').trim().split('\n').filter(line => line !== '')
    .map(line => JSON.parse(line) as { t: number; method?: string; params?: JsonObject; text?: string });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(5);
  }
  throw new Error('condition was not reached before the test deadline');
}

test('session handles stay stable and list/prepare/state never start the helper', async () => {
  const harness = makeManager();
  const first = session(harness, 'ses_a');
  assert.equal(session(harness, 'ses_a'), first);
  assert.equal(first.controller.state().connected, false);
  assert.deepEqual(await first.controller.releaseHeldInputs(), []);
  assert.equal(first.tools.list().some(definition => definition.name === 'desktop_observe'), true);
  const id = 'call_prepare';
  await first.tools.prepare(
    { id, name: 'desktop_click', argumentsJson: '{"appHandle":"app-1","windowId":"101","x":1,"y":2,"revision":0}' },
    { appHandle: 'app-1', windowId: '101', x: 1, y: 2, revision: 0 });
  assert.equal(existsSync(harness.log), false, 'list/prepare must not spawn the helper');
  const state = harness.manager.state();
  assert.equal(state.mode, 'agent');
  assert.equal(state.lease, null);
  assert.equal(harness.manager.sessionView('ses_a')?.status, 'idle');
  assert.equal(isDesktopManagerView(state), true);
  assert.equal(dirname(first.artifactsDir), join(harness.dir, 'artifacts'));
  if (process.platform === 'win32') windowsPrivateLeaf(first.artifactsDir, 'directory', 'verify');
  else assert.equal(statSync(first.artifactsDir).mode & 0o777, 0o700);
  const escaped = session(harness, '../../escape');
  assert.equal(dirname(escaped.artifactsDir), join(harness.dir, 'artifacts'));
  assert.equal(escaped.artifactsDir.includes('..'), false);
});

test('one run at a time owns desktop input; terminal cleanup releases the lease', async () => {
  const harness = makeManager({ FAKE_RELEASE_DELAY_MS: '120' }, { leaseWaitMs: 500 });
  const a = session(harness, 'ses_a');
  const b = session(harness, 'ses_b');
  await call(a, 'desktop_get_app', { selector: 'Fixture App' }, 'run_a', 'ses_a');
  await call(b, 'desktop_get_app', { selector: 'Fixture App' }, 'run_b', 'ses_b');
  const first = await call(a, 'desktop_type', { appHandle: 'app-1', text: 'from-a' }, 'run_a', 'ses_a');
  assert.equal(first.isError, false, first.content);
  assert.equal(harness.manager.state().lease?.runId, 'run_a');

  const blocked = await call(b, 'desktop_type', { appHandle: 'app-1', text: 'from-b' }, 'run_b', 'ses_b');
  assert.equal(errorCode(blocked), 'DESKTOP_RUN_BUSY');
  assert.equal(calls(harness.log).some(entry => entry.method === 'typeText'
    && typeof entry.params?.text === 'string' && entry.params.text === 'from-b'), false);

  const finish = harness.manager.finishRun('run_a');
  assert.equal(harness.manager.state().lease, null);
  const queued = call(b, 'desktop_type', { appHandle: 'app-1', text: 'from-b' }, 'run_b', 'ses_b');
  await delay(30);
  assert.equal(calls(harness.log).some(entry => entry.method === 'typeText'
    && typeof entry.params?.text === 'string' && entry.params.text === 'from-b'), false,
  'a new run must not input while terminal held-input cleanup is still running');
  const finished = await finish;
  assert.equal(finished.released, true);
  const allowed = await queued;
  assert.equal(allowed.isError, false, allowed.content);
  const log = calls(harness.log);
  const done = log.find(entry => entry.method === 'releaseHeldInputs:done');
  const typed = log.find(entry => entry.method === 'typeText'
    && typeof entry.params?.text === 'string' && entry.params.text === 'from-b');
  assert.ok(done !== undefined && typed !== undefined && typed.t >= done.t);
  await harness.manager.finishRun('run_b');
});

test('human takeover gates every session and release requires re-observation', async () => {
  const harness = makeManager({ FAKE_LIST_APPS_DELAY_MS: '180' });
  const a = session(harness, 'ses_a');
  const b = session(harness, 'ses_b');
  await call(a, 'desktop_get_app', { selector: 'Fixture App' }, 'run_a', 'ses_a');
  await call(b, 'desktop_get_app', { selector: 'Fixture App' }, 'run_b', 'ses_b');
  await call(a, 'desktop_type', { appHandle: 'app-1', text: 'before-human' }, 'run_a', 'ses_a');

  const takeover = await call(a, 'desktop_control', { action: 'take', reason: 'test takeover' }, 'run_a', 'ses_a');
  assert.equal(takeover.isError, false, takeover.content);
  assert.equal(harness.manager.state().mode, 'human');
  assert.equal(a.controller.control, 'human');
  assert.equal(b.controller.control, 'human');

  const blocked = await call(b, 'desktop_type', { appHandle: 'app-1', text: 'human-blocked' }, 'run_b', 'ses_b');
  assert.equal(errorCode(blocked), 'DESKTOP_HUMAN_CONTROL');
  const secondTakeover = await call(b, 'desktop_control', { action: 'take' }, 'run_b', 'ses_b');
  assert.equal(errorCode(secondTakeover), 'DESKTOP_HUMAN_CONTROL');

  const releasing = call(a, 'desktop_control', { action: 'release' }, 'run_a', 'ses_a');
  await delay(25);
  const during = await call(b, 'desktop_type', { appHandle: 'app-1', text: 'during-release' }, 'run_b', 'ses_b');
  assert.equal(errorCode(during), 'DESKTOP_TRANSITION');
  const released = await releasing;
  assert.equal(released.isError, false, released.content);
  assert.equal(harness.manager.state().mode, 'agent');
  const allowed = await call(b, 'desktop_type', { appHandle: 'app-1', text: 'after-release' }, 'run_b', 'ses_b');
  assert.equal(allowed.isError, false, allowed.content);
  await harness.manager.finishRun('run_b');
});

test('a failed drain quarantines only that session and recoverSession restores a fresh handle', async () => {
  const harness = makeManager({ FAKE_DELAY_MS: '5000', FAKE_DELAY_TEXT: 'delayed', FAKE_IGNORE_CANCEL: '1' },
    { drainTimeoutMs: 20 });
  const a = session(harness, 'ses_a');
  const b = session(harness, 'ses_b');
  await call(a, 'desktop_get_app', { selector: 'Fixture App' }, 'run_a', 'ses_a');
  await call(b, 'desktop_get_app', { selector: 'Fixture App' }, 'run_b', 'ses_b');
  const pendingA = call(a, 'desktop_type', { appHandle: 'app-1', text: 'delayed input' }, 'run_a', 'ses_a');
  await waitFor(() => calls(harness.log).some(entry => entry.method === 'typeText'
    && typeof entry.params?.text === 'string' && entry.params.text === 'delayed input'));

  const report = await harness.manager.takeover('ses_a', 'drain must fail');
  assert.equal(report.drained, false);
  assert.equal(report.quarantined, true);
  assert.equal(harness.manager.state().mode, 'agent');
  assert.equal(a.controller.closed, true);
  assert.equal((await pendingA).isError, true);

  const blockedA = await call(a, 'desktop_type', { appHandle: 'app-1', text: 'closed' }, 'run_a2', 'ses_a');
  assert.equal(errorCode(blockedA), 'DESKTOP_CLOSED');
  const allowedB = await call(b, 'desktop_type', { appHandle: 'app-1', text: 'from-b' }, 'run_b', 'ses_b');
  assert.equal(allowedB.isError, false, allowedB.content);
  await harness.manager.finishRun('run_b');

  await harness.manager.recoverSession('ses_a');
  const recovered = session(harness, 'ses_a');
  assert.notEqual(recovered, a);
  await call(recovered, 'desktop_get_app', { selector: 'Fixture App' }, 'run_a3', 'ses_a');
  const recoveredType = await call(recovered, 'desktop_type', { appHandle: 'app-1', text: 'recovered' }, 'run_a3', 'ses_a');
  assert.equal(recoveredType.isError, false, recoveredType.content);
});

test('terminal cleanup releases held keys and explicit release_inputs keeps the run lease', async () => {
  const harness = makeManager();
  const a = session(harness, 'ses_a');
  const b = session(harness, 'ses_b');
  await call(a, 'desktop_get_app', { selector: 'Fixture App' }, 'run_a', 'ses_a');
  await call(b, 'desktop_get_app', { selector: 'Fixture App' }, 'run_b', 'ses_b');

  const held = await call(a, 'desktop_key', { appHandle: 'app-1', key: 'Shift', event: 'down' }, 'run_a', 'ses_a');
  assert.equal(held.isError, false, held.content);
  const finished = await harness.manager.finishRun('run_a');
  assert.equal(finished.released, true);
  assert.equal(finished.releasedInputs.includes('key:Shift'), true, JSON.stringify(finished));

  await call(a, 'desktop_type', { appHandle: 'app-1', text: 'new-run' }, 'run_a2', 'ses_a');
  const heldAgain = await call(a, 'desktop_key', { appHandle: 'app-1', key: 'Shift', event: 'down' }, 'run_a2', 'ses_a');
  assert.equal(heldAgain.isError, false, heldAgain.content);
  const releaseInputs = await call(a, 'desktop_control', { action: 'release_inputs' }, 'run_a2', 'ses_a');
  assert.equal(releaseInputs.isError, false, releaseInputs.content);
  assert.deepEqual(parse(releaseInputs).releasedInputs, ['key:Shift']);
  assert.equal(harness.manager.state().lease?.runId, 'run_a2');

  const blocked = await call(b, 'desktop_type', { appHandle: 'app-1', text: 'still-blocked' }, 'run_b', 'ses_b');
  assert.equal(errorCode(blocked), 'DESKTOP_RUN_BUSY');
  await harness.manager.finishRun('run_a2');
  const allowed = await call(b, 'desktop_type', { appHandle: 'app-1', text: 'now-allowed' }, 'run_b', 'ses_b');
  assert.equal(allowed.isError, false, allowed.content);
  await harness.manager.finishRun('run_b');
});

test('failed terminal release reports unconfirmed cleanup and requires explicit session recovery', async () => {
  const harness = makeManager();
  const failureFile = join(harness.dir, 'release-failure');
  setEnv('FAKE_RELEASE_FAILURE_FILE', failureFile);
  const a = session(harness, 'ses_a');
  const b = session(harness, 'ses_b');
  assert.equal((await call(a, 'desktop_key', { appHandle: 'app-1', key: 'Shift', event: 'down' }, 'run_a', 'ses_a')).isError, false);
  writeFileSync(failureFile, 'error');
  const finished = await harness.manager.finishRun('run_a', 'ses_a');
  assert.equal(finished.released, false, 'release failure cannot be reported as confirmed cleanup');
  assert.deepEqual(finished.releasedInputs, []);
  assert.equal(a.controller.closed, true);
  assert.equal(a.view().status, 'quarantined');
  assert.equal(session(harness, 'ses_a'), a, 'session(record) cannot bypass explicit recovery');
  assert.equal(errorCode(await call(a, 'desktop_type', { appHandle: 'app-1', text: 'must not dispatch' }, 'run_a2', 'ses_a')),
    'DESKTOP_CLOSED');
  assert.equal(calls(harness.log).some(entry => entry.params?.text === 'must not dispatch'), false);

  rmSync(failureFile);
  assert.equal((await call(b, 'desktop_key', { appHandle: 'app-1', key: 'Control', event: 'down' }, 'run_b', 'ses_b')).isError, false);
  const releaseCount = calls(harness.log).filter(entry => entry.method === 'releaseHeldInputs').length;
  assert.equal((await harness.manager.finishRun('run_a', 'ses_a')).released, false);
  await a.controller.close();
  await harness.manager.recoverSession('ses_a');
  assert.equal(harness.manager.state().lease?.runId, 'run_b');
  assert.equal(calls(harness.log).filter(entry => entry.method === 'releaseHeldInputs').length, releaseCount,
    'duplicate terminal, close and recovery of A cannot release B inputs');
  const finishedB = await harness.manager.finishRun('run_b', 'ses_b');
  assert.deepEqual(finishedB.releasedInputs, ['key:Control']);
  const recovered = session(harness, 'ses_a');
  assert.notEqual(recovered, a);
  assert.equal((await call(recovered, 'desktop_type', { appHandle: 'app-1', text: 'recovered' }, 'run_a3', 'ses_a')).isError, false);
  assert.equal((await harness.manager.finishRun('run_a3', 'ses_a')).released, true,
    'confirmed empty held-input cleanup remains successful');
});

test('explicit release_inputs failure closes the session and terminal does not claim success', async () => {
  const harness = makeManager({ FAKE_RELEASE_FAILURE: 'error' });
  const a = session(harness, 'ses_a');
  await call(a, 'desktop_key', { appHandle: 'app-1', key: 'Shift', event: 'down' }, 'run_a', 'ses_a');
  const releaseInputs = await call(a, 'desktop_control', { action: 'release_inputs' }, 'run_a', 'ses_a');
  assert.equal(errorCode(releaseInputs), 'DESKTOP_OUTCOME_UNKNOWN');
  assert.equal(a.controller.closed, true);
  assert.equal((await harness.manager.finishRun('run_a', 'ses_a')).released, false);
});

test('takeover cannot claim handover after failed release and recovery preserves the human gate', async () => {
  const harness = makeManager({ FAKE_RELEASE_FAILURE: 'error', FAKE_RELEASE_FAILURE_KEY: 'Shift' });
  const a = session(harness, 'ses_a');
  const b = session(harness, 'ses_b');
  await call(a, 'desktop_key', { appHandle: 'app-1', key: 'Shift', event: 'down' }, 'run_a', 'ses_a');
  await b.controller.getApp('Fixture App');
  const failed = await harness.manager.takeover('ses_a', 'release must fail');
  assert.equal(failed.drained, false);
  assert.equal(failed.quarantined, true);
  assert.equal(a.controller.closed, true);
  assert.equal(a.view().status, 'quarantined');
  assert.equal(b.controller.closed, false);
  assert.equal(harness.manager.state().mode, 'agent');
  assert.equal((await call(b, 'desktop_type', { appHandle: 'app-1', text: 'healthy session' }, 'run_b', 'ses_b')).isError, false);
  await harness.manager.finishRun('run_b');

  assert.equal((await harness.manager.takeover('ses_b', 'human control')).drained, true);
  assert.equal(harness.manager.state().mode, 'human');
  await harness.manager.recoverSession('ses_a');
  const recovered = session(harness, 'ses_a');
  assert.equal(harness.manager.state().mode, 'human');
  assert.equal(recovered.controller.control, 'human');
  assert.equal(errorCode(await call(recovered, 'desktop_type', { appHandle: 'app-1', text: 'human blocked' }, 'run_a2', 'ses_a')),
    'DESKTOP_HUMAN_CONTROL');
  await harness.manager.release('ses_b');
  assert.equal((await call(recovered, 'desktop_type', { appHandle: 'app-1', text: 'after handback' }, 'run_a2', 'ses_a')).isError, false);
});

test('close aborts in-flight input and rejects a run waiting for the lease', async () => {
  const harness = makeManager({ FAKE_DELAY_MS: '5000', FAKE_DELAY_TEXT: 'closing' });
  const a = session(harness, 'ses_a');
  const b = session(harness, 'ses_b');
  await call(a, 'desktop_get_app', { selector: 'Fixture App' }, 'run_a', 'ses_a');
  await call(b, 'desktop_get_app', { selector: 'Fixture App' }, 'run_b', 'ses_b');
  const inflight = call(a, 'desktop_type', { appHandle: 'app-1', text: 'closing now' }, 'run_a', 'ses_a');
  await waitFor(() => calls(harness.log).some(entry => entry.method === 'typeText'
    && typeof entry.params?.text === 'string' && entry.params.text === 'closing now'));
  const waiting = call(b, 'desktop_type', { appHandle: 'app-1', text: 'waiting' }, 'run_b', 'ses_b');
  await delay(15);
  const closing = harness.manager.close();
  const inflightResult = await inflight;
  const waitingResult = await waiting;
  assert.equal(inflightResult.isError, true);
  assert.equal(waitingResult.isError, true);
  await closing;
  assert.equal(harness.manager.state().sessions.length, 0);
});

test('over-limit screenshots are saved with an accurate non-attached error', async () => {
  const limit = 4 * 1024 * 1024;
  const harness = makeManager({ FAKE_SCREENSHOT_BYTES: String(limit + 1) });
  const a = session(harness, 'ses_a');
  await call(a, 'desktop_get_app', { selector: 'Fixture App' }, 'run_a', 'ses_a');
  await call(a, 'desktop_observe', { appHandle: 'app-1' }, 'run_a', 'ses_a');
  const result = await call(a, 'desktop_screenshot', { appHandle: 'app-1', windowId: '101' }, 'run_a', 'ses_a');
  assert.equal(result.isError, true, result.content);
  const value = parse(result);
  assert.equal(value.inline, false);
  assert.equal(result.contentBlocks, undefined);
  assert.match(String(value.note), /not attached/);
  assert.match(String(value.note), /4 MiB/);
  assert.match(String(value.note), /has not seen/);
  assert.equal(existsSync(String(value.path)), true);
  assert.equal(statSync(String(value.path)).size, limit + 1);
});

test('HTTP state and control handlers do not connect the helper', async () => {
  const harness = makeManager();
  const app = Fastify();
  registerDesktopRoutes(app, harness.manager, {
    resolveSession: async sessionId => sessionId === 'ses_a'
      ? { sessionId, cwd: join(harness.dir, 'ses_a') }
      : null,
  });
  await app.ready();
  try {
    const stateResponse = await app.inject({ method: 'GET', url: '/api/desktop' });
    assert.equal(stateResponse.statusCode, 200);
    assert.equal(isDesktopManagerView(stateResponse.json()), true);
    const sessionResponse = await app.inject({ method: 'GET', url: '/api/sessions/ses_a/desktop' });
    assert.equal(sessionResponse.statusCode, 200);
    assert.equal(existsSync(harness.log), false, 'GET must not spawn the helper');

    const invalid = await app.inject({
      method: 'POST', url: '/api/sessions/ses_a/desktop/control',
      payload: { requestId: 'r1', action: 'walk' },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(isDesktopActionResponse(invalid.json()), true);

    const takeover = await app.inject({
      method: 'POST', url: '/api/sessions/ses_a/desktop/control',
      payload: { requestId: 'r2', action: 'take', reason: 'http takeover' },
    });
    assert.equal(takeover.statusCode, 200);
    const accepted = takeover.json();
    assert.equal(isDesktopActionResponse(accepted), true);
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.view.mode, 'human');
    assert.equal(existsSync(harness.log), false, 'takeover without a connection must not spawn the helper');
  } finally {
    await app.close();
  }
});
