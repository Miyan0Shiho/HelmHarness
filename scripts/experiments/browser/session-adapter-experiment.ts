/**
 * Real-Chrome acceptance for the per-Session browser adapter and HTTP wire.
 *
 * Runs a local fixture, a fresh temporary Chrome profile, the actual
 * BrowserSessionManager, the canonical tools, and the Fastify routes. It
 * checks lazy start, state/frame projection, takeover/release, stale and
 * duplicate actions, screenshots with contentBlocks, real download readback,
 * and profile/process cleanup. Run with Node 26:
 *
 *   node scripts/experiments/browser/session-adapter-experiment.ts
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from '../../../apps/server/node_modules/fastify/fastify.js';
import type { JsonValue } from '../../../packages/runtime/src/domain/json.ts';
import {
  BrowserSessionManager,
  PlaywrightDriver,
  registerBrowserRoutes,
} from '../../../apps/server/src/browser/index.ts';
import type { BrowserAction, BrowserActionResponse, BrowserFrame, BrowserView } from '../../../apps/server/src/browser/index.ts';
import { startFixtureServer, type FixtureServer } from './fixture-server.ts';

interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: unknown;
}

const repositoryRoot = resolve(import.meta.dirname, '../../..');
const startedAt = new Date().toISOString();
const outputDirectory = join(repositoryRoot, 'output', 'browser-desktop', startedAt.replace(/[:.]/g, '-'));
mkdirSync(outputDirectory, { recursive: true });
const checks: Check[] = [];
const artifacts: { name: string; path: string; bytes: number }[] = [];
let failed = false;

function check(name: string, ok: boolean, detail: unknown): boolean {
  checks.push({ name, ok, detail });
  if (!ok) failed = true;
  return ok;
}

function describe(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

function chromeVersion(): string {
  try {
    return execFileSync('defaults', ['read', '/Applications/Google Chrome.app/Contents/Info', 'CFBundleShortVersionString'], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'unknown';
  }
}

function processesUsingProfile(profile: string): string[] {
  try {
    const output = execFileSync('ps', ['-axo', 'command='], { encoding: 'utf8' });
    return output.split('\n').filter(line => line.includes(profile));
  } catch {
    return [];
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(50);
  }
  throw new Error('Timed out waiting for ' + label + '.');
}

const SESSION = 'experiment-session';
let fixture: FixtureServer | null = null;
let manager: BrowserSessionManager | null = null;
let app: ReturnType<typeof Fastify> | null = null;
let driver: PlaywrightDriver | null = null;
let driverCreations = 0;
let profile = '';
let baseUrl = '';
let unsubscribe: (() => void) | null = null;
const states: BrowserView[] = [];
const frames: BrowserFrame[] = [];

function toolContext(id: string) {
  return { runId: 'browser-session-experiment', sessionId: SESSION, toolCallId: id, signal: new AbortController().signal };
}

async function runTool(name: string, input: Record<string, unknown>, id: string): Promise<{ content: string; isError: boolean; contentBlocks?: unknown; structuredContent?: unknown }> {
  if (manager === null) throw new Error('manager is not ready');
  const registry = manager.tools(SESSION);
  const prepared = await registry.prepare({ id, name, argumentsJson: JSON.stringify(input) }, input as unknown as JsonValue);
  return await registry.execute(prepared, toolContext(id));
}

async function postAction(action: BrowserAction): Promise<{ status: number; body: BrowserActionResponse }> {
  const response = await fetch(baseUrl + '/api/sessions/' + SESSION + '/browser/actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(action),
  });
  return { status: response.status, body: await response.json() as BrowserActionResponse };
}

async function getView(): Promise<BrowserView> {
  const response = await fetch(baseUrl + '/api/sessions/' + SESSION + '/browser', { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error('GET browser state failed: ' + String(response.status));
  return await response.json() as BrowserView;
}

try {
  fixture = await startFixtureServer();
  manager = new BrowserSessionManager({
    artifactsRoot: join(outputDirectory, 'artifacts'),
    drainTimeoutMs: 3000,
    driverFactory: () => {
      driverCreations += 1;
      driver = new PlaywrightDriver({ headless: process.env.HELMHARNESS_BROWSER_HEADED !== '1' });
      return driver;
    },
  });
  app = Fastify({ logger: false });
  registerBrowserRoutes(app, {
    manager,
    hasSession: async id => id === SESSION,
    closeOnServerClose: false,
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (address === null || typeof address === 'string') throw new Error('HTTP fixture did not bind a port.');
  baseUrl = 'http://127.0.0.1:' + String(address.port);

  const stopped = await getView();
  check('session-view-stopped-without-launch', stopped.status === 'stopped' && stopped.pageId === null && driverCreations === 0, stopped);
  check('factory-not-called-before-start', driverCreations === 0, driverCreations);
  await manager.tools(SESSION).prepare({ id: 'prep', name: 'browser_click', argumentsJson: '{}' }, { selector: '#inc' });
  check('prepare-does-not-launch', driverCreations === 0, driverCreations);

  unsubscribe = manager.subscribe(SESSION, {
    state: view => states.push(view),
    frame: frame => frames.push(frame),
  });

  const start = await postAction({ kind: 'start', requestId: 'start-1' });
  check('start-accepted', start.status === 200 && start.body.accepted, start.body);
  if (start.body.accepted) {
    check('start-project-ready', start.body.view.status === 'ready' && start.body.view.control === 'agent', start.body.view);
    check('start-page-identity', start.body.view.pageId !== null && start.body.view.tabs.length === 1, start.body.view);
  }
  check('factory-called-once', driverCreations === 1, driverCreations);

  const navigate = await runTool('browser_navigate', { url: fixture.origin + '/' }, 'agent-navigate');
  check('agent-tool-navigates', navigate.isError === false, navigate.content);
  await waitUntil(() => frames.length > 0, 5000, 'a real screencast frame');
  const afterNavigate = await getView();
  check('agent-tool-updates-shared-view', afterNavigate.url.endsWith('/') && afterNavigate.title.includes('Browser Fixture'), afterNavigate);
  const currentFrame = [...frames].reverse().find(frame =>
    frame.pageId === afterNavigate.pageId && frame.revision === afterNavigate.revision);
  check(
    'frame-bound-to-current-page-revision-viewport',
    currentFrame !== undefined
      && currentFrame.width === afterNavigate.viewport.width
      && currentFrame.height === afterNavigate.viewport.height,
    currentFrame ?? null,
  );
  check('state-events-reach-subscriber', states.some(view => view.status === 'ready'), states.length);
  check(
    'frame-carries-browser-capture-time',
    currentFrame !== undefined && currentFrame.capturedAt > 0
      && Math.abs(Date.now() - currentFrame.capturedAt) < 60_000,
    currentFrame?.capturedAt ?? 0,
  );

  const cookies = await manager.session(SESSION).controller?.cookies() ?? [];
  check('fixture-cookie-in-same-context', cookies.some(cookie => cookie.name === 'fixture_session'), cookies);

  const screenshot = await runTool('browser_screenshot', {}, 'agent-screenshot');
  const blocks = screenshot.contentBlocks as { type: string; mimeType: string; data: string }[] | undefined;
  const png = blocks?.[0] === undefined ? Buffer.alloc(0) : Buffer.from(blocks[0].data, 'base64');
  const screenshotPath = join(outputDirectory, 'session-screenshot.png');
  writeFileSync(screenshotPath, png);
  artifacts.push({ name: 'session-screenshot.png', path: screenshotPath, bytes: png.length });
  check(
    'screenshot-returns-canonical-image-block',
    blocks?.[0]?.type === 'image' && blocks[0].mimeType === 'image/png'
      && png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      && !screenshot.content.includes(blocks?.[0]?.data ?? 'not-present'),
    { mimeType: blocks?.[0]?.mimeType, bytes: png.length, content: screenshot.content },
  );

  const beforeTakeover = await getView();
  const takeover = await postAction({ kind: 'takeover', requestId: 'takeover-1', revision: beforeTakeover.revision });
  check('takeover-accepted', takeover.body.accepted && takeover.body.view.control === 'human', takeover.body);
  const humanView = takeover.body.accepted ? takeover.body.view : await getView();
  const blocked = await runTool('browser_click', { selector: '#inc' }, 'agent-blocked');
  check('agent-tool-blocked-human-control', blocked.isError && /human-control/.test(blocked.content), blocked.content);

  const stalePage = await postAction({
    kind: 'click', requestId: 'stale-page', revision: humanView.revision, pageId: 'page_missing', x: 1, y: 1,
  });
  check(
    'stale-page-rejected-before-dispatch',
    stalePage.body.accepted === false && stalePage.body.error.code === 'stale_page',
    stalePage.body,
  );

  const controller = manager.session(SESSION).controller;
  if (controller === null) throw new Error('controller disappeared');
  const inc = await controller.elementCenter('#inc');
  const click = await postAction({
    kind: 'click', requestId: 'human-click-1', revision: humanView.revision, pageId: humanView.pageId ?? '',
    x: inc.x, y: inc.y, modifiers: ['Shift'], clickCount: 1,
  });
  check('human-click-through-controller', click.body.accepted, click.body);
  const afterClick = await controller.snapshot();
  check('human-click-changed-same-page', afterClick.text.split('\n').includes('1'), afterClick.text.slice(0, 200));
  if (click.body.accepted) {
    const clickView = click.body.view;
    await waitUntil(
      () => frames.some(frame => frame.pageId === clickView.pageId && frame.revision === clickView.revision),
      2_000,
      'frame after human click',
    );
    check('frame-available-after-human-action', true, { revision: clickView.revision });
  }

  const name = await controller.elementCenter('#name');
  const focus = await postAction({
    kind: 'click', requestId: 'human-focus-name', revision: click.body.accepted ? click.body.view.revision : humanView.revision,
    pageId: humanView.pageId ?? '', x: name.x, y: name.y,
  });
  check('human-focus-accepted', focus.body.accepted, focus.body);
  const typed = await postAction({
    kind: 'type', requestId: 'human-type-1', revision: focus.body.accepted ? focus.body.view.revision : humanView.revision,
    pageId: humanView.pageId ?? '', text: 'Alice',
  });
  check('human-type-through-controller', typed.body.accepted, typed.body);
  const afterType = await controller.snapshot();
  check('human-typed-into-same-page', afterType.text.includes('name=Alice'), afterType.text.slice(0, 200));

  const scrollNav = await postAction({
    kind: 'navigate', requestId: 'human-nav-scroll', revision: typed.body.accepted ? typed.body.view.revision : humanView.revision,
    pageId: humanView.pageId ?? '', url: fixture.origin + '/scroll.html',
  });
  check('human-navigate-through-controller', scrollNav.body.accepted, scrollNav.body);
  const scrollView = scrollNav.body.accepted ? scrollNav.body.view : await getView();
  const scroll = await postAction({
    kind: 'scroll', requestId: 'human-scroll-1', revision: scrollView.revision, pageId: scrollView.pageId ?? '',
    x: 640, y: 400, deltaX: 0, deltaY: 700,
  });
  check('human-scroll-through-controller', scroll.body.accepted, scroll.body);
  const back = await postAction({
    kind: 'back', requestId: 'human-back-1', revision: scroll.body.accepted ? scroll.body.view.revision : scrollView.revision,
    pageId: scrollView.pageId ?? '',
  });
  check('human-history-through-controller', back.body.accepted, back.body);
  const backView = back.body.accepted ? back.body.view : await getView();
  const mainPageId = backView.pageId;
  const newTab = await postAction({
    kind: 'new-tab', requestId: 'human-new-tab-1', revision: backView.revision, url: fixture.origin + '/popup.html',
  });
  check('human-new-tab-through-controller', newTab.body.accepted && newTab.body.view.tabs.length === 2, newTab.body);
  const tabView = newTab.body.accepted ? newTab.body.view : await getView();
  const popup = tabView.tabs.find(tab => tab.active);
  if (mainPageId !== null) {
    const select = await postAction({
      kind: 'select-tab', requestId: 'human-select-tab-1', revision: tabView.revision, tabId: mainPageId,
    });
    check('human-select-tab-through-controller', select.body.accepted && select.body.view.pageId === mainPageId, select.body);
    if (popup !== undefined && select.body.accepted) {
      const closeTab = await postAction({
        kind: 'close-tab', requestId: 'human-close-tab-1', revision: select.body.view.revision, tabId: popup.id,
      });
      check('human-close-tab-through-controller', closeTab.body.accepted && closeTab.body.view.tabs.length === 1, closeTab.body);
    }
  }

  const current = await getView();
  const beforeDuplicate = await controller.snapshot();
  const beforeCount = Number(beforeDuplicate.text.split('\n').find(line => /^[0-9]+$/.test(line)) ?? '0');
  const dupClick = await postAction({
    kind: 'click', requestId: 'duplicate-click', revision: current.revision, pageId: current.pageId ?? '',
    x: inc.x, y: inc.y,
  });
  const duplicate = await postAction({
    kind: 'click', requestId: 'duplicate-click', revision: current.revision, pageId: current.pageId ?? '',
    x: inc.x, y: inc.y,
  });
  check('duplicate-request-id-not-replayed', dupClick.body.accepted && duplicate.body.accepted, { first: dupClick.body, second: duplicate.body });
  const afterDuplicate = await controller.snapshot();
  const afterCount = Number(afterDuplicate.text.split('\n').find(line => /^[0-9]+$/.test(line)) ?? '0');
  check('duplicate-click-landed-once', afterCount === beforeCount + 1, {
    before: beforeCount, after: afterCount, text: afterDuplicate.text.slice(0, 200),
  });

  const release = await postAction({
    kind: 'release', requestId: 'release-1', revision: duplicate.body.accepted ? duplicate.body.view.revision : current.revision,
  });
  check('release-reobserves-and-returns-agent', release.body.accepted && release.body.view.control === 'agent', release.body);
  const agentAfter = await runTool('browser_click', { selector: '#inc' }, 'agent-after-release');
  check('agent-tool-accepted-after-release', agentAfter.isError === false, agentAfter.content);
  const agentAfterView = await getView();
  await waitUntil(
    () => frames.some(frame => frame.pageId === agentAfterView.pageId && frame.revision === agentAfterView.revision),
    2_000,
    'frame after agent action',
  );
  check('frame-available-after-agent-action', true, { revision: agentAfterView.revision });

  await runTool('browser_navigate', { url: fixture.origin + '/' }, 'agent-download-nav');
  await runTool('browser_click', { selector: '#download' }, 'agent-download-click');
  await waitUntil(() => manager !== null && manager.session(SESSION).controller?.downloads().length === 1, 5000, 'download capture');
  const download = manager.session(SESSION).controller?.downloads()[0];
  check('download-captured-as-real-file', download !== undefined && existsSync(download.path), download ?? null);
  const downloadRead = await runTool('browser_download_read', { id: download?.id ?? '', maxBytes: 8 }, 'download-read');
  check('download-read-is-bounded-and-real', downloadRead.isError === false && downloadRead.content === 'download', downloadRead);

  const streamAbort = new AbortController();
  const streamResponse = await fetch(baseUrl + '/api/sessions/' + SESSION + '/browser/stream', { signal: streamAbort.signal });
  const reader = streamResponse.body?.getReader();
  const firstChunk = reader === undefined ? new Uint8Array() : (await reader.read()).value ?? new Uint8Array();
  const streamText = new TextDecoder().decode(firstChunk);
  check('sse-opens-with-state-event', streamResponse.ok && streamText.includes('event: state'), streamText.slice(0, 300));
  streamAbort.abort();
  await reader?.cancel().catch(() => {});

  const profileForCleanup = manager.session(SESSION).profileDirectory();
  profile = profileForCleanup;
  const close = await postAction({ kind: 'close', requestId: 'close-1' });
  check('close-accepted', close.body.accepted && close.body.view.status === 'stopped' && close.body.view.pageId === null, close.body);
  check('close-removes-profile-directory', !existsSync(profileForCleanup), profileForCleanup);
  check('close-marks-driver-closed', (driver as unknown as { closed(): boolean } | null)?.closed() === true, (driver as unknown as { closed(): boolean } | null)?.closed() ?? false);
  let remainingProcesses = processesUsingProfile(profileForCleanup);
  for (let attempt = 0; attempt < 10 && remainingProcesses.length > 0; attempt += 1) {
    await delay(200);
    remainingProcesses = processesUsingProfile(profileForCleanup);
  }
  check('close-leaves-no-chrome-process', remainingProcesses.length === 0, remainingProcesses.slice(0, 3));
  const afterClose = await getView();
  check('get-after-close-is-stopped', afterClose.status === 'stopped' && afterClose.pageId === null, afterClose);

  console.log(JSON.stringify({
    ok: !failed,
    outputDirectory,
    checks: checks.length,
    failed: checks.filter(item => !item.ok).map(item => item.name),
    artifacts: artifacts.map(item => relative(repositoryRoot, item.path)),
  }, null, 2));
} catch (error) {
  check('experiment-completed', false, describe(error));
  console.error(describe(error));
} finally {
  unsubscribe?.();
  try { await manager?.closeAll(); } catch {}
  try { await app?.close(); } catch {}
  try { await fixture?.close(); } catch {}
  const evidence = {
    startedAt,
    finishedAt: new Date().toISOString(),
    chromeVersion: chromeVersion(),
    profile,
    baseUrl,
    outputDirectory,
    checks,
    artifacts,
    states: states.slice(-10),
    frames: frames.length,
    failed,
  };
  writeFileSync(join(outputDirectory, 'evidence.json'), JSON.stringify(evidence, null, 2));
  if (failed) process.exitCode = 1;
}
