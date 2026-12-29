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
    const view = await service.getSession({ sessionId });
    if (view.activity.kind === 'idle') return view;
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

function fixture(t: TestContext, compactShortHistory = false) {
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
        ...(compactShortHistory ? { runtimeConfig: {
          compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 2 },
        } } : {}),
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
    const view = await idle(first.service, sessionId);
    assert.deepEqual(view.providerWarning, { seq: view.lastSeq, runId, compactionId: null });
    assert.equal(attempts.length, 1);
    assert.deepEqual(attempts[0], { redirect: 'error', body: true });
  } finally { await first.close(); }

  const db = await open();
  const reopened = db.service;
  try {
    const restored = await reopened.getSession({ sessionId });
    assert.deepEqual(restored.providerWarning, { seq: restored.lastSeq, runId, compactionId: null });
    // Not enough history for a summary. Do not clear an earlier warning
    // when no model request replaced the failed turn.
    await reopened.compact({ sessionId, requestId: 'skip' });
    const skipped = await idle(reopened, sessionId);
    assert.ok(skipped.lastSeq > restored.lastSeq);
    assert.deepEqual(skipped.providerWarning, restored.providerWarning);
    const duplicate = await reopened.submit(original);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.run.runId, runId);
    assert.equal(duplicate.run.status, 'failed');
    assert.equal(duplicate.run.error?.code, 'provider_network');
    assert.equal(duplicate.run.error?.details?.['providerOutcome'], 'unknown');
    assert.match(duplicate.run.error?.message ?? '', /核对.*手动/);
    assert.doesNotMatch(JSON.stringify(duplicate), /private-transport-details|test-only/);
    assert.deepEqual((await reopened.getSession({ sessionId })).providerWarning, restored.providerWarning);
    assert.equal(attempts.length, 1);

    // 429 is an explicit rejection that the adapter may mark retriable.
    // Neither the default service nor the SDK should resubmit it here.
    mode = 'limited';
    const next = await reopened.submit({ sessionId, requestId: 'retry', text: 'try again' });
    assert.equal((await idle(reopened, sessionId)).providerWarning, undefined);
    assert.equal(attempts.length, 2);
    const limited = await db.store.getRun(next.run.runId);
    assert.equal(limited?.error?.code, 'provider_rate_limit');
    assert.equal(limited?.error?.status, 429);
    assert.equal(limited?.error?.details?.['providerOutcome'], undefined);

    mode = 'success';
    const last = await reopened.submit({ sessionId, requestId: 'continue', text: 'continue' });
    assert.equal((await idle(reopened, sessionId)).providerWarning, undefined);
    assert.equal(attempts.length, 3);
    assert.equal((await db.store.getRun(last.run.runId))?.status, 'completed');
    const events = await reopened.events({ sessionId });
    assert.equal(events.some(({ event }) => event.type === 'provider.retrying'), false);
    assert.equal(events.filter(({ event }) => event.type === 'message.assistant').length, 1);
  } finally { await db.close(); }
});

test('cancellation in native SDK fetch stays cancelled after restart and cannot resend a duplicate', async t => {
  let markDispatch!: () => void;
  const dispatched = new Promise<void>(resolve => { markDispatch = resolve; });
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    attempts++;
    markDispatch();
    const signal = init?.signal;
    if (!signal) throw new Error('Expected an abortable transport');
    if (!signal.aborted) await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
    throw new DOMException('cancelled', 'AbortError');
  });
  const open = fixture(t), first = await open();
  const { sessionId } = await first.service.createSession({});
  const original = { sessionId, requestId: 'stop-in-flight', text: 'cancel me' };
  let runId: string;
  try {
    runId = (await first.service.submit(original)).run.runId;
    await Promise.race([dispatched, delay(20_000, null, { ref: false }).then(() => assert.fail('no dispatch'))]);
    const active = await first.service.getSession({ sessionId });
    assert.equal(active.activity.kind, 'run');
    assert.equal(active.providerWarning, undefined);
    await first.service.cancel({ sessionId, runId });
    const stopped = await idle(first.service, sessionId);
    assert.deepEqual(stopped.providerWarning, { seq: stopped.lastSeq, runId, compactionId: null, reason: 'cancelled' });
  } finally { await first.close(); }

  const second = await open();
  try {
    const repeated = await second.service.submit(original);
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.run.status, 'cancelled');
    const restored = await second.service.getSession({ sessionId });
    assert.deepEqual(restored.providerWarning, { seq: restored.lastSeq, runId, compactionId: null, reason: 'cancelled' });
    assert.equal(attempts, 1);
  } finally { await second.close(); }
});

test('startup recovery shows interrupted work without fabricating an accepted request or sending one', async t => {
  const transport = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected dispatch'); });
  const open = fixture(t), first = await open();
  const runId = 'abandoned', requestId = 'lost-response';
  const { sessionId } = await first.service.createSession({});
  const summary = await first.service.createSession({});
  try {
    // Persist the same boundaries a process can leave behind on disk. No
    // runtime owns either pending operation when we close these connections.
    await first.store.reserveRun({ sessionId, runId, requestId, at: Date.now() });
    await first.store.appendEvent({
      type: 'compaction.started', sessionId: summary.sessionId, runId: null,
      compactionId: 'unfinished-summary', id: 'unfinished-summary:1', at: Date.now(),
      trigger: 'manual', durableMessages: 2, estimatedTokens: 256,
    });
  } finally { await first.close(); }

  const reopened = await open();
  try {
    const view = await reopened.service.getSession({ sessionId });
    assert.deepEqual(view.providerWarning, { seq: view.lastSeq, runId, compactionId: null, reason: 'interrupted' });
    await assert.rejects(reopened.service.submit({ sessionId, requestId, text: 'load prior state' }),
      { code: 'MESSAGE_INCOMPLETE', status: 409 });
    assert.equal((await reopened.store.getRun(runId))?.status, 'interrupted');
    assert.deepEqual(await reopened.store.reserveRun({ sessionId, requestId, runId: 'new', at: Date.now() }),
      { kind: 'existing', run: await reopened.store.getRun(runId) });
    const compact = await reopened.service.getSession({ sessionId: summary.sessionId });
    assert.deepEqual(compact.providerWarning, {
      seq: compact.lastSeq, runId: null, compactionId: 'unfinished-summary', reason: 'interrupted',
    });
    // Newer recovery also closes persisted manual compactions explicitly.
    await reopened.store.appendEvent({
      type: 'compaction.failed', sessionId: summary.sessionId, runId: null, at: Date.now(),
      compactionId: 'recovered-summary', id: 'recovered-summary:2', reason: 'interrupted',
      error: { code: 'interrupted', details: { providerOutcome: 'unknown' }, status: null, message: 'interrupted' },
    });
    const recovered = await reopened.service.getSession({ sessionId: summary.sessionId });
    assert.deepEqual(recovered.providerWarning, {
      seq: recovered.lastSeq, runId: null, compactionId: 'recovered-summary', reason: 'interrupted',
    });
    assert.equal(transport.mock.callCount(), 0);
  } finally { await reopened.close(); }
});

test('failed manual and automatic summaries survive reopening without replacing the prior checkpoint', async t => {
  let mode: 'chat' | 'summary' | 'disconnect' = 'chat';
  let failures = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (mode === 'disconnect') { failures++; throw new Error('PRIVATE-TRANSPORT'); }
    return answer(mode === 'summary' ? 'Retain the project objective.' : 'Prior context. '.repeat(100));
  });
  const open = fixture(t, true), first = await open();
  const { sessionId } = await first.service.createSession({});
  let manualId: string;
  try {
    for (let i = 0; i < 4; i++) {
      await first.service.submit({ sessionId, requestId: 'seed-' + i, text: 'Retain this objective. '.repeat(250) });
      await idle(first.service, sessionId);
    }
    mode = 'summary';
    await first.service.compact({ sessionId, requestId: 'first-summary' });
    const prior = await idle(first.service, sessionId);
    assert.ok(prior.checkpoint);
    mode = 'chat';
    for (let i = 0; i < 4; i++) {
      await first.service.submit({ sessionId, requestId: 'more-' + i, text: 'Keep the prior objective. '.repeat(250) });
      await idle(first.service, sessionId);
    }
    mode = 'disconnect';
    manualId = (await first.service.compact({ sessionId, requestId: 'lost-summary' })).compactionId;
    const manual = await idle(first.service, sessionId);
    assert.deepEqual(manual.providerWarning, { seq: manual.lastSeq, runId: null, compactionId: manualId });
    assert.deepEqual(manual.checkpoint, prior.checkpoint);
    assert.equal(failures, 1);
  } finally { await first.close(); }

  const second = await open();
  const original = { sessionId, requestId: 'force-auto', text: 'Continue.' };
  let runId: string;
  try {
    const manual = await second.service.getSession({ sessionId });
    assert.deepEqual(manual.providerWarning, { seq: manual.lastSeq, runId: null, compactionId: manualId });
    second.service.updateSettings({ provider: { contextWindow: 8192, maxOutputTokens: 512 } });
    runId = (await second.service.submit(original)).run.runId;
    const automatic = await idle(second.service, sessionId);
    assert.deepEqual(automatic.providerWarning, { seq: automatic.lastSeq, runId, compactionId: null });
    assert.equal(failures, 2);
    assert.deepEqual(automatic.checkpoint, manual.checkpoint);
    assert.deepEqual(automatic.messages.slice(0, -1), manual.messages);
    const events = await second.service.events({ sessionId });
    assert.equal(events.filter(({ event }) => event.type === 'compaction.failed'
      && event.error.details?.['providerOutcome'] === 'unknown').length, 2);
    assert.equal(events.some(({ event }) => event.type === 'provider.retrying'), false);
  } finally { await second.close(); }

  const third = await open();
  try {
    const duplicate = await third.service.submit(original);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.run.runId, runId);
    assert.equal(duplicate.run.error?.code, 'CONTEXT_BUDGET_EXCEEDED');
    assert.equal(duplicate.run.error?.details?.['summaryCode'], 'provider_network');
    assert.equal(duplicate.run.error?.details?.['providerOutcome'], 'unknown');
    assert.match(duplicate.run.error?.message ?? '', /自动压缩失败.*核对/);
    assert.doesNotMatch(JSON.stringify(duplicate), /PRIVATE-TRANSPORT/);
    const restored = await third.service.getSession({ sessionId });
    assert.deepEqual(restored.providerWarning, { seq: restored.lastSeq, runId, compactionId: null });
    assert.equal(failures, 2);
  } finally { await third.close(); }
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
