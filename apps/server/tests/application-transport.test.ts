import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('default HTTP transport streams an approved write and preserves a lost reply without resending', async t => {
  // Both the host and SDK can consult process-level defaults. Keep the test
  // independent of real credentials, proxy settings, home and project files.
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'hh-transport-'));
  t.after(() => {
    assert.equal(dirname(root), parent);
    assert.equal(realpathSync(root), root);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const fixture = fileURLToPath(new URL('./fixtures/application-transport.ts', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [fixture], {
    cwd: root, windowsHide: true, timeout: 90_000, encoding: 'utf8',
    env: {
      HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root, TMPDIR: root, TMP: root, TEMP: root,
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
      // Synthetic SDK defaults from a different account must never reach the configured provider.
      OPENAI_ORG_ID: 'ambient-org', OPENAI_PROJECT_ID: 'ambient-project', OPENAI_API_KEY: 'ambient-key',
      OPENAI_ADMIN_KEY: 'ambient-admin', OPENAI_WEBHOOK_SECRET: 'ambient-hook',
      OPENAI_CUSTOM_HEADERS: 'X-Ambient-Fixture: private\nAuthorization: Bearer ambient-override\nApi-Key: ambient-secondary',
    },
  });
  assert.deepEqual(JSON.parse(stdout), { requests: 3, writes: 1, outcome: 'unknown', reopened: true });
});
