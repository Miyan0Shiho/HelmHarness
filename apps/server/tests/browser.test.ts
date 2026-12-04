import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { JsonObject, PreparedToolCall, ToolCall, ToolExecutionContext } from '@helmharness/runtime';
import { BrowserControlError, BrowserController, createBrowserTools } from '../src/browser/index.ts';
import type {
  BrowserCookieSummary,
  BrowserDriver,
  BrowserFrameProbe,
  BrowserScreenshot,
  BrowserSnapshot,
  BrowserTab,
  BrowserScreencastFrame,
} from '../src/browser/types.ts';

const testDirectories: string[] = [];
function tempDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), 'helmharness-browser-test-'));
  testDirectories.push(path);
  return path;
}
afterEach(() => {
  for (const path of testDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

const TEST_TABS: BrowserTab[] = [
  { pageId: 'page_1', url: 'http://fixture.test/', title: 'Fixture', active: true },
  { pageId: 'page_2', url: 'http://fixture.test/popup', title: 'Popup', active: false },
];

class FakeDriver implements BrowserDriver {
  launched = false;
  isClosed = false;
  clicks = 0;
  typed = '';
  navigations: string[] = [];
  selectedTab = 'page_1';
  failSnapshot = false;
  profile = '/tmp/fake-profile';
  streamActive = false;
  frameCount = 0;
  profileRemoved = false;

  async launch(): Promise<void> {
    this.launched = true;
  }

  async close(): Promise<void> {
    this.isClosed = true;
    this.profileRemoved = true;
  }

  closed(): boolean {
    return this.isClosed;
  }

  profileDirectory(): string {
    return this.profile;
  }

  viewport(): { width: number; height: number } {
    return { width: 1280, height: 800 };
  }

  async snapshot(): Promise<BrowserSnapshot> {
    if (this.failSnapshot) throw new Error('page went away');
    return { url: 'http://fixture.test/', title: 'Fixture', text: 'counter ' + String(this.clicks), tabs: TEST_TABS };
  }

  async screenshot(): Promise<BrowserScreenshot> {
    return { bytes: Buffer.from('fake-png'), width: 1280, height: 800 };
  }

  async frames(): Promise<readonly BrowserFrameProbe[]> {
    return [{ url: 'http://fixture.test/', main: true, bodyText: 'counter ' + String(this.clicks) }];
  }

  consoleTail(): readonly { type: string; text: string }[] {
    return [];
  }

  async navigate(url: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason;
    this.navigations.push(url);
  }

  async click(selector: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason;
    this.clicks += 1;
    this.selectedTab = selector;
  }

  async fill(selector: string, text: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason;
    this.typed = text;
    this.selectedTab = selector;
  }

  async press(key: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason;
    this.typed += '[' + key + ']';
  }

  async waitFor(selector: string, _timeoutMs: number, signal: AbortSignal): Promise<void> {
    if (selector !== '#never') return;
    await new Promise<void>((_resolve, reject) => {
      const onAbort = () => {
        cleanup();
        reject(signal.reason);
      };
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  tabs(): readonly BrowserTab[] {
    return TEST_TABS.map(tab => ({ ...tab, active: tab.pageId === this.selectedTab }));
  }

  async selectTab(pageId: string): Promise<void> {
    this.selectedTab = pageId;
  }

  async cookies(): Promise<readonly BrowserCookieSummary[]> {
    return [{
      name: 'fixture_session', domain: 'fixture.test', path: '/', secure: false,
      httpOnly: false, session: true, valueDigest: 'abc123',
    }];
  }

  async elementCenter(_selector: string): Promise<{ x: number; y: number }> {
    return { x: 10, y: 20 };
  }

  async humanClick(x: number, y: number): Promise<void> {
    this.clicks += 1;
    this.typed += 'click@' + String(x) + ',' + String(y);
  }

  async humanType(text: string): Promise<void> {
    this.typed += text;
  }

  async humanKey(key: string): Promise<void> {
    this.typed += '[' + key + ']';
  }

  async startScreencast(onFrame: (frame: BrowserScreencastFrame) => void): Promise<void> {
    this.streamActive = true;
    this.frameCount += 1;
    onFrame({ pageId: 'page_1', mimeType: 'image/jpeg', bytes: Buffer.from('frame'), capturedAt: Date.now() });
  }

  async stopScreencast(): Promise<void> {
    this.streamActive = false;
  }
}

function makeController(driver: FakeDriver, drainTimeoutMs = 1000): BrowserController {
  return new BrowserController({ driver, drainTimeoutMs });
}

test('takeover aborts and drains an in-flight action, then blocks new agent actions', async () => {
  const driver = new FakeDriver();
  const controller = makeController(driver);
  await controller.launch();
  assert.equal(controller.control, 'agent');

  const hungry = controller.waitFor('#never', 5000);
  await delay(30);
  assert.deepEqual(controller.state().inflight, ['waitFor #never']);

  const report = await controller.takeover('user clicked the page');
  assert.equal(report.aborted, 1);
  assert.equal(report.drained, true);
  assert.equal(report.remainingActions.length, 0);
  await assert.rejects(hungry, BrowserControlError);
  assert.equal(controller.control, 'human');
  assert.deepEqual(controller.state().inflight, []);

  await assert.rejects(controller.click('#inc'), (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'human-control');

  // Read-only observation stays available to the shared view while the human holds control.
  const observation = await controller.observe();
  assert.equal(observation.control, 'human');

  await controller.humanClick(10, 20);
  assert.equal(driver.clicks, 1);
  await controller.humanType('Alice');
  assert.match(driver.typed, /Alice/);

  const released = await controller.release();
  assert.equal(released.control, 'agent');
  await controller.click('#inc');
  assert.equal(driver.clicks, 2);
});

test('release re-observes the live page and keeps human control when observation fails', async () => {
  const driver = new FakeDriver();
  const controller = makeController(driver);
  await controller.launch();
  await controller.takeover('inspect');
  driver.failSnapshot = true;
  await assert.rejects(controller.release());
  assert.equal(controller.control, 'human');
  driver.failSnapshot = false;
  const observation = await controller.release();
  assert.equal(observation.control, 'agent');
  assert.equal(observation.title, 'Fixture');
});

test('close aborts in-flight work, closes the driver and is idempotent', async () => {
  const driver = new FakeDriver();
  const controller = makeController(driver);
  await controller.launch();
  const hungry = controller.waitFor('#never', 5000);
  await delay(20);
  await controller.close();
  await assert.rejects(hungry, BrowserControlError);
  assert.equal(driver.closed(), true);
  assert.equal(driver.profileRemoved, true);
  await assert.rejects(controller.observe(), (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'closed');
  await controller.close();
});

function toolContext(id: string): ToolExecutionContext {
  return { runId: 'run_1', sessionId: 'ses_1', toolCallId: id, signal: new AbortController().signal };
}

function toolCall(id: string, name: string): ToolCall {
  return { id, name, argumentsJson: '{}' };
}

async function prepareTool(
  registry: ReturnType<typeof createBrowserTools>,
  name: string,
  input: JsonObject,
  id: string,
): Promise<PreparedToolCall> {
  return registry.prepare(toolCall(id, name), input);
}

test('browser tools prepare without side effects and enforce the control gate', async () => {
  const driver = new FakeDriver();
  const controller = makeController(driver);
  await controller.launch();
  const artifacts = tempDirectory();
  const registry = createBrowserTools(controller, { artifactsDir: artifacts });

  const names = registry.list().map(definition => definition.name);
  assert.deepEqual(names, [
    'browser_observe', 'browser_screenshot', 'browser_navigate', 'browser_click', 'browser_fill',
    'browser_press', 'browser_wait', 'browser_tabs', 'browser_tab_select', 'browser_cookies',
  ]);
  assert.equal(registry.list().find(definition => definition.name === 'browser_click')?.requiresApproval, true);
  assert.equal(registry.list().find(definition => definition.name === 'browser_observe')?.requiresApproval, false);

  const click = await prepareTool(registry, 'browser_click', { selector: '#inc' }, 'call_1');
  assert.equal(driver.clicks, 0);
  const clicked = await registry.execute(click, toolContext('call_1'));
  assert.equal(clicked.isError, false);
  assert.equal(driver.clicks, 1);

  await controller.takeover('user');
  const blockedCall = await prepareTool(registry, 'browser_click', { selector: '#inc' }, 'call_2');
  const blocked = await registry.execute(blockedCall, toolContext('call_2'));
  assert.equal(blocked.isError, true);
  assert.match(blocked.content, /human-control/);
  assert.equal(driver.clicks, 1);

  const observeCall = await prepareTool(registry, 'browser_observe', {}, 'call_3');
  const observed = await registry.execute(observeCall, toolContext('call_3'));
  assert.equal(observed.isError, false);
  const parsed = JSON.parse(observed.content) as { control: string; cookies: { name: string }[] };
  assert.equal(parsed.control, 'human');
  assert.equal(parsed.cookies[0]?.name, 'fixture_session');

  await controller.release();
  const screenshotCall = await prepareTool(registry, 'browser_screenshot', {}, 'call_4');
  const screenshot = await registry.execute(screenshotCall, toolContext('call_4'));
  assert.equal(screenshot.isError, false);
  const shot = JSON.parse(screenshot.content) as { path: string; bytes: number };
  assert.equal(shot.bytes, Buffer.byteLength('fake-png'));
  assert.equal(existsSync(shot.path), true);

  const tabsCall = await prepareTool(registry, 'browser_tabs', {}, 'call_5');
  const tabs = await registry.execute(tabsCall, toolContext('call_5'));
  assert.equal(JSON.parse(tabs.content).tabs.length, 2);
});

test('browser tool schemas reject malformed input and unprepared execution', async () => {
  const driver = new FakeDriver();
  const controller = makeController(driver);
  await controller.launch();
  const registry = createBrowserTools(controller, { artifactsDir: tempDirectory() });
  await assert.rejects(registry.prepare(toolCall('bad_1', 'browser_click'), { selector: 5 } as unknown as JsonObject));
  await assert.rejects(registry.prepare(toolCall('bad_2', 'browser_navigate'), {} as JsonObject));
  const prepared = await prepareTool(registry, 'browser_press', { key: 'Enter' }, 'call_ok');
  await assert.rejects(
    registry.execute(prepared, toolContext('other')),
    /not prepared/,
  );
});
