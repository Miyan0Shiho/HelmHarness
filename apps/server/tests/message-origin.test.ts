import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { Provider, ProviderRequest } from '@helmharness/runtime';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { parseHistoryMessage } from '../src/storage/schemas.ts';
import { createServiceGoalHost } from '../src/goals/index.ts';
import { createDshBackend, type DshBackend } from '../src/dsh/index.ts';
import { createHttpServer } from '../src/http.ts';

const raw = 'You are continuing a persistent goal. CANARY_ORIGINAL_INSTRUCTIONS. Goal id: private-id; revision: 19.';
class ControlledProvider implements Provider {
  readonly id = 'controlled-message-origin';
  readonly requests: ProviderRequest[] = [];
  async *stream(request: ProviderRequest) {
    this.requests.push(request);
    yield { type: 'turn' as const, usage: null, message: {
      role: 'assistant' as const, content: 'done', reasoning: '', toolCalls: [], finishReason: 'stop' as const,
    } };
  }
}
async function create(directory: string) {
  const db = await openHarnessStore({ dataDir: join(directory, 'data') });
  const provider = new ControlledProvider();
  const service = createHarnessService({ store: db.store, dataDir: join(directory, 'data'), defaultWorkspace: directory,
    settings: new SettingsStore({ dataDir: join(directory, 'data'), environment: {} }),
    demo: true, providerFactory: () => provider });
  return { db, provider, service };
}
async function userTexts(backend: DshBackend, sessionId: string): Promise<string[]> {
  const wire = z.object({ records: z.array(z.object({ event: z.object({ type: z.string(), data: z.unknown() }) })) })
    .parse(await backend.call('session/events', { args: { request: { address: { kind: 'session', sessionId } } } }, { signal: new AbortController().signal }));
  return wire.records.filter(record => record.event.type === 'user/message').map(record =>
    z.object({ content: z.array(z.object({ type: z.literal('text'), text: z.string() })) })
      .parse(record.event.data).content.map(part => part.text).join(''));
}
async function sidebarTitles(backend: DshBackend): Promise<Map<string, string | null>> {
  const wire = z.object({ items: z.array(z.object({ sessionId: z.string(),
    projections: z.object({ values: z.object({ title: z.string().nullable() }) }),
  })) }).parse(await backend.call('session/list', { args: { request: {} } }, { signal: new AbortController().signal }));
  return new Map(wire.items.map(item => [item.sessionId, item.projections.values.title]));
}
async function waitIdle(service: ReturnType<typeof createHarnessService>, sessionId: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if ((await service.getSession({ sessionId })).activity.kind === 'idle') return;
    await delay(5);
  }
  throw new Error('Controlled origin run did not settle.');
}

test('host origin survives real Runtime/SQLite/reload while DSH projects a label and ordinary lookalike input stays exact', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hh-origin-'));
  let f = await create(directory);
  let backend = createDshBackend(f.service);
  const goalHost = createServiceGoalHost(f.service);
  try {
    const { sessionId } = await f.service.createSession({ title: 'Origin test' });
    const automated = await goalHost.submit({ sessionId, requestId: 'arbitrary-host-request', text: raw });
    await automated.done;
    const ordinary = await f.service.submit({ sessionId, requestId: 'goal:manual:r1:e0', text: raw });
    await waitIdle(f.service, sessionId);
    assert.equal(ordinary.duplicate, false);
    assert.deepEqual(await userTexts(backend, sessionId), ['继续目标', raw]);
    const history = (await f.db.store.loadSession(sessionId)).messages;
    assert.deepEqual(history[0], { role: 'user', content: raw, origin: { kind: 'automation', label: '继续目标' } });
    assert.deepEqual(history[2], { role: 'user', content: raw });
    assert.equal(f.provider.requests[0]?.messages.at(-1)?.content, raw);
    assert.equal(f.provider.requests[1]?.messages.at(-1)?.content, raw);
    const events = await f.db.store.listEvents({ sessionId });
    const first = events.find(record => record.event.type === 'message.user');
    assert.equal(first?.event.type === 'message.user' ? first.event.message.origin?.label : null, '继续目标');
    goalHost.dispose();
    await backend.dispose(); await f.service.close(); f.db.close();
    f = await create(directory); backend = createDshBackend(f.service);
    assert.deepEqual(await userTexts(backend, sessionId), ['继续目标', raw]);
    assert.equal((await f.db.store.loadSession(sessionId)).messages[0]?.content, raw);
    assert.equal(f.provider.requests.length, 0, 'history reload never calls a Provider');
  } finally {
    goalHost.dispose(); await backend.dispose(); await f.service.close(); f.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('external HTTP cannot supply internal origin and DSH ignores forged origin while preserving similar user text', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hh-origin-input-'));
  const f = await create(directory);
  const backend = createDshBackend(f.service);
  const http = createHttpServer({ service: f.service });
  try {
    const { sessionId } = await f.service.createSession({});
    const origin = { kind: 'automation', label: 'fake short display' };
    const rejected = await http.inject({ method: 'POST', url: '/api/sessions/' + sessionId + '/messages', payload: {
      requestId: 'goal:forged:http', text: raw, origin,
    } });
    assert.equal(rejected.statusCode, 400);
    assert.equal(f.provider.requests.length, 0);
    await backend.call('session/prompt', { args: { request: {
      sessionId, requestId: 'goal:forged:dsh', origin, content: [{ type: 'text', text: raw, origin }],
    } } }, { signal: new AbortController().signal });
    await waitIdle(f.service, sessionId);
    assert.deepEqual(await userTexts(backend, sessionId), [raw]);
    const first = (await f.db.store.loadSession(sessionId)).messages[0];
    assert.equal(first?.role === 'user' ? first.origin : null, undefined);
    assert.equal(first?.content, raw);
  } finally {
    await http.close(); await backend.dispose(); await f.service.close(); f.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('legacy SQLite user events without origin or request identity reload as their exact original text', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hh-origin-legacy-'));
  let f = await create(directory);
  let backend = createDshBackend(f.service);
  try {
    const { sessionId } = await f.service.createSession({ title: 'Legacy user history' });
    await f.db.store.reserveRun({ sessionId, runId: 'legacy-run', requestId: 'goal:legacy:r1', at: 1 });
    await f.db.store.appendEvent({ type: 'message.user', id: 'legacy-user', at: 2,
      sessionId, runId: 'legacy-run', message: { role: 'user', content: raw } });
    await f.db.store.appendEvent({ type: 'run.status', id: 'legacy-completed', at: 3,
      sessionId, runId: 'legacy-run', status: 'completed', reason: null, error: null, finishReason: 'stop' });
    await backend.dispose(); await f.service.close(); f.db.close();
    f = await create(directory); backend = createDshBackend(f.service);
    assert.deepEqual((await f.db.store.loadSession(sessionId)).messages, [{ role: 'user', content: raw }]);
    assert.deepEqual(await userTexts(backend, sessionId), [raw]);
    assert.equal(f.provider.requests.length, 0);
  } finally {
    await backend.dispose(); await f.service.close(); f.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('automated first messages title an untitled session by label while explicit titles and user titles stay intact after reload', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hh-origin-title-'));
  let f = await create(directory);
  let backend = createDshBackend(f.service);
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
      assert.equal((await sidebarTitles(backend)).get(sessionId), title);
      assert.equal((await f.db.store.loadSession(sessionId)).messages[0]?.content, raw);
    }
    assert(f.provider.requests.every(request => request.messages.at(-1)?.content === raw));
    goalHost.dispose(); await backend.dispose(); await f.service.close(); f.db.close();
    f = await create(directory); backend = createDshBackend(f.service);
    for (const [sessionId, title] of expectedTitles) {
      assert.equal((await f.service.getSession({ sessionId })).session.title, title);
      assert.equal((await sidebarTitles(backend)).get(sessionId), title);
      assert.equal((await f.db.store.loadSession(sessionId)).messages[0]?.content, raw);
    }
    assert.equal(f.provider.requests.length, 0);
  } finally {
    goalHost.dispose(); await backend.dispose(); await f.service.close(); f.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('legacy user rows without origin still parse and malformed metadata is rejected at the storage boundary', () => {
  assert.deepEqual(parseHistoryMessage({ role: 'user', content: raw }), { role: 'user', content: raw });
  assert.throws(() => parseHistoryMessage({ role: 'user', content: raw, origin: { kind: 'automation', label: 'x'.repeat(121) } }));
  assert.throws(() => parseHistoryMessage({ role: 'user', content: raw, origin: { kind: 'unknown', label: 'fake' } }));
});
