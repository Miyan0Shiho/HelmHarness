#!/usr/bin/env node
/**
 * Real local verification entry for the desktop helper.
 *
 * Launches only the HelmHarness fixture application (never a user application),
 * then uses the real helper to observe its window and, when permissions allow,
 * screenshot it and optionally invoke its button. Permission preflight is
 * read-only: this script never opens a permission prompt or System Settings.
 *
 * Exit codes: 0 = verified, 2 = permission required (read-only path verified),
 * 1 = failure.
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const act = process.argv.includes('--act');
const fixtureBundle = join(here, '.fixture', 'HelmHarness Desktop Fixture.app');
const fixtureExecutable = join(fixtureBundle, 'Contents', 'MacOS', 'helmharness-desktop-fixture');
const artifacts = join(repoRoot, 'output', 'desktop-native');
mkdirSync(artifacts, { recursive: true });

if (!existsSync(fixtureExecutable)) {
  execFileSync(process.execPath, [join(here, 'build-fixture.mjs')], { stdio: 'inherit' });
}

const { DesktopHelperConnection, defaultDesktopHelperPath } = await import(
  new URL('../../apps/server/src/desktop/helper-client.ts', import.meta.url).href
);
if (!existsSync(defaultDesktopHelperPath())) {
  console.error('verify-native: helper is not built; run node scripts/desktop/build-helper.mjs');
  process.exit(1);
}

const fixture = spawn(fixtureExecutable, [], { stdio: 'ignore', detached: false });
const cleanup = () => { try { fixture.kill('SIGTERM'); } catch {} };
process.on('exit', cleanup);

let connection = null;
try {
  await new Promise(resolve => setTimeout(resolve, 2000));
  connection = await DesktopHelperConnection.connect();
  console.log('verify-native: helper pid ' + String(connection.info.serverPid));

  const permissions = await connection.request('getCapabilities', {});
  console.log('verify-native: permissions ' + JSON.stringify(permissions));
  const accessibility = permissions?.permissions?.accessibility === true;
  const screenRecording = permissions?.permissions?.screenRecording === true;

  const apps = await connection.request('listApps', {});
  console.log('verify-native: running apps ' + String(Array.isArray(apps) ? apps.length : 'error'));

  let app;
  let lastError = null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      app = await connection.request('getApp', { selector: String(fixture.pid) });
      break;
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }
  if (app === undefined) {
    console.log('verify-native: getApp by pid failed: ' + (lastError instanceof Error ? lastError.message : String(lastError)));
    process.exitCode = accessibility ? 1 : 2;
    throw lastError;
  }
  console.log('verify-native: app ' + JSON.stringify({ appHandle: app.appHandle, name: app.name, pid: app.pid }));

  const windows = await connection.request('listWindows', { appHandle: app.appHandle });
  console.log('verify-native: windows ' + JSON.stringify(windows.map(window => ({
    windowId: window.windowId, title: window.title, bounds: window.bounds, isOnScreen: window.isOnScreen,
  }))));
  if (!Array.isArray(windows) || windows.length === 0) {
    throw new Error('fixture window was not discovered');
  }
  const windowId = windows[0].windowId;

  if (!accessibility) {
    console.log('verify-native: BLOCKED accessibility permission.');
    console.log('verify-native: System Settings > Privacy & Security > Accessibility: enable "HelmHarness Desktop Helper".');
    process.exitCode = 2;
  } else {
    const observed = await connection.request('getState', { appHandle: app.appHandle, windowId, maxElements: 200, maxDepth: 20 });
    console.log('verify-native: tree head:\n' + String(observed.tree).split('\n').slice(0, 8).join('\n'));
    console.log('verify-native: elements ' + String(observed.elements.length));
    if (act) {
      const button = observed.elements.find(element =>
        element.role === 'AXButton' && (element.title === 'Fixture Button' || element.description === 'Fixture Button'));
      if (button === undefined) throw new Error('fixture button element was not discovered');
      const action = await connection.request('invoke', {
        appHandle: app.appHandle, snapshotId: observed.snapshotId, elementId: button.elementId,
      });
      console.log('verify-native: invoke ' + JSON.stringify(action));
    }
  }

  if (!screenRecording) {
    console.log('verify-native: BLOCKED screen recording permission.');
    console.log('verify-native: System Settings > Privacy & Security > Screen Recording: enable "HelmHarness Desktop Helper".');
    if (process.exitCode === undefined) process.exitCode = 2;
  } else {
    const shot = await connection.request('screenshot', { appHandle: app.appHandle, windowId });
    const file = join(artifacts, 'fixture-' + String(Date.now()) + '.png');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, Buffer.from(shot.data, 'base64'), { mode: 0o600 });
    console.log('verify-native: screenshot ' + file + ' ' + String(shot.pixelWidth) + 'x' + String(shot.pixelHeight));
  }
} catch (error) {
  console.error('verify-native: ' + (error instanceof Error ? error.message : String(error)));
  if (process.exitCode === undefined) process.exitCode = 1;
} finally {
  if (connection !== null) await connection.close();
  cleanup();
}
