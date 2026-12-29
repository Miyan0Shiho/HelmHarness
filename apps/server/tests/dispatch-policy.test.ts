import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createDeepSeekProvider } from '@helmharness/runtime';
import type { HarnessService } from '../src/service-contract.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';

async function idle(service: HarnessService, sessionId: string) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if ((await service.getSession({ sessionId })).activity.kind === 'idle') return;
    await delay(10);
  }
  assert.fail('The ordinary conversation did not settle');
}

function answer(text: string) {
  const chunk = { choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] };
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'helm-ordinary-dispatch-'));
  const dataDir = join(root, 'data'), workspace = join(root, 'workspace');
  mkdirSync(workspace);
  t.after(() => { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return async function open() {
    const db = await openHarnessStore({ dataDir });
    try {
      const service = createHarnessService({
        store: db.store, dataDir, defaultWorkspace: workspace, toolAllowlist: [],
        settings: new SettingsStore({ dataDir, environment: {
          HELMHARNESS_BASE_URL: 'https://ordinary.invalid/v1', HELMHARNESS_API_KEY: 'test-only',
        } }),
        memory: { environment: {}, initialConfig: { enabled: false } },
        trace: { enabled: true },
      });
      return {
        service, store: db.store,
        async close() {
          try { await service.close(); } finally { db.close(); }
        },
      };
    } catch (error) { db.close(); throw error; }
  };
}

test('ordinary service sends once, preserves an ambiguous failure and waits for a new user request', async t => {
  // Use the actual service defaults, adapter and SDK. Only replace the final
  // fetch, before constructing the client, and never load host credentials.
  const attempts: { redirect?: RequestRedirect | undefined; body: boolean }[] = [];
  let mode: 'disconnect' | 'limited' | 'success' = 'disconnect';
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    attempts.push({ redirect: init?.redirect, body: typeof init?.body === 'string' && init.body.length > 0 });
    if (mode === 'disconnect') throw new Error('private-transport-details');
    if (mode === 'limited') return new Response('', { status: 429, headers: { 'retry-after-ms': '1' } });
    return answer('continued');
  });
  const open = fixture(t);
  const first = await open();
  const { sessionId } = await first.service.createSession({ title: 'ordinary' });
  const original = { sessionId, requestId: 'original', text: 'one message' };
  let runId: string;
  try {
    runId = (await first.service.submit(original)).run.runId;
    await idle(first.service, sessionId);
    assert.equal(attempts.length, 1);
    assert.deepEqual(attempts[0], { redirect: 'error', body: true });
  } finally { await first.close(); }

  const db = await open();
  const reopened = db.service;
  try {
    const duplicate = await reopened.submit(original);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.run.runId, runId);
    assert.equal(duplicate.run.status, 'failed');
    assert.equal(duplicate.run.error?.code, 'provider_network');
    assert.equal(duplicate.run.error?.details?.['providerOutcome'], 'unknown');
    assert.match(duplicate.run.error?.message ?? '', /核对.*手动/);
    assert.doesNotMatch(JSON.stringify(duplicate), /private-transport-details|test-only/);
    assert.equal(attempts.length, 1);

    // 429 is an explicit rejection that the adapter may mark retriable.
    // Neither the default service nor the SDK should resubmit it here.
    mode = 'limited';
    const next = await reopened.submit({ sessionId, requestId: 'retry', text: 'try again' });
    await idle(reopened, sessionId);
    assert.equal(attempts.length, 2);
    const limited = await db.store.getRun(next.run.runId);
    assert.equal(limited?.error?.code, 'provider_rate_limit');
    assert.equal(limited?.error?.status, 429);
    assert.equal(limited?.error?.details?.['providerOutcome'], undefined);

    mode = 'success';
    const last = await reopened.submit({ sessionId, requestId: 'continue', text: 'continue' });
    await idle(reopened, sessionId);
    assert.equal(attempts.length, 3);
    assert.equal((await db.store.getRun(last.run.runId))?.status, 'completed');
    const events = await reopened.events({ sessionId });
    assert.equal(events.some(({ event }) => event.type === 'provider.retrying'), false);
    assert.equal(events.filter(({ event }) => event.type === 'message.assistant').length, 1);
  } finally { await db.close(); }
});

test('native fetch never forwards a paid POST for either preserving redirect', async t => {
  // A mock that inspects the options cannot catch a resend inside native fetch.
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.method + ' ' + req.url);
    req.resume();
    if (req.url === '/resend') { res.writeHead(500).end(); return; }
    res.writeHead(req.url?.startsWith('/307/') ? 307 : 308, { location: '/resend' }).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  for (const status of [307, 308]) {
    const provider = createDeepSeekProvider({
      apiKey: 'test-only', baseURL: `http://127.0.0.1:${address.port}/${status}`,
    });
    const stream = provider.stream({
      model: 'test', tools: [], instructions: 'test', messages: [{ role: 'user', content: 'test' }],
    }, { signal: AbortSignal.timeout(10_000) });
    await assert.rejects(stream[Symbol.asyncIterator]().next(), {
      code: 'provider_network', retriable: false, details: { providerOutcome: 'unknown' },
    });
  }
  assert.deepEqual(paths, ['POST /307/chat/completions', 'POST /308/chat/completions']);
});
