import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { JsonObject, PreparedToolCall, ToolCall, ToolExecutionContext } from '@helmharness/runtime';
import { BrowserControlError, BrowserController, BrowserSessionManager, createBrowserTools, isBrowserFrame, isBrowserView, registerBrowserRoutes } from '../src/browser/index.ts';
import Fastify from 'fastify';
import type {
  BrowserClickOptions,
  BrowserCookieSummary,
  BrowserDownload,
  BrowserDriver,
  BrowserElementInfo,
  BrowserFrameProbe,
  BrowserModifier,
  BrowserPageInfo,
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
  launchCount = 0;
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
  pageInfoDelayMs = 0;
  stubbornWaitMs = 0;
  stubbornClickMs = 0;
  openedTabs: string[] = [];
  closedTabs: string[] = [];
  historyCalls: string[] = [];
  scrolls: { x: number; y: number }[] = [];
  downloadList: BrowserDownload[] = [];
  lastClickOptions: BrowserClickOptions | null = null;
  lastKey: { key: string; modifiers: readonly BrowserModifier[] } | null = null;
  humanClickDelayMs = 0;
  frameCallback: ((frame: BrowserScreencastFrame) => void) | null = null;
  frameClock: () => number = () => Date.now();

  async launch(): Promise<void> {
    this.launchCount += 1;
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
  }

  async fill(selector: string, text: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason;
    this.typed = text;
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

  async pageInfo(): Promise<BrowserPageInfo> {
    if (this.pageInfoDelayMs > 0) await delay(this.pageInfoDelayMs);
    const tabs = this.tabs();
    const active = tabs.find(tab => tab.active);
    return { pageId: active?.pageId ?? null, url: active?.url ?? '', title: active?.title ?? '', tabs };
  }

  async humanClick(x: number, y: number, options: BrowserClickOptions): Promise<void> {
    if (this.humanClickDelayMs > 0) await delay(this.humanClickDelayMs);
    this.clicks += 1;
    this.lastClickOptions = options;
    this.typed += 'click@' + String(x) + ',' + String(y);
  }

  async humanType(text: string): Promise<void> {
    this.typed += text;
  }

  async humanKey(key: string, modifiers: readonly BrowserModifier[]): Promise<void> {
    this.lastKey = { key, modifiers };
    this.typed += '[' + key + ']';
  }

  async humanScroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    this.typed += 'scroll@' + String(x) + ',' + String(y);
    this.scrolls.push({ x: deltaX, y: deltaY });
  }

  async startScreencast(onFrame: (frame: BrowserScreencastFrame) => void): Promise<void> {
    this.streamActive = true;
    this.frameCount += 1;
    this.frameCallback = onFrame;
    onFrame({ pageId: 'page_1', mimeType: 'image/jpeg', bytes: Buffer.from('frame'), capturedAt: this.frameClock() });
  }

  emitFrame(frame: BrowserScreencastFrame): void {
    this.frameCallback?.(frame);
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

function toolContextWithSignal(id: string, signal: AbortSignal): ToolExecutionContext {
  return { runId: 'run_1', sessionId: 'ses_1', toolCallId: id, signal };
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
    'browser_observe', 'browser_screenshot', 'browser_locate', 'browser_downloads', 'browser_download_read',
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
  const blocks = (screenshot as { contentBlocks?: readonly { type: string; mimeType: string; data: string }[] }).contentBlocks;
  assert.equal(blocks?.[0]?.type, 'image');
  assert.equal(blocks?.[0]?.mimeType, 'image/png');
  assert.equal(Buffer.from(blocks?.[0]?.data ?? '', 'base64').toString(), 'fake-png');
  assert.doesNotMatch(screenshot.content, /ZmFrZS1wbmc=/);
  const structured = (screenshot as { structuredContent?: { path: string; bytes: number } }).structuredContent;
  assert.equal(structured?.bytes, Buffer.byteLength('fake-png'));
  assert.equal(existsSync(structured?.path ?? ''), true);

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

test('pre-cancelled registry context performs zero browser action', async () => {
  const driver = new FakeDriver();
  const controller = makeController(driver);
  await controller.launch();
  const registry = createBrowserTools(controller, { artifactsDir: tempDirectory() });
  const aborted = new AbortController();
  aborted.abort();
  const prepared = await prepareTool(registry, 'browser_click', { selector: '#inc' }, 'cancel_1');
  const result = await registry.execute(prepared, toolContextWithSignal('cancel_1', aborted.signal));
  assert.equal(result.isError, true);
  assert.match(result.content, /cancelled/);
  assert.equal(driver.clicks, 0);
  assert.equal(controller.control, 'agent');
});

test('aborting a run stops an in-flight wait and leaves control usable', async () => {
  const driver = new FakeDriver();
  const controller = makeController(driver);
  await controller.launch();
  const registry = createBrowserTools(controller, { artifactsDir: tempDirectory() });
  const abort = new AbortController();
  const prepared = await prepareTool(registry, 'browser_wait', { selector: '#never', timeoutMs: 5000 }, 'cancel_2');
  const execution = registry.execute(prepared, toolContextWithSignal('cancel_2', abort.signal));
  await delay(20);
  abort.abort();
  const result = await execution;
  assert.equal(result.isError, true);
  assert.match(result.content, /cancelled/);
  assert.equal(controller.control, 'agent');
  assert.deepEqual(controller.state().inflight, []);
  await controller.click('#inc');
  assert.equal(driver.clicks, 1);
});

test('an uncancellable click is drained before a cancelled tool returns', async () => {
  const driver = new FakeDriver();
  driver.stubbornClickMs = 220;
  const controller = makeController(driver);
  await controller.launch();
  const registry = createBrowserTools(controller, { artifactsDir: tempDirectory() });
  const abort = new AbortController();
  const prepared = await prepareTool(registry, 'browser_click', { selector: '#inc' }, 'cancel_3');
  const startedAt = Date.now();
  const execution = registry.execute(prepared, toolContextWithSignal('cancel_3', abort.signal));
  await delay(20);
  abort.abort();
  const result = await execution;
  const elapsed = Date.now() - startedAt;
  assert.equal(result.isError, true);
  assert.match(result.content, /cancelled/);
  assert.ok(elapsed >= 180, 'tool waited for the uncancellable click to settle, elapsed=' + String(elapsed));
  assert.equal(driver.clicks, 1);
  await delay(150);
  assert.equal(driver.clicks, 1, 'no late click after the cancelled tool returned');
  assert.equal(controller.control, 'agent');
});

test('human action API is human-only, serialized and boundary-checked', async () => {
  const driver = new FakeDriver();
  const controller = makeController(driver);
  await controller.launch();
  await assert.rejects(controller.humanClick(10, 10), (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'agent-control');

  await controller.takeover('panel human');
  const before = controller.revision;
  const navigated = await controller.humanNavigate('http://fixture.test/next');
  assert.equal(navigated.pageId, 'page_1');
  assert.equal(navigated.revision, before + 1);
  assert.deepEqual(driver.navigations, ['http://fixture.test/next']);

  const clicked = await controller.humanClick(10, 20, {
    button: 'right', clickCount: 2, modifiers: ['Shift', 'Control'],
  });
  assert.equal(clicked.revision, before + 2);
  assert.deepEqual(driver.lastClickOptions, { button: 'right', clickCount: 2, modifiers: ['Shift', 'Control'] });

  await controller.humanKey('a', ['Meta']);
  assert.deepEqual(driver.lastKey, { key: 'a', modifiers: ['Meta'] });

  const scrolled = await controller.humanScroll(40, 50, 0, 320);
  assert.equal(scrolled.revision, before + 4);
  assert.deepEqual(driver.scrolls.at(-1), { x: 0, y: 320 });

  await controller.humanHistory('forward');
  assert.deepEqual(driver.historyCalls, ['forward']);
  await controller.humanNewTab('http://fixture.test/popup');
  assert.deepEqual(driver.openedTabs, ['http://fixture.test/popup']);
  await controller.humanSelectTab('page_2');
  assert.equal(controller.tabs().find(tab => tab.active)?.pageId, 'page_2');
  await controller.humanCloseTab('page_2');
  assert.deepEqual(driver.closedTabs, ['page_2']);

  await assert.rejects(controller.humanClick(5000, 10), (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'invalid-action');
  await assert.rejects(controller.humanScroll(10, 10, 0, 20_000), (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'invalid-action');
  await assert.rejects(controller.humanNavigate('javascript:alert(1)'), (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'invalid-action');
  await assert.rejects(controller.humanSelectTab('missing'), (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'invalid-action');
});

test('queued human actions run one at a time', async () => {
  const driver = new FakeDriver();
  driver.humanClickDelayMs = 80;
  const controller = makeController(driver);
  await controller.launch();
  await controller.takeover('panel human');
  const first = controller.humanClick(10, 10);
  const second = controller.humanClick(20, 20);
  await delay(30);
  assert.equal(driver.clicks, 0);
  await delay(70);
  assert.equal(driver.clicks, 1);
  await Promise.all([first, second]);
  assert.equal(driver.clicks, 2);
});


test('human actions re-check revision and page before dispatch', async () => {
  const driver = new FakeDriver();
  const controller = makeController(driver);
  await controller.launch();
  await controller.takeover('panel human');
  const view = await controller.pageState();

  await assert.rejects(
    controller.humanClick(10, 10, {}, { revision: view.revision - 1, pageId: view.pageId }),
    (error: unknown) => error instanceof BrowserControlError && error.code === 'stale-revision',
  );
  await assert.rejects(
    controller.humanClick(10, 10, {}, { revision: view.revision, pageId: 'page_2' }),
    (error: unknown) => error instanceof BrowserControlError && error.code === 'stale-page',
  );
  assert.equal(driver.clicks, 0);

  const accepted = await controller.humanClick(10, 10, {}, { revision: view.revision, pageId: view.pageId });
  assert.equal(driver.clicks, 1);
  assert.ok(accepted.revision > view.revision);
  await assert.rejects(
    controller.humanClick(10, 10, {}, { revision: view.revision, pageId: view.pageId }),
    (error: unknown) => error instanceof BrowserControlError && error.code === 'stale-revision',
  );
});

test('release drains an in-flight human action before returning agent control', async () => {
  const driver = new FakeDriver();
  driver.humanClickDelayMs = 120;
  const controller = makeController(driver);
  await controller.launch();
  await controller.takeover('panel human');
  const click = controller.humanClick(10, 10);
  await delay(20);
  assert.deepEqual(controller.state().inflight, ['humanClick']);

  const released = await controller.release();
  assert.equal(released.control, 'agent');
  assert.equal(controller.control, 'agent');
  assert.equal(driver.clicks, 1);
  await assert.rejects(click, (error: unknown) =>
    error instanceof BrowserControlError && error.code === 'transitioning');
  await delay(150);
  assert.equal(driver.clicks, 1, 'the drained human click cannot land after release');
});

test('download read returns bounded real artifact bytes', async () => {
  const driver = new FakeDriver();
  const controller = makeController(driver);
  await controller.launch();
  const directory = tempDirectory();
  const path = join(directory, 'fixture-download.txt');
  writeFileSync(path, 'download fixture body' + String.fromCharCode(10));
  driver.downloadList = [{
    id: 'download_1', filename: 'fixture-download.txt', url: 'http://fixture.test/download.txt',
    path, bytes: 22, failure: null, completedAt: Date.now(),
  }];
  const registry = createBrowserTools(controller, { artifactsDir: directory });

  const first = await prepareTool(registry, 'browser_download_read', { id: 'download_1', maxBytes: 8 }, 'read_1');
  const firstResult = await registry.execute(first, toolContext('read_1'));
  assert.equal(firstResult.isError, false);
  assert.equal(firstResult.content, 'download');
  const firstMeta = (firstResult as { structuredContent?: { bytes: number; truncated: boolean; nextOffset: number | null } }).structuredContent;
  assert.equal(firstMeta?.bytes, 8);
  assert.equal(firstMeta?.truncated, true);
  assert.equal(firstMeta?.nextOffset, 8);

  const second = await prepareTool(registry, 'browser_download_read', { id: 'download_1', offset: 8 }, 'read_2');
  const secondResult = await registry.execute(second, toolContext('read_2'));
  assert.equal(secondResult.content, ' fixture body' + String.fromCharCode(10));
  const secondMeta = (secondResult as { structuredContent?: { truncated: boolean } }).structuredContent;
  assert.equal(secondMeta?.truncated, false);

  await assert.rejects(
    registry.prepare(toolCall('read_big', 'browser_download_read'), { id: 'download_1', maxBytes: 300_000 } as JsonObject),
    /input does not match/,
  );
});

test('session adapter lazily starts, isolates frames and serializes panel actions', async () => {
  const driver = new FakeDriver();
  let factoryCalls = 0;
  const manager = new BrowserSessionManager({
    artifactsRoot: tempDirectory(),
    driverFactory: () => { factoryCalls += 1; return driver; },
  });

  const stopped = await manager.view('ses_1');
  assert.equal(isBrowserView(stopped), true);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.control, 'agent');
  assert.equal(stopped.pageId, null);
  assert.equal(stopped.revision, 0);
  assert.equal(factoryCalls, 0);
  assert.equal(driver.launchCount, 0);

  const tools = manager.tools('ses_1');
  await tools.prepare(toolCall('prepared_1', 'browser_click'), { selector: '#inc' });
  assert.equal(factoryCalls, 0);
  assert.equal(driver.launchCount, 0);

  const started = await manager.dispatch('ses_1', { kind: 'start', requestId: 'start_1' });
  assert.equal(started.accepted, true);
  if (!started.accepted) throw new Error('start rejected');
  assert.equal(isBrowserView(started.view), true);
  assert.equal(started.view.status, 'ready');
  assert.equal(started.view.control, 'agent');
  assert.equal(started.view.pageId, 'page_1');
  assert.equal(started.view.tabs.length, 2);
  assert.equal(factoryCalls, 1);
  assert.equal(driver.launchCount, 1);

  const frames: { pageId: string; revision: number; data: string }[] = [];
  const unsubscribe = manager.subscribe('ses_1', { frame: frame => frames.push(frame) });
  driver.emitFrame({ pageId: 'page_2', mimeType: 'image/jpeg', bytes: Buffer.from('other-page'), capturedAt: Date.now() + 1 });
  assert.equal(frames.length, 0);
  driver.emitFrame({ pageId: 'page_1', mimeType: 'image/jpeg', bytes: Buffer.from('same-page'), capturedAt: Date.now() + 2 });
  assert.equal(frames.length, 1);
  assert.equal(isBrowserFrame(frames[0]), true);
  assert.equal(frames[0]?.revision, started.view.revision);
  assert.equal(Buffer.from(frames[0]?.data ?? '', 'base64').toString(), 'same-page');

  const takeover = await manager.dispatch('ses_1', {
    kind: 'takeover', requestId: 'takeover_1', revision: started.view.revision,
  });
  assert.equal(takeover.accepted, true);
  if (!takeover.accepted) throw new Error('takeover rejected');
  assert.equal(takeover.view.control, 'human');

  const agentClick = await tools.prepare(toolCall('agent_1', 'browser_click'), { selector: '#inc' });
  const agentResult = await tools.execute(agentClick, toolContext('agent_1'));
  assert.equal(agentResult.isError, true);
  assert.match(agentResult.content, /human-control/);
  assert.equal(driver.clicks, 0);

  const stale = await manager.dispatch('ses_1', {
    kind: 'click', requestId: 'stale_1', revision: takeover.view.revision, pageId: 'page_2', x: 1, y: 1,
  });
  assert.equal(stale.accepted, false);
  if (stale.accepted) throw new Error('stale page accepted');
  assert.equal(stale.error.code, 'stale_page');

  const click = await manager.dispatch('ses_1', {
    kind: 'click', requestId: 'click_1', revision: takeover.view.revision, pageId: 'page_1', x: 10, y: 10,
  });
  assert.equal(click.accepted, true);
  assert.equal(driver.clicks, 1);
  if (!click.accepted) throw new Error('click rejected');

  const duplicate = await manager.dispatch('ses_1', {
    kind: 'click', requestId: 'click_1', revision: takeover.view.revision, pageId: 'page_1', x: 10, y: 10,
  });
  assert.equal(duplicate.accepted, true);
  assert.equal(driver.clicks, 1, 'duplicate requestId must not replay the click');

  const release = await manager.dispatch('ses_1', {
    kind: 'release', requestId: 'release_1', revision: click.view.revision,
  });
  assert.equal(release.accepted, true);
  if (!release.accepted) throw new Error('release rejected');
  assert.equal(release.view.control, 'agent');

  const beforeAgentClick = await manager.view('ses_1');
  const agentAfterRelease = await tools.prepare(toolCall('agent_2', 'browser_click'), { selector: '#inc' });
  const agentAfterResult = await tools.execute(agentAfterRelease, toolContext('agent_2'));
  assert.equal(agentAfterResult.isError, false);
  const afterAgentClick = await manager.view('ses_1');
  assert.ok(afterAgentClick.revision > beforeAgentClick.revision, 'agent tool publishes the new revision');

  const closed = await manager.dispatch('ses_1', { kind: 'close', requestId: 'close_1' });
  assert.equal(closed.accepted, true);
  if (!closed.accepted) throw new Error('close rejected');
  assert.equal(closed.view.status, 'stopped');
  assert.equal(closed.view.pageId, null);
  assert.equal(driver.closed(), true);
  assert.equal(driver.profileRemoved, true);
  unsubscribe();
  await manager.closeAll();
});

test('session close then start recreates the browser with monotonic revision', async () => {
  const drivers: FakeDriver[] = [];
  const manager = new BrowserSessionManager({
    artifactsRoot: tempDirectory(),
    driverFactory: () => {
      const next = new FakeDriver();
      drivers.push(next);
      return next;
    },
  });
  const first = await manager.dispatch('ses_restart', { kind: 'start', requestId: 'restart-start-1' });
  assert.equal(first.accepted, true);
  if (!first.accepted) throw new Error('first start rejected');
  const closed = await manager.dispatch('ses_restart', { kind: 'close', requestId: 'restart-close' });
  assert.equal(closed.accepted, true);
  if (!closed.accepted) throw new Error('close rejected');
  assert.equal(drivers[0]?.closed(), true);

  const second = await manager.dispatch('ses_restart', { kind: 'start', requestId: 'restart-start-2' });
  assert.equal(second.accepted, true);
  if (!second.accepted) throw new Error('second start rejected');
  assert.equal(second.view.status, 'ready');
  assert.ok(second.view.revision > first.view.revision);
  assert.ok(second.view.revision > closed.view.revision);
  assert.equal(drivers.length, 2);
  assert.equal(drivers[1]?.launchCount, 1);
  await manager.closeAll();
});

test('browser HTTP routes never launch on GET and return contract responses', async () => {
  const driver = new FakeDriver();
  const manager = new BrowserSessionManager({ artifactsRoot: tempDirectory(), driverFactory: () => driver });
  const app = Fastify();
  registerBrowserRoutes(app, {
    manager,
    hasSession: async id => id === 'ses_1',
    closeOnServerClose: false,
  });
  try {
    const get = await app.inject({ method: 'GET', url: '/api/sessions/ses_1/browser' });
    assert.equal(get.statusCode, 200);
    assert.equal((get.json() as { status: string }).status, 'stopped');
    assert.equal(driver.launchCount, 0);

    const missing = await app.inject({ method: 'GET', url: '/api/sessions/nope/browser' });
    assert.equal(missing.statusCode, 404);

    const invalid = await app.inject({
      method: 'POST', url: '/api/sessions/ses_1/browser/actions',
      payload: { kind: 'not-an-action', requestId: 'bad_1' },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal((invalid.json() as { accepted: boolean }).accepted, false);
    assert.equal(driver.launchCount, 0);

    const start = await app.inject({
      method: 'POST', url: '/api/sessions/ses_1/browser/actions',
      payload: { kind: 'start', requestId: 'start_http' },
    });
    assert.equal(start.statusCode, 200);
    assert.equal((start.json() as { accepted: boolean }).accepted, true);
    assert.equal(driver.launchCount, 1);

    const state = await app.inject({ method: 'GET', url: '/api/sessions/ses_1/browser' });
    assert.equal((state.json() as { status: string }).status, 'ready');
  } finally {
    await app.close();
    await manager.closeAll();
  }
});

test('artifact directories hash-isolate colliding session ids', () => {
  const manager = new BrowserSessionManager({ artifactsRoot: tempDirectory() });
  const slash = manager.artifactsDirectory('a/b');
  const underscore = manager.artifactsDirectory('a_b');
  assert.notEqual(slash, underscore);
  assert.equal(slash, manager.artifactsDirectory('a/b'));
  assert.match(slash, /a_b-[0-9a-f]{16}$/);
});

test('frames from a previous controller are rejected after close/start', async () => {
  const drivers: FakeDriver[] = [];
  const manager = new BrowserSessionManager({
    artifactsRoot: tempDirectory(),
    driverFactory: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; },
  });
  const first = await manager.dispatch('ses_frames', { kind: 'start', requestId: 'frames-start-1' });
  assert.equal(first.accepted, true);
  const frames: { pageId: string; revision: number }[] = [];
  const unsubscribe = manager.subscribe('ses_frames', { frame: frame => frames.push(frame) });
  await manager.dispatch('ses_frames', { kind: 'close', requestId: 'frames-close' });
  const second = await manager.dispatch('ses_frames', { kind: 'start', requestId: 'frames-start-2' });
  assert.equal(second.accepted, true);
  if (!second.accepted) throw new Error('second start rejected');
  frames.length = 0;

  drivers[0]?.emitFrame({
    pageId: 'page_1', mimeType: 'image/jpeg', bytes: Buffer.from('old-controller'), capturedAt: Date.now() + 1_000,
  });
  await delay(10);
  assert.equal(frames.length, 0, 'old controller callback must be ignored');

  drivers[1]?.emitFrame({
    pageId: 'page_1', mimeType: 'image/jpeg', bytes: Buffer.from('new-controller'), capturedAt: Date.now() + 5_000,
  });
  await delay(10);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.revision, second.view.revision);
  unsubscribe();
  await manager.closeAll();
});

test('a capture from before an action is not relabeled with the new revision', async () => {
  const driver = new FakeDriver();
  const manager = new BrowserSessionManager({ artifactsRoot: tempDirectory(), driverFactory: () => driver });
  const started = await manager.dispatch('ses_capture', { kind: 'start', requestId: 'capture-start' });
  assert.equal(started.accepted, true);
  if (!started.accepted) throw new Error('start rejected');
  const frames: { revision: number; data: string }[] = [];
  const unsubscribe = manager.subscribe('ses_capture', { frame: frame => frames.push(frame) });
  frames.length = 0;
  const oldCapture = Date.now();

  const tools = manager.tools('ses_capture');
  const prepared = await tools.prepare(toolCall('capture-click', 'browser_click'), { selector: '#inc' });
  const result = await tools.execute(prepared, toolContext('capture-click'));
  assert.equal(result.isError, false);
  const afterAction = await manager.view('ses_capture');
  assert.ok(afterAction.revision > started.view.revision);
  const baseline = frames.length;
  assert.ok(baseline >= 1, 'the explicit post-observation screenshot is present');

  driver.emitFrame({
    pageId: 'page_1', mimeType: 'image/jpeg', bytes: Buffer.from('pre-action-capture'), capturedAt: oldCapture,
  });
  await delay(10);
  assert.equal(frames.length, baseline, 'pre-action capture must not be relabeled');
  assert.equal(
    frames.some(frame => Buffer.from(frame.data, 'base64').toString() === 'pre-action-capture'),
    false,
  );

  driver.emitFrame({
    pageId: 'page_1', mimeType: 'image/jpeg', bytes: Buffer.from('post-action-capture'), capturedAt: Date.now() + 2_000,
  });
  await delay(10);
  assert.equal(frames.length, baseline + 1);
  assert.equal(frames.at(-1)?.revision, afterAction.revision);
  unsubscribe();
  await manager.closeAll();
});

test('pure reads do not re-arm the frame gate', async () => {
  const driver = new FakeDriver();
  let now = 1_000_000;
  driver.frameClock = () => now;
  const manager = new BrowserSessionManager({
    artifactsRoot: tempDirectory(), driverFactory: () => driver, clock: () => now,
  });
  const started = await manager.dispatch('ses_read_gate', { kind: 'start', requestId: 'read-gate-start' });
  assert.equal(started.accepted, true);
  const frames: { revision: number; data: string }[] = [];
  const unsubscribe = manager.subscribe('ses_read_gate', { frame: frame => frames.push(frame) });
  await delay(0);
  frames.length = 0;
  now += 10;
  const capture = now;
  now += 10;
  await manager.view('ses_read_gate');
  await manager.view('ses_read_gate');
  driver.emitFrame({
    pageId: 'page_1', mimeType: 'image/jpeg', bytes: Buffer.from('read-gate'), capturedAt: capture,
  });
  await delay(10);
  assert.equal(
    frames.some(frame => Buffer.from(frame.data, 'base64').toString() === 'read-gate'),
    true,
    'a read must not invalidate an otherwise current frame',
  );
  unsubscribe();
  await manager.closeAll();
});

test('SSE initial snapshot cannot overwrite a concurrent newer state', async () => {
  const oldView = {
    sessionId: 'ses_sse_order', status: 'ready', control: 'agent', revision: 4, pageId: 'page_1',
    url: 'http://fixture.test/old', title: 'old', tabs: [], viewport: { width: 1280, height: 800 },
    error: null, updatedAt: 100,
  } as const;
  const newView = {
    ...oldView, revision: 5, url: 'http://fixture.test/new', title: 'new', updatedAt: 200,
  } as const;
  let subscribeCalled = false;
  const fakeManager = {
    view: async () => oldView,
    subscribe: (_sessionId: string, listener: { state?: (view: unknown) => void }) => {
      subscribeCalled = true;
      listener.state?.(newView);
      return () => {};
    },
    closeAll: async () => {},
  } as unknown as BrowserSessionManager;
  const app = Fastify();
  registerBrowserRoutes(app, {
    manager: fakeManager,
    hasSession: async id => id === 'ses_sse_order',
    closeOnServerClose: false,
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (address === null || typeof address === 'string') throw new Error('SSE ordering server did not bind');
  const response = await fetch('http://127.0.0.1:' + String(address.port) + '/api/sessions/ses_sse_order/browser/stream');
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('SSE ordering body missing');
  const first = await reader.read();
  const text = new TextDecoder().decode(first.value ?? new Uint8Array());
  assert.equal(subscribeCalled, true);
  assert.match(text, /"revision":5/);
  assert.doesNotMatch(text, /"revision":4/);
  try { await app.close(); } finally {
    await reader.cancel().catch(() => {});
  }
});

test('a late pageState cannot overwrite a newer view after close/start', async () => {
  const drivers: FakeDriver[] = [];
  const manager = new BrowserSessionManager({
    artifactsRoot: tempDirectory(),
    driverFactory: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; },
  });
  const first = await manager.dispatch('ses_late_view', { kind: 'start', requestId: 'late-view-start-1' });
  assert.equal(first.accepted, true);
  if (drivers[0] === undefined) throw new Error('first driver missing');
  drivers[0].pageInfoDelayMs = 150;
  const late = manager.view('ses_late_view');
  await delay(20);
  await manager.dispatch('ses_late_view', { kind: 'close', requestId: 'late-view-close' });
  const second = await manager.dispatch('ses_late_view', { kind: 'start', requestId: 'late-view-start-2' });
  assert.equal(second.accepted, true);
  if (!second.accepted) throw new Error('second start rejected');
  const lateView = await late;
  assert.equal(lateView.status, 'ready');
  assert.equal(lateView.revision, second.view.revision);
  assert.equal(lateView.pageId, second.view.pageId);
  await manager.closeAll();
});

test('server close ends a held browser SSE without reader cancellation', async () => {
  const manager = new BrowserSessionManager({ artifactsRoot: tempDirectory(), driverFactory: () => new FakeDriver() });
  const app = Fastify();
  registerBrowserRoutes(app, {
    manager,
    hasSession: async id => id === 'ses_sse',
    closeOnServerClose: false,
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (address === null || typeof address === 'string') throw new Error('SSE test server did not bind');
  const url = 'http://127.0.0.1:' + String(address.port) + '/api/sessions/ses_sse/browser/stream';
  const response = await fetch(url);
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('SSE body missing');
  const first = await reader.read();
  const text = new TextDecoder().decode(first.value ?? new Uint8Array());
  assert.match(text, /event: state/);
  assert.match(text, /"status":"stopped"/);

  try {
    await Promise.race([
      app.close(),
      delay(5_000).then(() => { throw new Error('app.close waited for the held SSE reader'); }),
    ]);
  } finally {
    await reader.cancel().catch(() => {});
    await manager.closeAll();
  }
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
