import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { JsonObject, PreparedToolCall, ToolExecutionContext, ToolResult } from '@helmharness/runtime';
import { ToolInputError } from '@helmharness/runtime';
import { DesktopController } from '../src/desktop/controller.ts';
import { DesktopError } from '../src/desktop/types.ts';
import { createDesktopTools, type DesktopToolRegistry } from '../src/desktop/tools.ts';

const fixture = fileURLToPath(new URL('./fixtures/fake-desktop-helper.mjs', import.meta.url));
const created: { controller: DesktopController; dir: string; runtime: string }[] = [];
const saved = new Map<string, string | undefined>();

test('unacknowledged cancellation keeps its uncertain outcome and releases prior held inputs', async () => {
  const { controller, log } = makeSession({ FAKE_DELAY_MS: '800', FAKE_IGNORE_CANCEL: '1' });
  await controller.getApp('Fixture App');
  const observed = await controller.observe({ appHandle: 'app-1' });
  await controller.keyEvent('app-1', 'a', 'down', { signal: new AbortController().signal });
  const abort = new AbortController();
  const outcome = controller.click({ appHandle: 'app-1', windowId: '101', x: 10, y: 10,
    revision: observed.revision }, { signal: abort.signal }).then(() => null, error => error);
  const started = Date.now();
  while (!readFileSync(log, 'utf8').includes('"method":"click"')) {
    assert.ok(Date.now() - started < 2000);
    await delay(5);
  }
  abort.abort();
  const error: unknown = await outcome;
  assert.ok(error instanceof DesktopError);
  assert.equal(error.code, 'DESKTOP_OUTCOME_UNKNOWN');
  assert.deepEqual(error.details.releasedInputs, ['key:a']);
  assert.ok(readFileSync(log, 'utf8').includes('"method":"releaseHeldInputs"'));
});

for (const ignoreCancel of ['0', '1']) {
  test('cancellation with unconfirmed input release quarantines its controller: ignoreCancel=' + ignoreCancel, async () => {
    const { controller, log } = makeSession({ FAKE_DELAY_MS: '800', FAKE_IGNORE_CANCEL: ignoreCancel,
      FAKE_RELEASE_FAILURE: 'error' });
    await controller.getApp('Fixture App');
    await controller.keyEvent('app-1', 'Shift', 'down', { signal: new AbortController().signal });
    const abort = new AbortController();
    const pending = controller.typeText('app-1', 'cancelled input', { signal: abort.signal });
    const rejected = assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof DesktopError);
      assert.equal(error.code, 'DESKTOP_OUTCOME_UNKNOWN');
      assert.equal(error.details.releaseConfirmed, false);
      assert.equal(error.details.interruptedCode, ignoreCancel === '1' ? 'DESKTOP_OUTCOME_UNKNOWN' : 'DESKTOP_CANCELLED');
      return true;
    });
    const deadline = Date.now() + 2000;
    while (!readFileSync(log, 'utf8').includes('"method":"typeText"')) {
      assert.ok(Date.now() < deadline);
      await delay(5);
    }
    abort.abort();
    await rejected;
    assert.equal(controller.closed, true);
    assert.equal(controller.state().connected, false);
    await assert.rejects(controller.typeText('app-1', 'must not dispatch', { signal: new AbortController().signal }),
      { code: 'DESKTOP_CLOSED' });
    assert.equal(readFileSync(log, 'utf8').includes('must not dispatch'), false);
    await controller.close();
    await controller.close();
  });
}

function setEnv(name: string, value: string): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  process.env[name] = value;
}

function makeSession(env: Record<string, string> = {}, drainTimeoutMs?: number): {
  controller: DesktopController;
  registry: DesktopToolRegistry;
  dir: string;
  log: string;
} {
  // Keep the helper's Unix socket path below macOS's 104-byte sockaddr_un limit.
  const dir = mkdtempSync('/tmp/hht-');
  // The helper appends "/<64-hex>.sock"; keep that path under 104 bytes.
  const runtime = mkdtempSync('/tmp/hhr-');
  const log = join(dir, 'calls.jsonl');
  setEnv('FAKE_HELPER_LOG', log);
  for (const [name, value] of Object.entries(env)) setEnv(name, value);
  const controller = new DesktopController({
    sessionId: 'ses_1',
    workspace: join(dir, 'workspace'),
    artifactsDir: join(dir, 'artifacts'),
    ...(drainTimeoutMs === undefined ? {} : { drainTimeoutMs }),
    helper: {
      executablePath: process.execPath,
      executableArgs: [fixture],
      runtimeDirectory: runtime,
      connectTimeoutMs: 10_000,
      limits: { timeoutMs: 5000, graceMs: 250, screenshotTimeoutMs: 2000 },
    },
  });
  created.push({ controller, dir, runtime });
  return { controller, registry: createDesktopTools(controller), dir, log };
}

afterEach(async () => {
  for (const entry of created.splice(0)) {
    await entry.controller.close();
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

async function call(registry: DesktopToolRegistry, name: string, input: JsonObject,
  sessionId = 'ses_1', signal: AbortSignal = new AbortController().signal): Promise<ToolResult> {
  const id = 'call_' + String(++sequence);
  const prepared: PreparedToolCall = await registry.prepare(
    { id, name, argumentsJson: JSON.stringify(input) }, input);
  const context: ToolExecutionContext = { runId: 'run_1', sessionId, toolCallId: id, signal };
  return await registry.execute(prepared, context);
}

function parse(result: { content: string }): Record<string, unknown> {
  return JSON.parse(result.content) as Record<string, unknown>;
}

test('desktop tool definitions and prepare stay side-effect free', async () => {
  const { registry, log } = makeSession();
  const names = registry.list().map(definition => definition.name);
  assert.equal(names.includes('desktop_observe'), true);
  assert.equal(names.includes('desktop_click'), true);
  assert.equal(registry.list().find(definition => definition.name === 'desktop_click')?.requiresApproval, true);
  assert.equal(registry.list().find(definition => definition.name === 'desktop_observe')?.requiresApproval, false);
  const id = 'call_prepare';
  await registry.prepare({ id, name: 'desktop_click', argumentsJson: '{"appHandle":"app-1","windowId":"101","x":1,"y":2,"revision":0}' },
    { appHandle: 'app-1', windowId: '101', x: 1, y: 2, revision: 0 });
  assert.equal(existsSync(log), false, 'prepare must not spawn the helper');
  await assert.rejects(
    registry.prepare({ id: 'bad', name: 'desktop_click', argumentsJson: '{}' }, {}),
    (error: unknown) => error instanceof ToolInputError,
  );
});

test('permissions, app acquisition, observation and session ownership', async () => {
  const { registry } = makeSession();
  const permissions = parse(await call(registry, 'desktop_permissions', {}));
  assert.equal((permissions.accessibility as boolean), true);
  assert.match((permissions.settings as { accessibility: string }).accessibility, /System Settings/);

  const appResult = parse(await call(registry, 'desktop_get_app', { selector: 'Fixture App' }));
  assert.equal((appResult.app as { appHandle: string }).appHandle, 'app-1');

  const observed = parse(await call(registry, 'desktop_observe', { appHandle: 'app-1' }));
  assert.equal(observed.revision, 1);
  assert.match(String(observed.snapshotId), /^snap-/);
  assert.match(String(observed.tree), /AXButton/);

  const wrongSession = await call(registry, 'desktop_permissions', {}, 'ses_other');
  assert.equal(wrongSession.isError, true);
  assert.equal((parse(wrongSession).error as { code: string }).code, 'DESKTOP_SESSION_MISMATCH');
});

test('stale observation revisions are rejected before dispatch', async () => {
  const { registry, log } = makeSession();
  await call(registry, 'desktop_get_app', { selector: 'Fixture App' });
  const first = parse(await call(registry, 'desktop_observe', { appHandle: 'app-1' }));
  const snapshotId = String(first.snapshotId);
  const invoke = await call(registry, 'desktop_invoke', {
    appHandle: 'app-1', snapshotId, elementId: '1', revision: Number(first.revision),
  });
  assert.equal(invoke.isError, false, invoke.content);

  const second = parse(await call(registry, 'desktop_observe', { appHandle: 'app-1' }));
  assert.equal(second.revision, 2);
  const stale = await call(registry, 'desktop_invoke', {
    appHandle: 'app-1', snapshotId, elementId: '1', revision: Number(first.revision),
  });
  assert.equal(stale.isError, true);
  assert.equal((parse(stale).error as { code: string }).code, 'DESKTOP_STALE_OBSERVATION');
  const dispatched = readFileSync(log, 'utf8').split('\n').filter(line => line.includes('"method":"invoke"'));
  assert.equal(dispatched.length, 1, 'the stale invoke must not reach the helper');
});

test('coordinate click, text, and human takeover gate', async () => {
  const { controller, registry } = makeSession();
  await call(registry, 'desktop_get_app', { selector: 'Fixture App' });
  const observed = parse(await call(registry, 'desktop_observe', { appHandle: 'app-1' }));
  const revision = Number(observed.revision);

  const click = await call(registry, 'desktop_click', {
    appHandle: 'app-1', windowId: '101', x: 20, y: 20, revision,
  });
  assert.equal(click.isError, false, click.content);

  const typed = await call(registry, 'desktop_type', { appHandle: 'app-1', text: 'hello' });
  assert.equal(typed.isError, false, typed.content);

  const takeover = await call(registry, 'desktop_control', { action: 'take', reason: 'test takeover' });
  assert.equal(takeover.isError, false, takeover.content);
  assert.equal(controller.control, 'human');
  const blocked = await call(registry, 'desktop_type', { appHandle: 'app-1', text: 'nope' });
  assert.equal(blocked.isError, true);
  assert.equal((parse(blocked).error as { code: string }).code, 'DESKTOP_HUMAN_CONTROL');

  const released = await call(registry, 'desktop_control', { action: 'release' });
  assert.equal(released.isError, false, released.content);
  assert.equal(controller.control, 'agent');
  const allowed = await call(registry, 'desktop_type', { appHandle: 'app-1', text: 'again' });
  assert.equal(allowed.isError, false, allowed.content);
});

test('screenshot returns a file artifact and canonical image content without base64 in its fallback', async () => {
  const { registry } = makeSession();
  await call(registry, 'desktop_get_app', { selector: 'Fixture App' });
  await call(registry, 'desktop_observe', { appHandle: 'app-1' });
  const result = await call(registry, 'desktop_screenshot', { appHandle: 'app-1', windowId: '101' });
  assert.equal(result.isError, false, result.content);
  const value = parse(result);
  assert.equal(existsSync(String(value.path)), true);
  assert.match(String(value.note), /attached as image/);
  assert.equal('data' in value, false);
  const image = result.contentBlocks?.[0];
  assert.ok(image?.type === 'image');
  assert.deepEqual(Buffer.from(image.data, 'base64'), readFileSync(String(value.path)));
  assert.ok(!result.content.includes(image.data));
});

test('closing while the helper connects closes the late socket before any desktop request', async () => {
  const { controller, log } = makeSession();
  const pending = assert.rejects(controller.permissions(), { code: 'DESKTOP_CLOSED' });
  await controller.close();
  await pending;
  assert.equal(controller.state().connected, false);
  assert.equal(controller.closed, true);
  const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
  assert.ok(!calls.includes('"method":"getCapabilities"'));
});

test('desktop release rejects agent input until re-observation completes', async () => {
  const { controller, registry, log } = makeSession({ FAKE_LIST_APPS_DELAY_MS: '150' });
  await call(registry, 'desktop_get_app', { selector: 'Fixture App' });
  await controller.takeover('Test release barrier');
  const release = controller.release();
  assert.equal(controller.control, 'releasing');
  const blocked = await call(registry, 'desktop_type', { appHandle: 'app-1', text: 'must not arrive' });
  assert.equal(blocked.isError, true);
  await release;
  assert.equal(controller.control, 'agent');
  assert.ok(!readFileSync(log, 'utf8').includes('must not arrive'));
});

test('a desktop action that cannot drain quarantines its connection before human handover', async () => {
  const { controller, registry, log } = makeSession({ FAKE_DELAY_MS: '5000', FAKE_IGNORE_CANCEL: '1' }, 10);
  await call(registry, 'desktop_get_app', { selector: 'Fixture App' });
  const pending = call(registry, 'desktop_type', { appHandle: 'app-1', text: 'delayed input' });
  for (let attempt = 0; attempt < 100 && !readFileSync(log, 'utf8').includes('"method":"typeText"'); attempt += 1) await delay(5);
  assert.ok(readFileSync(log, 'utf8').includes('"method":"typeText"'));
  const report = await controller.takeover('Need human control');
  assert.equal(report.drained, false);
  assert.equal(report.quarantined, true);
  assert.equal(controller.closed, true);
  assert.equal(controller.state().connected, false);
  assert.notEqual(controller.control, 'human');
  assert.equal((await pending).isError, true);
});

test('missing permissions return a clear error with the System Settings path', async () => {
  const { registry } = makeSession({ FAKE_ACCESSIBILITY: '0' });
  await call(registry, 'desktop_get_app', { selector: 'Fixture App' });
  const observed = await call(registry, 'desktop_observe', { appHandle: 'app-1' });
  assert.equal(observed.isError, true);
  const error = parse(observed).error as { code: string; message: string; permission: string };
  assert.equal(error.code, 'DESKTOP_PERMISSION_DENIED');
  assert.equal(error.permission, 'accessibility');
  assert.match(error.message, /Privacy & Security > Accessibility/);
});

test('closed sessions reject further work', async () => {
  const { controller, registry } = makeSession();
  await call(registry, 'desktop_permissions', {});
  await controller.close();
  const result = await call(registry, 'desktop_permissions', {});
  assert.equal(result.isError, true);
  assert.equal((parse(result).error as { code: string }).code, 'DESKTOP_CLOSED');
});
