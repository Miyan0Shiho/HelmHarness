/**
 * Real-browser experiment for the v0.2 in-app browser route.
 *
 * Proves, with a locally served fixture and a fresh Chrome profile, that one
 * controlled Chromium instance can serve DOM tools, the human input bridge,
 * screenshots and a CDP screencast while both sides share pages, tabs and
 * cookies. Run with:
 *   node scripts/experiments/browser/same-instance-experiment.ts
 * Set HELMHARNESS_BROWSER_HEADED=1 to watch the same run with a visible window.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserController, BrowserControlError, PlaywrightDriver } from '../../../apps/server/src/browser/index.ts';
import type { BrowserScreencastFrame, BrowserScreenshot } from '../../../apps/server/src/browser/types.ts';
import { startFixtureServer, type FixtureServer } from './fixture-server.ts';

interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: unknown;
}

const repositoryRoot = resolve(import.meta.dirname, '../../..');
const startedAt = new Date().toISOString();
const stamp = startedAt.replace(/[:.]/g, '-');
const outputDirectory = join(repositoryRoot, 'output', 'browser-desktop', stamp);
mkdirSync(outputDirectory, { recursive: true });

const checks: Check[] = [];
const screenshots: { name: string; path: string; sha256: string; bytes: number }[] = [];
let failed = false;

function check(name: string, ok: boolean, detail: unknown): boolean {
  checks.push({ name, ok, detail });
  if (!ok) failed = true;
  return ok;
}

function describe(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

function screenshotFile(shot: BrowserScreenshot & { sha256: string }, name: string): string {
  const path = join(outputDirectory, name);
  writeFileSync(path, shot.bytes);
  screenshots.push({ name, path, sha256: shot.sha256, bytes: shot.bytes.length });
  return path;
}

async function waitUntil(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(50);
  }
  throw new Error('Timed out waiting for ' + label + '.');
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

let controller: BrowserController | null = null;
let fixture: FixtureServer | null = null;
let profile = '';
let streamFrame: BrowserScreencastFrame | null = null;
let consoleSnapshot: readonly { type: string; text: string }[] = [];

try {
  fixture = await startFixtureServer();
  const driver = new PlaywrightDriver({ headless: process.env.HELMHARNESS_BROWSER_HEADED !== '1' });
  controller = new BrowserController({ driver, drainTimeoutMs: 3000 });
  await controller.launch();
  profile = controller.profileDirectory();

  check('fresh-profile-is-temporary', profile.startsWith(tmpdir()) && basename(profile).startsWith('helmharness-browser-'), profile);
  check('fresh-profile-directory-exists', existsSync(profile), profile);
  const initialCookies = await controller.cookies();
  check('fresh-profile-has-no-cookies', initialCookies.length === 0, initialCookies);
  const launchedState = controller.state();
  check('controller-launched-in-agent-mode', launchedState.launched && launchedState.control === 'agent', launchedState);

  await controller.navigate(fixture.origin + '/');
  const firstSnapshot = await controller.snapshot();
  check('fixture-loaded', firstSnapshot.title === 'HelmHarness Browser Fixture', firstSnapshot.title);
  check('fixture-body-visible', firstSnapshot.text.includes('Browser Fixture'), firstSnapshot.text.slice(0, 200));

  const fixtureCookies = await controller.cookies();
  check('fixture-cookie-visible', fixtureCookies.some(cookie => cookie.name === 'fixture_session'), fixtureCookies);
  check(
    'only-fixture-origin-cookies',
    fixtureCookies.every(cookie => cookie.domain === '127.0.0.1'),
    fixtureCookies.map(cookie => cookie.domain),
  );

  await controller.navigate(fixture.origin + '/scroll.html');
  const scrollPosition = await controller.scroll(0, 900);
  check('wheel-scroll-moves-page', scrollPosition.y >= 500, scrollPosition);
  const scrollShot = await controller.screenshot();
  screenshotFile(scrollShot, 'after-scroll.png');

  const historyBack = await controller.history('back');
  check('history-back-returns-to-main', historyBack !== null && historyBack.endsWith('/'), historyBack);
  const historyForward = await controller.history('forward');
  check('history-forward-returns-to-scroll', historyForward !== null && historyForward.includes('/scroll.html'), historyForward);
  const historyReload = await controller.history('reload');
  check('history-reload-keeps-page', historyReload !== null && historyReload.includes('/scroll.html'), historyReload);
  await controller.navigate(fixture.origin + '/');

  let preTakeoverCode = '';
  try {
    await controller.humanClick(4, 4);
  } catch (error) {
    preTakeoverCode = error instanceof BrowserControlError ? error.code : 'other';
  }
  check('human-input-requires-takeover', preTakeoverCode === 'agent-control', preTakeoverCode);

  await controller.startStreaming(frame => {
    if (streamFrame === null) streamFrame = frame;
  });
  await waitUntil(() => controller !== null && controller.streamStats().frames > 0, 5000, 'first screencast frame');
  const firstFrame = streamFrame as BrowserScreencastFrame | null;
  if (firstFrame !== null) {
    const framePath = join(outputDirectory, 'stream-first-frame.jpg');
    writeFileSync(framePath, firstFrame.bytes);
    screenshots.push({
      name: 'stream-first-frame.jpg', path: framePath,
      sha256: 'screencast', bytes: firstFrame.bytes.length,
    });
  }
  check('screencast-produces-frames', firstFrame !== null && firstFrame.bytes.length > 1000, firstFrame?.bytes.length ?? 0);

  const initialShot = await controller.screenshot();
  screenshotFile(initialShot, 'initial.png');
  check('screenshot-matches-viewport', initialShot.width === 1280 && initialShot.height === 800, {
    width: initialShot.width, height: initialShot.height,
  });

  await controller.click('#inc');
  const afterAgentClick = await controller.snapshot();
  check('agent-dom-click-updates-page', afterAgentClick.text.split('\n').includes('1'), afterAgentClick.text.slice(0, 300));
  const afterClickShot = await controller.screenshot();
  screenshotFile(afterClickShot, 'after-agent-click.png');
  check('screenshot-changes-with-dom', afterClickShot.sha256 !== initialShot.sha256, {
    before: initialShot.sha256.slice(0, 12), after: afterClickShot.sha256.slice(0, 12),
  });

  const framesBeforeHuman = controller.streamStats().frames;
  const incrementCenter = await controller.elementCenter('#inc');
  const takeover = await controller.takeover('experiment: human grabs the page');
  check('takeover-drains-in-flight', takeover.aborted === 0 && takeover.drained, takeover);
  check('takeover-switches-control', controller.control === 'human', controller.state());
  await controller.humanClick(incrementCenter.x, incrementCenter.y);
  const afterHumanClick = await controller.snapshot();
  check('human-input-bridge-clicks-same-page', afterHumanClick.text.split('\n').includes('2'), {
    center: incrementCenter, text: afterHumanClick.text.slice(0, 300),
  });

  const nameCenter = await controller.elementCenter('#name');
  const clickState = await controller.humanClick(nameCenter.x, nameCenter.y, { modifiers: ['Shift'] });
  check('human-click-with-modifiers-accepted', clickState.pageId !== null, clickState.pageId);
  const keyState = await controller.humanKey('ArrowLeft', ['Shift']);
  check('human-key-with-modifiers-accepted', keyState.revision > clickState.revision, keyState.revision);
  await controller.humanType('Alice');
  const afterTyping = await controller.snapshot();
  check('human-input-bridge-types-into-same-page', afterTyping.text.includes('name=Alice'), afterTyping.text.slice(0, 300));
  const humanShot = await controller.screenshot();
  screenshotFile(humanShot, 'during-human-control.png');
  check('screenshot-works-while-human-controls', humanShot.bytes.length > 1000, humanShot.bytes.length);

  const humanScrollNav = await controller.humanNavigate(fixture.origin + '/scroll.html');
  check(
    'human-navigate-updates-page-metadata',
    humanScrollNav.url.includes('/scroll.html') && humanScrollNav.pageId !== null && humanScrollNav.revision > 0,
    humanScrollNav,
  );
  const humanScrollState = await controller.humanScroll(640, 400, 0, 700);
  check(
    'human-scroll-accepted-and-bumps-revision',
    humanScrollState.revision > humanScrollNav.revision && humanScrollState.pageId === humanScrollNav.pageId,
    humanScrollState,
  );
  const humanBackState = await controller.humanHistory('back');
  check('human-history-back-returns-to-main', humanBackState.url.endsWith('/'), humanBackState);
  const mainPageId = humanBackState.pageId;
  const humanTabState = await controller.humanNewTab(fixture.origin + '/popup.html');
  const humanPopup = humanTabState.tabs.find(tab => tab.active && tab.url.includes('/popup.html'));
  check('human-new-tab-active', humanPopup !== undefined, humanTabState.tabs);
  if (mainPageId !== null) {
    const selectedState = await controller.humanSelectTab(mainPageId);
    check('human-select-tab-returns-to-main', selectedState.url.endsWith('/'), selectedState);
    if (humanPopup !== undefined) {
      const closedState = await controller.humanCloseTab(humanPopup.pageId);
      check('human-close-tab-removes-tab', !closedState.tabs.some(tab => tab.pageId === humanPopup.pageId), closedState.tabs);
    }
  }


  let agentBlockedCode = '';
  try {
    await controller.click('#inc');
  } catch (error) {
    agentBlockedCode = error instanceof BrowserControlError ? error.code : 'other';
  }
  check('agent-actions-blocked-during-takeover', agentBlockedCode === 'human-control', agentBlockedCode);

  const released = await controller.release();
  check(
    'release-reobserves-page',
    released.control === 'agent' && released.text.includes('Browser Fixture') && released.url.endsWith('/'),
    { control: released.control, revision: released.revision, url: released.url },
  );
  check('release-increments-revision', released.revision > 1, released.revision);
  await controller.fill('#name', 'Agent');
  const afterAgentFill = await controller.snapshot();
  check('agent-fill-works-after-release', afterAgentFill.text.includes('name=Agent'), afterAgentFill.text.slice(0, 300));
  check(
    'screencast-frames-advanced',
    controller.streamStats().frames > framesBeforeHuman,
    { before: framesBeforeHuman, after: controller.streamStats().frames },
  );

  const located = await controller.locate('#inc', 5);
  check(
    'locate-returns-element-details',
    located.length === 1 && located[0]?.tag === 'button' && located[0]?.text.includes('Increment') && located[0]?.visible === true,
    located,
  );

  await controller.click('#download');
  await waitUntil(() => controller !== null && controller.downloads().length > 0, 5000, 'download');
  const downloads = controller.downloads();
  const firstDownload = downloads[0];
  const downloadedBody = firstDownload === undefined ? '' : readFileSync(firstDownload.path, 'utf8');
  check(
    'download-captured-to-controlled-directory',
    firstDownload !== undefined && firstDownload.failure === null && downloadedBody.includes('download fixture body'),
    firstDownload ?? null,
  );

  const tabsBefore = controller.tabs();
  check('single-tab-before-popup', tabsBefore.length === 1, tabsBefore);
  await controller.click('#popup');
  await waitUntil(() => controller !== null && controller.tabs().some(tab => tab.url.includes('/popup.html')), 5000, 'popup tab');
  const popupTabs = controller.tabs();
  check('popup-opens-in-same-context', popupTabs.length === 2, popupTabs);
  const popupSnapshot = await controller.snapshot();
  check('popup-tab-is-active', popupSnapshot.url.includes('/popup.html') && popupSnapshot.title === 'Fixture Popup', popupSnapshot.title);
  await delay(200);
  const sharedCookies = await controller.cookies();
  check(
    'cookies-shared-across-tabs',
    sharedCookies.some(cookie => cookie.name === 'fixture_session') && sharedCookies.some(cookie => cookie.name === 'popup_seen'),
    sharedCookies.map(cookie => cookie.name),
  );
  const popupShot = await controller.screenshot();
  screenshotFile(popupShot, 'popup-tab.png');

  const mainTab = popupTabs.find(tab => tab.url.endsWith('/'));
  if (mainTab !== undefined) {
    await controller.selectTab(mainTab.pageId);
    const backOnMain = await controller.snapshot();
    check('tab-selection-returns-to-main', backOnMain.url.endsWith('/') && backOnMain.title === 'HelmHarness Browser Fixture', backOnMain.url);
  } else {
    check('tab-selection-returns-to-main', false, 'main tab not found');
  }

  await controller.navigate(fixture.origin + '/frame-embed.html');
  await delay(500);
  const cooperativeFrames = await controller.frames();
  const cooperative = cooperativeFrames.find(frame => !frame.main && frame.url.endsWith('/'));
  check(
    'cooperative-same-origin-iframe-readable',
    cooperative !== undefined && cooperative.bodyText !== null && cooperative.bodyText.includes('Browser Fixture'),
    cooperative ?? cooperativeFrames,
  );

  const extraTab = await controller.newTab(fixture.origin + '/popup.html');
  await waitUntil(() => controller !== null && controller.tabs().length === 3, 5000, 'third tab');
  check('tab-open-creates-same-context-tab', controller.tabs().some(tab => tab.pageId === extraTab), controller.tabs());
  await controller.closeTab(extraTab);
  await waitUntil(() => controller !== null && controller.tabs().length === 2, 5000, 'tab close');
  check('tab-close-removes-tab', controller.tabs().length === 2, controller.tabs());

  await controller.navigate(fixture.origin + '/iframe-host.html');
  await delay(800);
  const frames = await controller.frames();
  const consoleTail = controller.consoleTail();
  const refusal = consoleTail.find(entry => entry.text.includes('X-Frame-Options'));
  const framed = frames.find(frame => frame.url.includes('/framed.html'));
  check('x-frame-options-blocked-in-iframe', refusal !== undefined, {
    console: consoleTail.slice(-5),
    framedFrame: framed ?? null,
    frames,
  });
  check(
    'blocked-frame-not-readable',
    framed === undefined || framed.bodyText === null || !framed.bodyText.includes('refuses framing'),
    framed ?? null,
  );
  const iframeShot = await controller.screenshot();
  screenshotFile(iframeShot, 'iframe-denied.png');

  await controller.navigate(fixture.origin + '/slow.html');
  const pending = controller.waitFor('#delayed', 5000);
  await delay(150);
  const inflightTakeover = await controller.takeover('experiment: human interrupts a waiting agent');
  check('in-flight-wait-aborted', inflightTakeover.aborted >= 1 && inflightTakeover.drained, inflightTakeover);
  check('in-flight-takeover-is-fast', inflightTakeover.tookMs < 3000, inflightTakeover.tookMs);
  let pendingCode = '';
  try {
    await pending;
  } catch (error) {
    pendingCode = error instanceof BrowserControlError ? error.code : 'other';
  }
  check('in-flight-action-reports-interruption', pendingCode === 'human-control', pendingCode);
  await assertRejectsHuman(controller, 'navigate');
  const slowRelease = await controller.release();
  check('release-after-abort-returns-agent', slowRelease.control === 'agent', slowRelease.control);
  await controller.waitFor('#delayed', 4000);
  const slowSnapshot = await controller.snapshot();
  check('delayed-node-appears-after-release', slowSnapshot.text.includes('delayed node arrived'), slowSnapshot.text.slice(0, 300));
  const slowShot = await controller.screenshot();
  screenshotFile(slowShot, 'after-interrupt.png');

  consoleSnapshot = controller.consoleTail();
  const profileForCleanup = profile;
  await controller.close();
  check('close-removes-profile-directory', !existsSync(profileForCleanup), profileForCleanup);
  check('close-removes-downloaded-files', firstDownload !== undefined && !existsSync(firstDownload.path), firstDownload?.path ?? null);
  check('close-marks-driver-closed', driver.closed(), driver.closed());
  await controller.close();
  let remainingProcesses = processesUsingProfile(profileForCleanup);
  for (let attempt = 0; attempt < 10 && remainingProcesses.length > 0; attempt += 1) {
    await delay(200);
    remainingProcesses = processesUsingProfile(profileForCleanup);
  }
  check('close-leaves-no-chrome-process', remainingProcesses.length === 0, remainingProcesses.slice(0, 3));
  await assertClosed(controller);

  console.log(JSON.stringify({
    ok: !failed,
    outputDirectory,
    checks: checks.length,
    failed: checks.filter(item => !item.ok).map(item => item.name),
    screenshots: screenshots.map(item => relative(repositoryRoot, item.path)),
  }, null, 2));
} catch (error) {
  check('experiment-completed', false, describe(error));
  console.error(describe(error));
} finally {
  if (controller !== null) {
    try {
      await controller.close();
    } catch (error) {
      check('close-after-failure', false, describe(error));
    }
  }
  if (fixture !== null) await fixture.close();
  const evidence = {
    startedAt,
    finishedAt: new Date().toISOString(),
    chromeVersion: chromeVersion(),
    profile,
    fixtureOrigin: fixture?.origin ?? null,
    outputDirectory,
    checks,
    screenshots,
    consoleTail: consoleSnapshot.slice(-20),
    stream: controller?.streamStats() ?? null,
    failed,
  };
  writeFileSync(join(outputDirectory, 'evidence.json'), JSON.stringify(evidence, null, 2));
  if (failed) process.exitCode = 1;
}

async function assertRejectsHuman(instance: BrowserController, action: 'navigate'): Promise<void> {
  let code = '';
  try {
    await instance.navigate('http://127.0.0.1:1/never');
  } catch (error) {
    code = error instanceof BrowserControlError ? error.code : 'other';
  }
  check('agent-' + action + '-blocked-during-inflight-takeover', code === 'human-control', code);
}

async function assertClosed(instance: BrowserController): Promise<void> {
  let code = '';
  try {
    await instance.observe();
  } catch (error) {
    code = error instanceof BrowserControlError ? error.code : 'other';
  }
  check('closed-controller-rejects-observe', code === 'closed', code);
}
