import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Fastify from 'fastify';
import { DesktopManager } from '../src/desktop/coordinator.ts';
import { registerDesktopRoutes } from '../src/desktop/http.ts';
import { desktopRuntimePath, desktopTestDirectory } from './desktop-fixture.ts';
import { isDesktopPermissionsResponse } from '@helmharness/contracts';

test('only an explicit permission POST starts the helper and returns bounded capability metadata', async () => {
  const dir = desktopTestDirectory();
  const runtime = desktopRuntimePath();
  const log = join(dir, 'native.jsonl');
  const previous = process.env.FAKE_HELPER_LOG;
  const previousAx = process.env.FAKE_ACCESSIBILITY;
  process.env.FAKE_HELPER_LOG = log;
  process.env.FAKE_ACCESSIBILITY = '0';
  const manager = new DesktopManager({ artifactsRoot: join(dir, 'artifacts'), defaultWorkspace: dir,
    helper: { executablePath: process.execPath,
      executableArgs: [fileURLToPath(new URL('./fixtures/fake-desktop-helper.mjs', import.meta.url))],
      runtimeDirectory: runtime } });
  const app = Fastify();
  registerDesktopRoutes(app, manager, { resolveSession: async sessionId =>
    sessionId === 'ses_fixture' ? { sessionId, cwd: dir } : null });
  try {
    assert.equal((await app.inject({ url: '/api/desktop' })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/sessions/ses_fixture/desktop' })).statusCode, 200);
    const invalid = await app.inject({ method: 'POST', url: '/api/sessions/ses_fixture/desktop/permissions',
      payload: { requestId: 'invalid', prompt: true } });
    assert.equal(invalid.statusCode, 400);
    assert.equal(isDesktopPermissionsResponse(invalid.json()), true);
    const missing = await app.inject({ method: 'POST', url: '/api/sessions/missing/desktop/permissions',
      payload: { requestId: 'missing' } });
    assert.equal(missing.statusCode, 404);
    assert.equal(isDesktopPermissionsResponse(missing.json()), true);
    assert.equal(existsSync(log), false, 'reads and invalid/unknown requests must not start native code');
    const result = await app.inject({ method: 'POST', url: '/api/sessions/ses_fixture/desktop/permissions',
      payload: { requestId: 'probe' } });
    assert.equal(result.statusCode, 200, result.body);
    const response: unknown = result.json();
    assert.ok(isDesktopPermissionsResponse(response));
    assert.ok(response.accepted);
    assert.equal(response.permissions.accessibility, false);
    assert.equal(response.permissions.platform, 'darwin');
    assert.equal(typeof response.permissions.screenRecording, 'boolean');
    assert.ok(response.permissions.helperPid);
    assert.equal(response.permissions.helperPath, process.execPath);
    assert.equal('apps' in response.permissions, false);
    assert.equal('screenshot' in response.permissions, false);
    const methods = readFileSync(log, 'utf8').trim().split('\n').map(line => {
      const value: unknown = JSON.parse(line);
      return typeof value === 'object' && value !== null && 'method' in value ? value.method : null;
    }).filter(value => value !== null);
    assert.deepEqual(methods, ['getCapabilities']);
  } finally {
    await app.close();
    await manager.close();
    if (previous === undefined) delete process.env.FAKE_HELPER_LOG; else process.env.FAKE_HELPER_LOG = previous;
    if (previousAx === undefined) delete process.env.FAKE_ACCESSIBILITY; else process.env.FAKE_ACCESSIBILITY = previousAx;
    rmSync(dir, { recursive: true, force: true });
    rmSync(runtime, { recursive: true, force: true });
  }
});

test('permission response guard rejects malformed native capability fields', () => {
  assert.equal(isDesktopPermissionsResponse({ requestId: 'x', accepted: true,
    permissions: { accessibility: true, screenRecording: 'yes', sessionLocked: false, platform: 'darwin', settings: {} } }), false);
  assert.equal(isDesktopPermissionsResponse({ requestId: 'x', accepted: false,
    error: { code: 'helper_unavailable', message: 'Build helper first.' } }), true);
});
