import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { parseUpgradeArgs, upgradeEnvironment, verifyCompiledPackage } from './upgrade.mjs';

test('upgrade requires a local worktree and pins the legacy revision by default', () => {
  const sha = 'a'.repeat(40);
  assert.equal(parseUpgradeArgs(['--from', 'old tree']).sha, 'e29cf952fc6ff22c81422d268e31535bc9adafc8');
  assert.deepEqual(parseUpgradeArgs(['--from-sha', sha, '--from', 'old tree']), { from: 'old tree', sha });
  for (const args of [[], ['--from'], ['--from', ''], ['--from', '--bad'], ['--from', 'https://fixture.invalid'],
    ['--from', '\\\\remote\\tree'], ['--from', 'old', '--from', 'again'], ['--from', 'old', '--from-sha', 'main'],
    ['--from', 'old', '--from-sha', 'fa01abc'], ['--from', 'old', '--output', 'elsewhere']]) {
    assert.throws(() => parseUpgradeArgs(args));
  }
});

test('failed upgrade preflight does not echo the supplied local path or environment', () => {
  const file = fileURLToPath(new URL('./upgrade.mjs', import.meta.url));
  const path = join(tmpdir(), 'private-fixture-' + process.pid, 'missing');
  const child = spawnSync(process.execPath, [file, '--from', path], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, HELMHARNESS_DATA_DIR: path },
  });
  assert.equal(child.status, 1);
  assert.ok(!child.stdout && /^Cannot verify both local worktrees\.[A-Za-z, .]+\r?\n$/.test(child.stderr));
});

test('upgrade checks the compiled bytes, not only file names or modification times', t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'upgrade-package-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src'));
  const out = join(dir, 'dist');
  mkdirSync(out);
  const config = { compilerOptions: { verbatimModuleSyntax: true, target: 'ES2023' }, include: ['src/*.ts'] };
  writeFileSync(join(dir, 'tsconfig.build.json'), JSON.stringify(config));
  writeFileSync(join(dir, 'src', 'index.ts'), 'export const value: number = 1;');
  const output = join(out, 'index.js');
  writeFileSync(output, 'export const value = 1;\n');
  const result = verifyCompiledPackage(ts, dir);
  assert.equal(result.files, 1);
  assert.match(result.sha256, /^[0-9a-f]{64}$/);
  writeFileSync(output, 'export const value = 2;\n');
  assert.throws(() => verifyCompiledPackage(ts, dir), /Stale/);
  writeFileSync(join(out, 'old.js'), '');
  assert.throws(() => verifyCompiledPackage(ts, dir), /file count/);
});

test('upgrade worker isolates homes, inherited credentials, proxies, model settings and loader options', () => {
  const env = upgradeEnvironment('scratch', { Path: 'trusted', SystemRoot: 'system', TEMP: 'host',
    HOME: 'host', USERPROFILE: 'host', LOCALAPPDATA: 'host', HELMHARNESS_API_KEY: 'unused',
    DEEPSEEK_API_KEY: 'unused', HELMHARNESS_DATA_DIR: 'host', HTTPS_PROXY: 'host', NODE_OPTIONS: 'host' });
  assert.equal(env.Path, 'trusted');
  assert.equal(env.SystemRoot, 'system');
  assert.equal(env.HOME, join('scratch', 'home'));
  assert.equal(env.TEMP, join('scratch', 'temp'));
  assert.ok(!Object.values(env).some(s => s === 'host' || s === 'unused'));
});

test('offline guards block fetch, sockets and DNS even if the caller catches the error', () => {
  const file = new URL('./upgrade.mjs', import.meta.url).href;
  const input = [
    'import {blockNetwork} from ' + JSON.stringify(file),
    "import assert from 'node:assert/strict'",
    "import {connect} from 'node:net'",
    "import {lookup} from 'node:dns'",
    'const report = {externalAttempts: 0}',
    'blockNetwork(report)',
    "await assert.rejects(fetch('data:text/plain,offline'), /Offline/)",
    'assert.throws(() => connect(), /Offline/)',
    'assert.throws(() => lookup(), /Offline/)',
    'assert.equal(report.externalAttempts, 3)',
  ].join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module'], { input, encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
});
