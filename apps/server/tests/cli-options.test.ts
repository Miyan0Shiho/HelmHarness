import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseCliArgs } from '../src/cli.ts';

test('CLI accepts explicit demo and separate literal paths on all platforms', () => {
  assert.deepEqual(parseCliArgs(['--', '--demo', '--port=0', '--workspace', 'a b', '--data-dir=c d']),
    { demo: true, port: '0', workspace: 'a b', dataDir: 'c d' });
  assert.deepEqual(parseCliArgs(['-h']), { help: true });
  assert.deepEqual(parseCliArgs(['-v']), { version: true });
  assert.deepEqual(parseCliArgs(['--demo', '--print-data-dir']), { demo: true, printDataDir: true });
  assert.deepEqual(parseCliArgs([]), {});
});

test('invalid options do not consume demo or authentication flags as paths', () => {
  for (const argv of [
    ['--demmo'], ['--demo=false'], ['--data-dir', '--demo'], ['--port'], ['--workspace', '--no-auth'],
    ['--workspace', ' '], ['unexpected'], ['--data-dir', 'a', '--data-dir', 'b'],
    ['--port', '0x10'], ['--port', '65536'], ['--port', ''],
    ['--print-data-dir=false'], ['--print-data-dir', '--print-data-dir'],
  ]) assert.throws(() => parseCliArgs(argv));
});

test('directory preview uses startup precedence without opening the application or touching SQLite', t => {
  // Isolate the project .env and home while keeping zod resolvable from the package.
  const root = mkdtempSync(fileURLToPath(new URL('./.cli-preview-', import.meta.url)));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const src = join(root, 'apps', 'server', 'src');
  const cwd = join(root, 'caller');
  const data = join(root, 'old data');
  mkdirSync(src, { recursive: true });
  mkdirSync(cwd);
  mkdirSync(data);
  for (const name of ['cli.ts', 'main.ts']) copyFileSync(new URL('../src/' + name, import.meta.url), join(src, name));
  const name = process.platform === 'win32' ? 'helmharness_data_dir' : 'HELMHARNESS_DATA_DIR';
  writeFileSync(join(root, '.env'), name + '="old data"\nHELMHARNESS_DEMO=1\nHELMHARNESS_API_KEY=private-fixture\n');
  const path = join(data, 'harness-v2.sqlite');
  const db = new DatabaseSync(path);
  try { db.exec('PRAGMA user_version=1; CREATE TABLE legacy (id INTEGER)'); } finally { db.close(); }
  const before = readFileSync(path);

  function preview(args: string[], expected: string, env: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(process.execPath, [join(src, 'main.ts'), '--print-data-dir', ...args], {
      cwd, encoding: 'utf8', timeout: 20_000, windowsHide: true,
      env: {
        HOME: root, USERPROFILE: root, LOCALAPPDATA: root, XDG_DATA_HOME: root,
        ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
        HELMHARNESS_PORT: 'invalid', HELMHARNESS_SKILL_DIRS: 'invalid', ...env,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, expected + '\n');
  }
  preview([], data);
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(readdirSync(data), ['harness-v2.sqlite']);
  const override = { HELMHARNESS_DATA_DIR: 'from env' };
  preview([], join(root, 'from env'), override);
  preview(['--data-dir', 'from cli'], join(cwd, 'from cli'), override);
  preview(['--demo', '--data-dir', 'demo dir'], join(cwd, 'demo dir'));
  const demo = process.platform === 'darwin' ? join(root, 'Library', 'Application Support', 'HelmHarness-Demo')
    : join(root, process.platform === 'win32' ? 'HelmHarness-Demo' : 'helmharness-demo');
  preview(['--demo'], demo);
  preview([], demo, { HELMHARNESS_DEMO: '1' });
  assert.deepEqual(readdirSync(cwd), []);
  assert.deepEqual(readdirSync(root).sort(), ['.env', 'apps', 'caller', 'old data']);
});

test('invalid CLI options fail before help or application startup without echoing private values', () => {
  const cli = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--help', '--unknown=private-fixture'], {
    encoding: 'utf8', timeout: 20000, windowsHide: true,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--help/);
  assert.doesNotMatch(result.stderr + result.stdout, /private-fixture|DeepSeek API/);
});
