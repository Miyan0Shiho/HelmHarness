import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Provider, ProviderRequest } from '@helmharness/runtime';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { parseHistoryMessage } from '../src/storage/schemas.ts';
import { createServiceGoalHost } from '../src/goals/index.ts';
import { createHttpServer } from '../src/http.ts';

const raw = 'You are continuing a persistent goal. CANARY_ORIGINAL_INSTRUCTIONS. Goal id: private-id; revision: 19.';

class ControlledProvider implements Provider {
  readonly id = 'controlled-message-origin';
  readonly requests: ProviderRequest[] = [];
  async *stream(request: ProviderRequest) {
    this.requests.push(request);
    yield {
      type: 'turn' as const,
      usage: null,
      message: {
        role: 'assistant' as const,
        content: 'done',
        reasoning: '',
        toolCalls: [],
        finishReason: 'stop' as const,
      },
    };
  }
}

async function create(directory: string) {
  const db = await openHarnessStore({ dataDir: join(directory, 'data') });
  const provider = new ControlledProvider();
  const service = createHarnessService({
    store: db.store,
    dataDir: join(directory, 'data'),
    defaultWorkspace: directory,
    settings: new SettingsStore({ dataDir: join(directory, 'data'), environment: {} }),
    demo: true,
    providerFactory: () => provider,
  });
  return { db, provider, service };
}

async function waitIdle(service: ReturnType<typeof createHarnessService>, sessionId: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if ((await service.getSession({ sessionId })).activity.kind === 'idle') return;
    await delay(5);
  }
  throw new Error('Controlled origin run did not settle.');
}

test('host origin survives real Runtime/SQLite/reload while ordinary lookalike input stays exact', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hh-origin-'));
  let f = await create(directory);
  const goalHost = createServiceGoalHost(f.service);
  try {
    const { sessionId } = await f.service.createSession({ title: 'Origin test' });
    const automated = await goalHost.submit({ sessionId, requestId: 'arbitrary-host-request', text: raw });
    await automated.done;
    const ordinary = await f.service.submit({ sessionId, requestId: 'goal:manual:r1:e0', text: raw });
    await waitIdle(f.service, sessionId);
    assert.equal(ordinary.duplicate, false);
    const history = (await f.db.store.loadSession(sessionId)).messages;
    assert.deepEqual(history[0], { role: 'user', content: raw, origin: { kind: 'automation', label: '继续目标' } });
    assert.deepEqual(history[2], { role: 'user', content: raw });
    assert.equal(f.provider.requests[0]?.messages.at(-1)?.content, raw);
    assert.equal(f.provider.requests[1]?.messages.at(-1)?.content, raw);
    const events = await f.db.store.listEvents({ sessionId });
    const first = events.find(record => record.event.type === 'message.user');
    assert.equal(first?.event.type === 'message.user' ? first.event.message.origin?.label : null, '继续目标');

    goalHost.dispose();
    await f.service.close(); f.db.close();
    f = await create(directory);
    const reloaded = await f.service.getSession({ sessionId });
    assert.deepEqual(reloaded.messages[0], { role: 'user', content: raw, origin: { kind: 'automation', label: '继续目标' } });
    assert.deepEqual(reloaded.messages[2], { role: 'user', content: raw });
    assert.equal(f.provider.requests.length, 0, 'history reload never calls a Provider');
  } finally {
    goalHost.dispose();
    await f.service.close(); f.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('external HTTP cannot supply internal origin while preserving similar user text', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hh-origin-input-'));
  const f = await create(directory);
  const http = createHttpServer({ service: f.service });
  try {
    const { sessionId } = await f.service.createSession({});
    const origin = { kind: 'automation', label: 'fake short display' };
    const rejected = await http.inject({
      method: 'POST',
      url: '/api/sessions/' + sessionId + '/messages',
      payload: { requestId: 'goal:forged:http', text: raw, origin },
    });
    assert.equal(rejected.statusCode, 400);
    assert.equal(f.provider.requests.length, 0);

    const accepted = await http.inject({
      method: 'POST',
      url: '/api/sessions/' + sessionId + '/messages',
      payload: { requestId: 'goal:ordinary:http', text: raw },
    });
    assert.equal(accepted.statusCode, 200);
    await waitIdle(f.service, sessionId);
    const first = (await f.db.store.loadSession(sessionId)).messages[0];
    assert.equal(first?.role === 'user' ? first.origin : null, undefined);
    assert.equal(first?.content, raw);
  } finally {
    await http.close();
    await f.service.close(); f.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('legacy SQLite user events without origin or request identity reload as their exact original text', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hh-origin-legacy-'));
  let f = await create(directory);
  try {
    const { sessionId } = await f.service.createSession({ title: 'Legacy user history' });
    await f.db.store.reserveRun({ sessionId, runId: 'legacy-run', requestId: 'goal:legacy:r1', at: 1 });
    await f.db.store.appendEvent({
      type: 'message.user',
      id: 'legacy-user',
      at: 2,
      sessionId,
      runId: 'legacy-run',
      message: { role: 'user', content: raw },
    });
    await f.db.store.appendEvent({
      type: 'run.status',
      id: 'legacy-completed',
      at: 3,
      sessionId,
      runId: 'legacy-run',
      status: 'completed',
      reason: null,
      error: null,
      finishReason: 'stop',
    });
    await f.service.close(); f.db.close();
    f = await create(directory);
    assert.deepEqual((await f.db.store.loadSession(sessionId)).messages, [{ role: 'user', content: raw }]);
    assert.equal(f.provider.requests.length, 0);
  } finally {
    await f.service.close(); f.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('automated first messages title an untitled session by label while explicit titles and user titles stay intact after reload', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hh-origin-title-'));
  let f = await create(directory);
  const goalHost = createServiceGoalHost(f.service);
  const expectedTitles = new Map<string, string>();
  try {
    for (const input of [{}, { title: 'Explicit session title' }]) {
      const { sessionId } = await f.service.createSession(input);
      await (await goalHost.submit({ sessionId, requestId: 'host-first', text: raw })).done;
      expectedTitles.set(sessionId, input.title ?? '继续目标');
    }
    const { sessionId: userSessionId } = await f.service.createSession({});
    await f.service.submit({ sessionId: userSessionId, requestId: 'goal:ordinary-first', text: raw });
    await waitIdle(f.service, userSessionId);
    expectedTitles.set(userSessionId, [...raw].slice(0, 60).join(''));
    for (const [sessionId, title] of expectedTitles) {
      assert.equal((await f.service.getSession({ sessionId })).session.title, title);
      assert.equal((await f.db.store.loadSession(sessionId)).messages[0]?.content, raw);
    }
    assert(f.provider.requests.every(request => request.messages.at(-1)?.content === raw));
    goalHost.dispose(); await f.service.close(); f.db.close();
    f = await create(directory);
    for (const [sessionId, title] of expectedTitles) {
      assert.equal((await f.service.getSession({ sessionId })).session.title, title);
      assert.equal((await f.db.store.loadSession(sessionId)).messages[0]?.content, raw);
    }
    assert.equal(f.provider.requests.length, 0);
  } finally {
    goalHost.dispose();
    await f.service.close(); f.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('legacy user rows without origin still parse and malformed metadata is rejected at the storage boundary', () => {
  assert.deepEqual(parseHistoryMessage({ role: 'user', content: raw }), { role: 'user', content: raw });
  assert.throws(() => parseHistoryMessage({ role: 'user', content: raw, origin: { kind: 'automation', label: 'x'.repeat(121) } }));
  assert.throws(() => parseHistoryMessage({ role: 'user', content: raw, origin: { kind: 'unknown', label: 'fake' } }));
});
