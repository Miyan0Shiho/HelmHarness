import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { useSystemStore } from '../src/stores/system-store.ts';
import type { SettingsView } from '../src/api/types.ts';

const state = useSystemStore.getState;
const view = (revision: string): SettingsView => ({
  revision, credentialSource: 'none', hasApiKey: false,
  provider: { baseUrl: 'https://local.invalid', model: revision, reasoningEffort: 'low', contextWindow: 8000, maxOutputTokens: 1000 },
});
const info = (model: string) => ({ demo: true, model, configured: true, defaultWorkspace: '/local' });
afterEach(() => { useSystemStore.setState({ settings: null, info: null, loading: true, error: null }); });

test('a delayed pre-save refresh cannot replace a newer committed settings view', async t => {
  useSystemStore.setState({ settings: view('A') });
  let finish!: (response: Response) => void;
  const old = new Promise<Response>(resolve => { finish = resolve; });
  let generation = 'A';
  const sent: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/info') return Response.json(info(generation));
    if (init.method === 'PUT') {
      sent.push(JSON.parse(String(init.body)));
      generation = 'B';
      return Response.json(view('B'));
    }
    return old;
  });
  const refresh = state().refresh();
  await state().saveSettings({ provider: { fastModel: null } });
  finish(Response.json(view('A')));
  await refresh;
  assert.deepEqual(sent, [{ provider: { fastModel: null }, expectedRevision: 'A' }]);
  assert.deepEqual(state().settings, view('B'));
  assert.deepEqual(state().info, info('B'));
});

test('an optimistic conflict refreshes the public view and never retries a draft automatically', async t => {
  useSystemStore.setState({ settings: view('A') });
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'PUT') {
      writes++;
      return Response.json({ error: { code: 'SETTINGS_CHANGED', message: 'refresh required' } }, { status: 409 });
    }
    return Response.json(url === '/api/info' ? info('B') : view('B'));
  });
  await assert.rejects(state().saveSettings({ apiKey: 'test-only' }), { code: 'SETTINGS_CHANGED' });
  assert.equal(writes, 1);
  assert.deepEqual(state().settings, view('B'));
  assert.deepEqual(state().info, info('B'));
});
