import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { probeModelConnection } from '../src/model-connection.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { createHarnessService } from '../src/service.ts';

function fixture(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'helm-model-probe-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const settings = new SettingsStore({
    dataDir,
    environment: { HELMHARNESS_API_KEY: 'fixture-local', HELMHARNESS_BASE_URL: 'https://sample.invalid' },
  });
  return { settings, dataDir };
}

test('probe accepts a valid bounded model list and drops duplicate IDs', async t => {
  const { settings } = fixture(t);
  const seen: string[] = [];
  const result = await probeModelConnection(settings, undefined, async (url, init) => {
    seen.push(String(url));
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.method, 'GET');
    return Response.json({ data: [{ id: 'm1' }, { id: 'm2' }, { id: 'm1' }] });
  });
  assert.deepEqual(seen, ['https://sample.invalid/v1/models']);
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, ['m1', 'm2']);
  assert.ok(result.latencyMs >= 0);
});

test('invalid responses do not indicate a working configuration or return private content', async t => {
  const { settings } = fixture(t);
  for (const response of [
    new Response('fixture-private', { status: 401 }), new Response('fixture-private', { status: 403 }),
    new Response('not-json'), new Response(null, { status: 204 }), Response.json({ data: null }),
    Response.json({ data: [{}] }), Response.json({ data: [{ id: ' ' }] }),
    Response.json({ data: [{ id: 'fixture-local' }] }), Response.json({ data: [{ id: 'one\nmore' }] }),
    Response.json({ data: [], padding: 'a'.repeat(300 * 1024) }),
  ]) {
    const result = await probeModelConnection(settings, undefined, async () => response);
    assert.equal(result.ok, false);
    assert.deepEqual(result.models, []);
    assert.ok(result.error);
    assert.doesNotMatch(JSON.stringify(result), /fixture-/);
  }
});

test('demo settings remain offline even when a manual probe is requested', async t => {
  const { settings, dataDir } = fixture(t);
  const db = await openHarnessStore({ dataDir });
  const probe = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network'); });
  try {
    const service = createHarnessService({ store: db.store, settings, dataDir, defaultWorkspace: dataDir, demo: true });
    try {
      const response = await service.testModelConnection({ apiKey: 'fixture-draft' });
      assert.equal(response.ok, false);
      assert.match(response.error ?? '', /演示/);
      assert.equal((await service.listAvailableModels()).source, 'catalog');
      assert.equal(probe.mock.callCount(), 0);
    } finally { await service.close(); }
  } finally { db.close(); }
});
