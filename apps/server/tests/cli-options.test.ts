import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseCliArgs } from '../src/cli.ts';

test('CLI accepts explicit demo and separate literal paths on all platforms', () => {
  assert.deepEqual(parseCliArgs(['--', '--demo', '--port=0', '--workspace', 'a b', '--data-dir=c d']),
    { demo: true, port: '0', workspace: 'a b', dataDir: 'c d' });
  assert.deepEqual(parseCliArgs(['-h']), { help: true });
  assert.deepEqual(parseCliArgs(['-v']), { version: true });
  assert.deepEqual(parseCliArgs([]), {});
});

test('invalid options do not consume demo or authentication flags as paths', () => {
  for (const argv of [
    ['--demmo'], ['--demo=false'], ['--data-dir', '--demo'], ['--port'], ['--workspace', '--no-auth'],
    ['--workspace', ' '], ['unexpected'], ['--data-dir', 'a', '--data-dir', 'b'],
    ['--port', '0x10'], ['--port', '65536'], ['--port', ''],
  ]) assert.throws(() => parseCliArgs(argv));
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
