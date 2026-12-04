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
  BrowserDownload,
  BrowserDriver,
  BrowserElementInfo,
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
  snapshotDelayMs = 0;
  stubbornWaitMs = 0;
  stubbornClickMs = 0;
  openedTabs: string[] = [];
  closedTabs: string[] = [];
  historyCalls: string[] = [];
  scrolls: { x: number; y: number }[] = [];
  downloadList: BrowserDownload[] = [];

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
    if (this.snapshotDelayMs > 0) await delay(this.snapshotDelayMs);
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
    if (this.stubbornClickMs > 0) {
      // Models a Playwright click that cannot be cancelled once dispatched.
      await delay(this.stubbornClickMs);
      this.clicks += 1;
      return;
    }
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
    if (selector === '#stubborn') {
      // Deliberately ignores the abort signal to model an uncancellable action.
      await delay(this.stubbornWaitMs);
      return;
    }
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

  async openTab(url: string | null, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw signal.reason;
    this.openedTabs.push(url ?? 'about:blank');
    return 'page_3';
  }

  async closeTab(pageId: string): Promise<void> {
    this.closedTabs.push(pageId);
  }

  async history(direction: 'back' | 'forward' | 'reload', signal: AbortSignal): Promise<string | null> {
    if (signal.aborted) throw signal.reason;
    this.historyCalls.push(direction);
    return 'http://fixture.test/after-' + direction;
  }

  async scroll(deltaX: number, deltaY: number, signal: AbortSignal): Promise<{ x: number; y: number }> {
    if (signal.aborted) throw signal.reason;
    const position = { x: deltaX, y: deltaY };
    this.scrolls.push(position);
    return position;
  }

  async locate(_selector: string, _limit: number): Promise<readonly BrowserElementInfo[]> {
    return [{
      tag: 'button', text: 'Increment', attributes: { id: 'inc' },
      box: { x: 32, y: 100, width: 100, height: 40 }, visible: true,
    }];
  }

  downloads(): readonly BrowserDownload[] {
    return this.downloadList;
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
    'browser_observe', 'browser_screenshot', 'browser_locate', 'browser_downloads',
    'browser_navigate', 'browser_click', 'browser_fill', 'browser_press', 'browser_wait',
    'browser_scroll', 'browser_history', 'browser_tabs', 'browser_tab_open', 'browser_tab_close',
    'browser_tab_select', 'browser_cookies',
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

  const locateCall = await prepareTool(registry, 'browser_locate', { selector: '#inc' }, 'call_6');
  const located = await registry.execute(locateCall, toolContext('call_6'));
  const elements = JSON.parse(located.content).elements as { tag: string; visible: boolean }[];
  assert.equal(elements[0]?.tag, 'button');
  assert.equal(elements[0]?.visible, true);

  const downloadCall = await prepareTool(registry, 'browser_downloads', {}, 'call_7');
  const downloads = await registry.execute(downloadCall, toolContext('call_7'));
  assert.deepEqual(JSON.parse(downloads.content).downloads, []);

  const openCall = await prepareTool(registry, 'browser_tab_open', { url: 'http://fixture.test/popup' }, 'call_8');
  const opened = await registry.execute(openCall, toolContext('call_8'));
  assert.match(opened.content, /page_3/);
  assert.deepEqual(driver.openedTabs, ['http://fixture.test/popup']);

  const closeCall = await prepareTool(registry, 'browser_tab_close', { pageId: 'page_3' }, 'call_9');
  await registry.execute(closeCall, toolContext('call_9'));
  assert.deepEqual(driver.closedTabs, ['page_3']);

  const historyCall = await prepareTool(registry, 'browser_history', { action: 'back' }, 'call_10');
  const history = await registry.execute(historyCall, toolContext('call_10'));
  assert.match(history.content, /after-back/);
  assert.deepEqual(driver.historyCalls, ['back']);

  const scrollCall = await prepareTool(registry, 'browser_scroll', { deltaY: 640 }, 'call_11');
  const scrolled = await registry.execute(scrollCall, toolContext('call_11'));
  assert.deepEqual(JSON.parse(scrolled.content).position, { x: 0, y: 640 });
  assert.deepEqual(driver.scrolls, [{ x: 0, y: 640 }]);
});

test('drain timeout quarantines the browser so human and agent can never act together', async () => {
  const driver = new FakeDriver();
  driver.stubbornWaitMs = 250;
  const controller = makeController(driver, 50);
  await controller.launch();
  const stubborn = controller.waitFor('#stubborn', 1000);
  await delay(20);

  const report = await controller.takeover('human interrupts an uncancellable action');
  assert.equal(report.aborted, 1);
  assert.equal(report.drained, false);
  assert.equal(report.quarantined, true);
  assert.equal(controller.control, 'draining');
  assert.equal(driver.closed(), true);

  await assert.rejects(controller.humanClick(4, 4), (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'closed');
  await assert.rejects(controller.click('#inc'), (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'closed');
  await assert.rejects(stubborn, BrowserControlError);
  await delay(300);

  // Recovery is a fresh controller/driver, not reuse of the quarantined page.
  const fresh = new FakeDriver();
  const recovered = makeController(fresh);
  await recovered.launch();
  await recovered.click('#inc');
  assert.equal(fresh.clicks, 1);
});

test('a late click is drained or the context is quarantined, never handed to the human', async () => {
  const driver = new FakeDriver();
  driver.stubbornClickMs = 250;
  const controller = makeController(driver, 50);
  await controller.launch();
  const click = controller.click('#inc');
  await delay(20);
  const report = await controller.takeover('human interrupts an uncancellable click');
  assert.equal(report.aborted, 1);
  assert.equal(report.drained, false);
  assert.equal(report.quarantined, true);
  await assert.rejects(controller.humanClick(4, 4), (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'closed');
  await assert.rejects(click, BrowserControlError);
  await delay(300);
  // The click did land, but only against the quarantined context; the human
  // never received a live page after the failed drain.
  assert.equal(driver.clicks, 1);
  assert.equal(driver.closed(), true);
});

test('release keeps agent and human actions blocked until re-observation succeeds', async () => {
  const driver = new FakeDriver();
  const controller = makeController(driver);
  await controller.launch();
  await controller.takeover('inspect');
  driver.snapshotDelayMs = 120;

  const releasing = controller.release();
  await delay(20);
  assert.equal(controller.control, 'releasing');
  await assert.rejects(controller.click('#inc'), (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'transitioning');
  await assert.rejects(controller.humanClick(4, 4), (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'transitioning');

  const observation = await releasing;
  assert.equal(observation.control, 'agent');
  assert.equal(controller.control, 'agent');
  await controller.click('#inc');
  assert.equal(driver.clicks, 1);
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
