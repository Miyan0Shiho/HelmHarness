import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { runChecks } from '../check-all.mjs';
import { browserChecks, browserEnvironment, browserFile } from './web.mjs';

test('the browser gate runs controlled fixtures in order and reports every ordinary failure', () => {
  const calls = [];
  const failed = runChecks(browserChecks, name => {
    assert.match(name, /^[a-z0-9-]+$/);
    assert.ok(existsSync(browserFile(name)), name);
    calls.push(name);
    return { status: name === 'session' || name === 'trace' ? 1 : 0 };
  });
  assert.deepEqual(failed, ['session', 'trace']);
  assert.deepEqual(calls, browserChecks);
  assert.equal(new Set(calls).size, calls.length);
  for (const required of ['v040', 'v050', 'sse', 'first-run', 'goal', 'provider-warning', 'evidence', 'approval-evidence']) {
    assert.ok(calls.includes(required), 'missing controlled browser check ' + required);
  }
  assert.throws(() => browserFile('verify-real-api'), /Unknown/);
});

test('browser regression subprocesses inherit system paths without provider or host overrides', () => {
  const env = { Path: '/bin', SystemRoot: 'Windows', HOME: '/home', TMPDIR: 'scratch', HELMHARNESS_PYTHON: 'python3' };
  assert.deepEqual(browserEnvironment({
    ...env, DEEPSEEK_API_KEY: 'fixture', HELMHARNESS_API_KEY_FILE: 'unused',
    HELMHARNESS_BASE_URL: 'invalid', HELMHARNESS_DATA_DIR: 'unused', NODE_OPTIONS: '--trace-warnings',
    HTTPS_PROXY: 'invalid', other_token: 'fixture',
  }), env);
});
