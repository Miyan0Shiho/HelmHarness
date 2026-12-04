#!/usr/bin/env node
/**
 * Read-only smoke probe for the HelmHarness desktop helper.
 *
 * It starts the helper's stdio proxy, asks for capabilities, permission
 * observation and the running application list, then disconnects. It never
 * requests a permission and never targets an application.
 *
 * Usage: node scripts/desktop/smoke.mjs [--executable <path>]
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const arch = process.arch === 'x64' ? 'x64' : 'arm64';
const index = process.argv.indexOf('--executable');
const executable = index === -1
  ? join(repoRoot, 'vendor', 'macos-desktop', 'bin', 'darwin-' + arch,
      'HelmHarness Desktop Helper.app', 'Contents', 'MacOS', 'helmharness-desktop-native')
  : process.argv[index + 1];
if (!existsSync(executable)) {
  console.error('smoke: helper executable missing: ' + executable);
  console.error('smoke: build it with node scripts/desktop/build-helper.mjs');
  process.exit(1);
}
console.log('smoke: helper ' + executable);
console.log('smoke: home ' + homedir());
const child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'pipe'] });
let buffer = '';
const replies = new Map();
let nextId = 0;
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim() === '') continue;
    let value;
    try { value = JSON.parse(line); } catch { console.log('smoke: non-JSON stdout: ' + line); continue; }
    if (value.type === 'diagnostic') { console.log('smoke: diagnostic ' + JSON.stringify(value)); continue; }
    replies.set(value.id, value);
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', chunk => process.stderr.write('[helper] ' + chunk));

function request(method, params) {
  const id = 'smoke-' + String(++nextId);
  child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const reply = replies.get(id);
      if (reply !== undefined) {
        clearInterval(timer);
        resolve(reply);
      } else if (Date.now() - started > 30000) {
        clearInterval(timer);
        reject(new Error(method + ' timed out'));
      }
    }, 25);
  });
}

try {
  const capabilities = await request('getCapabilities', {});
  const status = await request('permissionStatus', {});
  const apps = await request('listApps', {});
  console.log('smoke: getCapabilities ' + JSON.stringify(capabilities));
  console.log('smoke: permissionStatus ' + JSON.stringify(status));
  console.log('smoke: listApps count ' + (Array.isArray(apps.result) ? apps.result.length : 'error'));
  if (apps.error) console.log('smoke: listApps error ' + JSON.stringify(apps.error));
} catch (error) {
  console.error('smoke: ' + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
} finally {
  child.stdin.end();
  const exited = new Promise(resolve => child.once('exit', resolve));
  const timer = setTimeout(() => child.kill('SIGTERM'), 5000);
  await exited;
  clearTimeout(timer);
}
