#!/usr/bin/env node
/**
 * Repeatable real-local verification entry for the desktop helper.
 *
 * This script launches only its own HelmHarness fixture application and uses
 * the already-built helper (--helper may override the main checkout path). It never builds or
 * re-signs the helper (that could change TCC identity), never opens permission
 * prompts or System Settings, and never discovers or targets another app.
 *
 * Run:
 *   node scripts/desktop/verify-native.mjs            # AX + fixture screenshot
 *   node scripts/desktop/verify-native.mjs --act      # additionally exercise input
 *
 * Exit codes: 0 = every available check proved, 2 = permission blocked
 * (read-only or partial path proved), 1 = a check failed or was not proved.
 */
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { isPngSignature, selectOwnVisibleWindow } from './native-verify-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

function option(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function fail(message) {
  console.error('verify-native: ' + message);
  process.exit(1);
}

const act = process.argv.includes('--act');
const { DesktopHelperConnection, defaultDesktopHelperPath } = await import(
  new URL('../../apps/server/src/desktop/helper-client.ts', import.meta.url).href
);
const helperPath = resolve(option('--helper') ?? defaultDesktopHelperPath());
if (helperPath.includes('/.worktrees/')) {
  fail('refusing a helper inside a worktree; use the main repository helper path explicitly.');
}
if (!existsSync(helperPath) || !statSync(helperPath).isFile()) {
  fail('helper is not a regular file at ' + helperPath);
}

const fixtureArg = option('--fixture');
const fixtureExecutable = fixtureArg === undefined
  ? join(here, '.fixture', 'HelmHarness Desktop Fixture.app', 'Contents', 'MacOS', 'helmharness-desktop-fixture')
  : resolve(fixtureArg);
if (!existsSync(fixtureExecutable)) {
  if (fixtureArg !== undefined) fail('fixture executable is missing at ' + fixtureExecutable);
  console.log('verify-native: fixture is not built; building it (never the helper).');
  execFileSync(process.execPath, [join(here, 'build-fixture.mjs')], { stdio: 'inherit' });
}
if (!existsSync(fixtureExecutable)) fail('fixture build did not produce ' + fixtureExecutable);

const artifacts = resolve(option('--artifacts') ?? join(repoRoot, 'output', 'desktop-native'));
mkdirSync(artifacts, { recursive: true, mode: 0o700 });
const stateRoot = mkdtempSync(join(tmpdir(), 'helmharness-desktop-verify-'));
const statePath = join(stateRoot, 'state.json');
const workspace = join(stateRoot, 'workspace');
mkdirSync(workspace, { recursive: true, mode: 0o700 });
const controllerArtifacts = join(stateRoot, 'controller-artifacts');
mkdirSync(controllerArtifacts, { recursive: true, mode: 0o700 });

const { DesktopController } = await import(
  new URL('../../apps/server/src/desktop/controller.ts', import.meta.url).href
);

const results = {
  accessibility: false,
  screenRecording: false,
  ax: false,
  screenshot: false,
  button: false,
  text: false,
  key: false,
  cancellation: false,
};
let fixture = null;
let connection = null;
let controller = null;
let fixtureStderr = '';

function log(...parts) {
  console.log('verify-native:', ...parts);
}

function readState() {
  try { return JSON.parse(readFileSync(statePath, 'utf8')); } catch { return null; }
}

async function waitForState(predicate, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (fixture !== null && fixture.exitCode !== null) {
      throw new Error('fixture exited before ' + description + ' (exit ' + String(fixture.exitCode) + ')' +
        (fixtureStderr === '' ? '' : ': ' + fixtureStderr));
    }
    const state = readState();
    if (state !== null) {
      last = state;
      if (predicate(state)) return state;
    }
    await delay(40);
  }
  throw new Error(description + ' timed out; last fixture state ' + JSON.stringify(last));
}

async function getAppByPid(pid) {
  let lastError = null;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try { return await connection.request('getApp', { selector: String(pid) }); }
    catch (error) { lastError = error; await delay(200); }
  }
  throw lastError ?? new Error('getApp by fixture pid failed');
}

function findElement(elements, identifier, label) {
  return elements.find(element => element && element.identifier === identifier)
    ?? elements.find(element => element && (element.title === label || element.description === label));
}

function elementText(element) {
  if (element === undefined || element === null) return '';
  for (const value of [element.value, element.title, element.description]) {
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

async function observe(appHandle, windowId) {
  return await connection.request('getState', {
    appHandle, windowId, maxElements: 400, maxDepth: 30,
  });
}

async function stopFixture() {
  if (fixture === null || fixture.exitCode !== null) return;
  const exited = new Promise(resolve => fixture.once('exit', resolve));
  try { fixture.kill('SIGTERM'); } catch { /* already gone */ }
  const timer = setTimeout(() => { try { fixture.kill('SIGKILL'); } catch { /* already gone */ } }, 2000);
  try { await Promise.race([exited, delay(2500)]); }
  finally { clearTimeout(timer); }
}

// Last-resort cleanup if the process is interrupted between try/finally steps.
process.on('exit', () => {
  try { fixture?.kill('SIGKILL'); } catch { /* already gone */ }
  try { rmSync(stateRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

let exitCode = 0;
try {
  fixture = spawn(fixtureExecutable, ['--state', statePath], { stdio: ['ignore', 'ignore', 'pipe'] });
  fixture.stderr?.setEncoding('utf8');
  fixture.stderr?.on('data', chunk => { fixtureStderr = (fixtureStderr + chunk).slice(-8000); });
  const initial = await waitForState(state => Number.isInteger(state.windowNumber) && state.windowNumber > 0,
    10000, 'fixture initial state');
  log('fixture pid ' + String(fixture.pid) + ' windowNumber ' + String(initial.windowNumber));
  log('helper ' + helperPath);

  connection = await DesktopHelperConnection.connect({ executablePath: helperPath });
  log('helper pid ' + String(connection.info.serverPid));

  const capabilities = await connection.request('getCapabilities', {});
  results.accessibility = capabilities?.permissions?.accessibility === true;
  results.screenRecording = capabilities?.permissions?.screenRecording === true;
  log('permissions ' + JSON.stringify({
    accessibility: results.accessibility,
    screenRecording: results.screenRecording,
    sessionLocked: capabilities?.sessionLocked ?? null,
  }));

  const app = await getAppByPid(fixture.pid);
  if (app.pid !== fixture.pid) throw new Error('helper resolved a different process than the owned fixture');
  log('fixture app ' + JSON.stringify({ appHandle: app.appHandle, name: app.name, pid: app.pid }));

  let windows = await connection.request('listWindows', { appHandle: app.appHandle });
  let selected = selectOwnVisibleWindow(windows, readState() ?? initial);
  if (selected === null) {
    await delay(300);
    windows = await connection.request('listWindows', { appHandle: app.appHandle });
    selected = selectOwnVisibleWindow(windows, readState() ?? initial);
  }
  log('fixture windows ' + JSON.stringify(Array.isArray(windows) ? windows.map(window => ({
    windowId: window.windowId,
    title: window.title,
    isOnScreen: window.isOnScreen,
    bounds: window.bounds,
    onCurrentSpace: window.onCurrentSpace,
  })) : windows));
  if (selected === null) {
    throw new Error('no visible fixture window was selected; hidden windows are never used');
  }
  const windowId = selected.windowId;
  log('selected fixture window ' + JSON.stringify({
    windowId, title: selected.title, isOnScreen: selected.isOnScreen, bounds: selected.bounds,
  }));

  if (!results.accessibility) {
    console.log('verify-native: BLOCKED Accessibility permission.');
    console.log('verify-native: System Settings > Privacy & Security > Accessibility: enable "HelmHarness Desktop Helper".');
    exitCode = 2;
  } else {
    const observed = await observe(app.appHandle, windowId);
    const elements = Array.isArray(observed.elements) ? observed.elements : [];
    const buttonElement = findElement(elements, 'fixture-button', 'Fixture Button');
    const inputElement = findElement(elements, 'fixture-input', 'Fixture Input');
    if (buttonElement === undefined || inputElement === undefined) {
      throw new Error('fixture AX elements are incomplete: ' + JSON.stringify(elements.map(element => ({
        identifier: element.identifier, role: element.role, title: element.title,
      }))));
    }
    if (typeof observed.tree !== 'string' || observed.tree === '') {
      throw new Error('fixture AX tree is empty');
    }
    log('AX tree head:\n' + observed.tree.split('\n').slice(0, 8).join('\n'));
    log('AX elements ' + String(elements.length));
    results.ax = true;

    if (act) {
    const beforeButton = readState() ?? initial;
    const buttonBefore = Number(beforeButton.buttonCount) || 0;
    const dispatched = await connection.request('invoke', {
      appHandle: app.appHandle, snapshotId: observed.snapshotId, elementId: buttonElement.elementId,
    });
    if (dispatched?.dispatched === false) throw new Error('fixture button did not advertise a default action');
    const afterButton = await waitForState(state => Number(state.buttonCount) === buttonBefore + 1,
      5000, 'fixture button count increment');
    const observedAfterButton = await observe(app.appHandle, windowId);
    // Static labels are present in the tree, but have no action element id.
    const countText = observedAfterButton.tree.split('\n').find(line => line.includes('Button count:')) ?? '';
    if (!countText.includes('Button count: ' + String(afterButton.buttonCount))) {
      throw new Error('button count changed but AX readback is stale: ' + countText);
    }
    results.button = {
      before: buttonBefore, after: afterButton.buttonCount, axValue: countText,
      dispatch: dispatched,
    };
    log('button count ' + String(buttonBefore) + ' -> ' + String(afterButton.buttonCount));

    }

    if (results.screenRecording) {
      const shot = await connection.request('screenshot', { appHandle: app.appHandle, windowId });
      const data = typeof shot.data === 'string' ? shot.data : '';
      const bytes = Buffer.from(data, 'base64');
      if (!isPngSignature(bytes)) throw new Error('screenshot is not a decoded PNG');
      const width = Number(shot.pixelWidth);
      const height = Number(shot.pixelHeight);
      if (!(width > 0 && height > 0)) throw new Error('screenshot has no positive pixel size');
      const file = join(artifacts, 'fixture-' + String(Date.now()) + '.png');
      writeFileSync(file, bytes, { mode: 0o600 });
      const saved = statSync(file);
      if (saved.size !== bytes.length) throw new Error('saved screenshot size differs from decoded bytes');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      results.screenshot = { file, bytes: bytes.length, width, height, sha256 };
      log('screenshot ' + file + ' ' + String(width) + 'x' + String(height) +
        ' ' + String(bytes.length) + ' bytes');
      log('screenshot is saved for a human to inspect; this script does not claim the model saw it.');
    } else {
      console.log('verify-native: BLOCKED Screen Recording permission; no screenshot is claimed.');
      console.log('verify-native: System Settings > Privacy & Security > Screen Recording: enable "HelmHarness Desktop Helper".');
      exitCode = 2;
    }

    if (act) {
    // Only the fixture's own app is activated; no other application is targeted.
    const foreground = await connection.request('activate', { appHandle: app.appHandle });
    log('fixture activation ' + JSON.stringify(foreground));

    let observedInput = await observe(app.appHandle, windowId);
    let inputNow = findElement(Array.isArray(observedInput.elements) ? observedInput.elements : [],
      'fixture-input', 'Fixture Input');
    if (inputNow === undefined) throw new Error('fixture input element disappeared before keyboard input');
    await connection.request('click', {
      appHandle: app.appHandle, windowId, snapshotId: observedInput.snapshotId, elementId: inputNow.elementId,
    });
    await delay(150);
    await connection.request('pressKey', { appHandle: app.appHandle, key: 'a', modifiers: ['command'] });
    const typed = 'verify-' + String(Date.now());
    await connection.request('typeText', { appHandle: app.appHandle, text: typed });
    const afterText = await waitForState(state => typeof state.inputText === 'string' && state.inputText.includes(typed),
      5000, 'fixture keyboard text');
    observedInput = await observe(app.appHandle, windowId);
    inputNow = findElement(Array.isArray(observedInput.elements) ? observedInput.elements : [],
      'fixture-input', 'Fixture Input');
    const inputValue = elementText(inputNow);
    if (!inputValue.includes(typed)) {
      throw new Error('typed text reached the state file but not the AX input value: ' + inputValue);
    }
    results.text = { typed, stateText: afterText.inputText, axValue: inputValue };
    log('keyboard text proved in state and AX: ' + typed);

    const beforeReturn = Number(afterText.returnCount) || 0;
    await connection.request('pressKey', { appHandle: app.appHandle, key: 'Return' });
    const afterReturn = await waitForState(state => Number(state.returnCount) === beforeReturn + 1,
      5000, 'fixture Return-key action');
    if (afterReturn.lastKey !== 'Return') throw new Error('Return action did not record lastKey=Return');
    results.key = { before: beforeReturn, after: afterReturn.returnCount, lastKey: afterReturn.lastKey };
    log('short key Return proved by fixture action count ' + String(beforeReturn) + ' -> ' + String(afterReturn.returnCount));

    // Cancellation must release a held key through the same controller path the
    // Agent uses. The error details are the proof; no state is fabricated.
    controller = new DesktopController({
      sessionId: 'verify-native', workspace, artifactsDir: controllerArtifacts,
      helper: { executablePath: helperPath },
    });
    const controllerApp = await controller.getApp(String(fixture.pid));
    if (controllerApp.pid !== fixture.pid) throw new Error('controller resolved a different process than the owned fixture');
    if (controllerApp.appHandle === undefined) throw new Error('controller has no fixture handle');
    const beforeCancel = readState();
    await controller.observe({ appHandle: controllerApp.appHandle, windowId, maxElements: 200, maxDepth: 20 });
    const never = new AbortController();
    await controller.keyEvent(controllerApp.appHandle, 'a', 'down', { signal: never.signal });
    await waitForState(state => state.aKeyDowns > beforeCancel.aKeyDowns, 3000, 'held key down');
    const controllerObserved = await controller.observe({ appHandle: controllerApp.appHandle, windowId, maxElements: 200, maxDepth: 20 });
    const cancelTarget = findElement(controllerObserved.elements, 'fixture-input', 'Fixture Input');
    if (cancelTarget === undefined) throw new Error('cancel target is absent');
    const aborter = new AbortController();
    const clickOutcome = controller.click({
      appHandle: controllerApp.appHandle, windowId, elementId: cancelTarget.elementId, snapshotId: controllerObserved.snapshotId,
      revision: controllerObserved.revision, holdMs: 5000,
    }, { signal: aborter.signal }).then(() => null, error => error);
    await waitForState(state => state.mouseDowns > beforeCancel.mouseDowns, 3000, 'slow pointer down dispatched');
    aborter.abort(new Error('verify-native cancellation'));
    const cancellationError = await clickOutcome;
    const released = cancellationError && cancellationError.details
      && Array.isArray(cancellationError.details.releasedInputs)
      ? cancellationError.details.releasedInputs : [];
    if (cancellationError === null || !released.includes('key:a')) {
      throw new Error('cancellation did not prove held-input release: ' + JSON.stringify({
        code: cancellationError?.code ?? null,
        releasedInputs: released,
      }));
    }
    if (cancellationError.code !== 'DESKTOP_CANCELLED' && cancellationError.code !== 'DESKTOP_OUTCOME_UNKNOWN') {
      throw new Error('unexpected cancellation error code: ' + String(cancellationError.code));
    }
    const afterCancel = await waitForState(state => state.aKeyUps > beforeCancel.aKeyUps && state.mouseUps > beforeCancel.mouseUps,
      3000, 'cancelled key and pointer up events');
    results.cancellation = { code: cancellationError.code, releasedInputs: released,
      keyUps: afterCancel.aKeyUps - beforeCancel.aKeyUps, mouseUps: afterCancel.mouseUps - beforeCancel.mouseUps };
    log('cancellation released held inputs: ' + JSON.stringify(released));

    }

    const proved = results.ax && results.screenshot !== false
      && (!act || (results.button !== false && results.text !== false
        && results.key !== false && results.cancellation !== false));
    if (exitCode !== 2 && !proved) exitCode = 1;
  }
} catch (error) {
  console.error('verify-native: ' + (error instanceof Error ? error.stack ?? error.message : String(error)));
  if (fixtureStderr !== '') console.error('verify-native: fixture stderr: ' + fixtureStderr);
  exitCode = 1;
} finally {
  try { if (controller !== null) await controller.close(); } catch { /* best effort */ }
  try { if (connection !== null) await connection.close(); } catch { /* best effort */ }
  await stopFixture();
  rmSync(stateRoot, { recursive: true, force: true });
  const report = {
    helperPath, act,
    sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(),
    scriptSha256: createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex'),
    helperSha256: createHash('sha256').update(readFileSync(helperPath)).digest('hex'),
    fixtureSha256: createHash('sha256').update(readFileSync(fixtureExecutable)).digest('hex'),
    fixturePid: fixture === null ? null : fixture.pid,
    permissions: { accessibility: results.accessibility, screenRecording: results.screenRecording },
    checks: {
      ax: results.ax,
      screenshot: results.screenshot === false ? false : results.screenshot,
      button: results.button === false ? false : results.button,
      text: results.text === false ? false : results.text,
      key: results.key === false ? false : results.key,
      cancellation: results.cancellation === false ? false : results.cancellation,
    },
    exitCode,
  };
  const reportPath = join(artifacts, 'evidence-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  log('RESULT ' + JSON.stringify(report));
  log('evidence ' + reportPath);
  process.exitCode = exitCode;
}
