import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDemoProvider } from '../src/demo-provider.ts';
import { createHttpServer, type FrontendTransport } from '../src/http.ts';
import { createHarnessService, type CreateServiceOptions } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { BlobStore } from '../src/storage/blob-store.ts';
import { GlobalEventBus } from '../src/event-stream.ts';
import { GoalStore } from '../src/goals/index.ts';
import { sandboxAvailable } from '../src/execution/index.ts';

async function fixture(frontend?: FrontendTransport, overrides: Partial<CreateServiceOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-http-'));
  const db = await openHarnessStore({ dataDir: join(directory, '.data') });
  const service = createHarnessService({
    store: db.store, settings: new SettingsStore({ dataDir: join(directory, '.data'), environment: {} }),
    defaultWorkspace: directory, dataDir: join(directory, '.data'), demo: true,
    providerFactory: createDemoProvider, ...overrides,
  });
  const app = createHttpServer({ service, ...(frontend === undefined ? {} : { frontend }) });
  return { app, service, dataDir: join(directory, '.data'), async close() {
    await app.close(); await service.close(); db.close(); rmSync(directory, { recursive: true, force: true });
  } };
}

test('REST reports the host command sandbox and rejects unsupported mode changes atomically', async () => {
  const f = await fixture();
  try {
    const info = (await f.app.inject({ url: '/api/info' })).json();
    assert.equal(info.demo, true);
    assert.equal(info.configured, true);
    assert.equal(f.service.settings().hasApiKey, false);
    assert.equal(info.sandboxAvailable, sandboxAvailable());
    const { sessionId } = await f.service.createSession({});
    const url = '/api/sessions/' + sessionId + '/permissions';
    const before = (await f.app.inject({ url })).json();
    const response = await f.app.inject({ method: 'PUT', url, payload: {
      mode: 'sandbox-auto', addRule: { tool: 'write_file', effect: 'allow', scope: 'persistent' },
    } });
    const after = (await f.app.inject({ url })).json();
    if (sandboxAvailable()) {
      assert.equal(response.statusCode, 200);
      assert.equal(after.mode, 'sandbox-auto');
      assert.equal(after.persistentRules.length, 1);
    } else {
      assert.equal(response.statusCode, 409);
      assert.equal(response.json().error.code, 'SANDBOX_UNAVAILABLE');
      assert.deepEqual(after, before);
    }
    const edit = await f.app.inject({ method: 'PUT', url, payload: { mode: 'auto-edit' } });
    assert.equal(edit.statusCode, 200);
    assert.equal(edit.json().mode, 'auto-edit');
  } finally { await f.close(); }
});

test('capability REST stays available without a model and reads never launch tools or fall through to DSH', async t => {
  let forwarded = 0;
  let launches = 0;
  const frontend: FrontendTransport = {
    async handleHttp(_request, response) { forwarded += 1; response.end('unexpected frontend route'); },
    attach: () => () => {}, async close() {},
  };
  const f = await fixture(frontend, {
    demo: false,
    providerFactory: () => { throw new Error('reading capabilities must not construct a Provider'); },
    browser: { driverFactory: () => { launches += 1; throw new Error('unexpected browser launch'); } },
    desktop: { helper: { executablePath: '/nonexistent/helmharness-test-helper' } },
  });
  try {
    assert.equal(f.service.info().configured, false);
    const { sessionId } = await f.service.createSession({});
    const projections = t.mock.method(f.service, 'getSession');
    for (const path of ['/api/desktop', '/api/mcp/servers', `/api/sessions/${sessionId}/desktop`,
      `/api/sessions/${sessionId}/browser`, `/api/sessions/${sessionId}/mcp`]) {
      const response = await f.app.inject({ url: path });
      assert.equal(response.statusCode, 200, path + ': ' + response.body);
    }
    assert.equal(f.service.browsers.session(sessionId).controller, null);
    assert.equal(f.service.desktops.sessionView(sessionId)?.connected, false);
    assert.equal(launches, 0);
    assert.equal(forwarded, 0);
    assert.equal(projections.mock.callCount(), 0, 'capability checks must not load message history');
    for (const suffix of ['browser', 'desktop', 'mcp']) {
      assert.equal((await f.app.inject({ url: `/api/sessions/missing/${suffix}` })).statusCode, 404);
    }
    for (const [url, payload] of [
      [`/api/sessions/${sessionId}/browser/actions`, { requestId: 'foreign-browser', action: 'start' }],
      [`/api/sessions/${sessionId}/desktop/control`, { requestId: 'foreign-desktop', action: 'take' }],
      ['/api/mcp/servers', { id: 'foreign', transport: { type: 'stdio', command: 'missing' } }],
    ] as const) {
      const denied = await f.app.inject({ method: 'POST', url, payload, headers: { origin: 'https://foreign.example' } });
      assert.equal(denied.statusCode, 403, url);
    }
    assert.equal(f.service.desktops.state().mode, 'agent');
    assert.equal(launches, 0);
    assert.equal(forwarded, 0);
  } finally { await f.close(); }
});

test('real MCP management REST persists write-only secrets and rejects an untrusted connect before spawning', async () => {
  const f = await fixture();
  try {
    const { sessionId } = await f.service.createSession({});
    const created = await f.app.inject({ method: 'POST', url: '/api/mcp/servers', payload: {
      id: 'local-proof', transport: { type: 'stdio', command: '/nonexistent/untrusted-mcp-helper', env: { FIXTURE_SECRET: 'mcp-secret-never-public' } },
    } });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.body.includes('mcp-secret-never-public'), false);
    const publicView = await f.app.inject({ url: '/api/mcp/servers' });
    assert.equal(publicView.statusCode, 200);
    assert.equal(publicView.body.includes('FIXTURE_SECRET'), true);
    assert.equal(publicView.body.includes('mcp-secret-never-public'), false);
    const connected = await f.app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/mcp/local-proof/connect` });
    assert.equal(connected.statusCode, 409, connected.body);
    assert.equal(connected.json<{ error: { code: string } }>().error.code, 'MCP_TRUST_REQUIRED');
  } finally { await f.close(); }
});

test('HTTP routes validate input, hide saved keys and reject foreign browser origins before mutation', async () => {
  const f = await fixture();
  try {
    const denied = await f.app.inject({ method: 'PUT', url: '/api/settings', headers: { origin: 'https://attacker.example' }, payload: { apiKey: 'must-not-save' } });
    assert.equal(denied.statusCode, 403);
    assert.equal(f.service.settings().hasApiKey, false);
    const saved = await f.app.inject({ method: 'PUT', url: '/api/settings', payload: { apiKey: 'fixture-sensitive-key' } });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.body.includes('fixture-sensitive-key'), false);
    const invalid = await f.app.inject({ method: 'PUT', url: '/api/settings', payload: { provider: { maxOutputTokens: 393217 }, apiKey: 'invalid-sensitive-key' } });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.body.includes('sensitive-key'), false);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/sessions', payload: { cwd: '/no/such/workspace' } })).statusCode, 400);
    assert.equal((await f.app.inject({ url: '/api/sessions/nonexistent' })).statusCode, 404);
  } finally { await f.close(); }
});

test('goal REST validates scope, revisions and local origin without implicitly arming on reads', async () => {
  const f = await fixture();
  try {
    const { sessionId } = await f.service.createSession({});
    const other = await f.service.createSession({});
    const path = '/api/sessions/' + sessionId + '/goal';
    assert.equal((await f.app.inject({ url: '/api/sessions/missing/goal' })).statusCode, 404);
    assert.deepEqual((await f.app.inject({ url: path })).json(), { goal: null, driver: null });
    const seed = GoalStore.open({ dataDir: f.dataDir });
    let goal;
    try { goal = seed.create({ sessionId, objective: 'Verify a result', sourceRequest: 'Continue until verified.', maxRounds: 5 }); }
    finally { seed.close(); }
    const read = await f.app.inject({ url: path });
    assert.equal(read.json().driver.armed, false);
    const payload = { action: 'budget', goalId: goal.goalId, expectedRevision: goal.revision, maxRounds: 7 };
    assert.equal((await f.app.inject({ method: 'POST', url: path + '/control', headers: { origin: 'https://outside.example' }, payload })).statusCode, 403);
    assert.equal((await f.app.inject({ url: path })).json().goal.maxRounds, 5);
    assert.equal((await f.app.inject({ method: 'POST', url: path + '/control', payload: { ...payload, maxRounds: 1001 } })).statusCode, 400);
    const changed = await f.app.inject({ method: 'POST', url: path + '/control', payload });
    assert.equal(changed.statusCode, 200);
    assert.equal(changed.json().goal.maxRounds, 7);
    assert.equal(changed.json().driver.armed, false);
    assert.equal((await f.app.inject({ method: 'POST', url: path + '/control', payload })).statusCode, 409);
    const legacy = { action: 'resume', goalId: goal.goalId };
    for (const attempt of [legacy, { ...legacy, expectedRevision: goal.revision }]) {
      const stale = await f.app.inject({ method: 'POST', url: path + '/control', payload: attempt });
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().error.code, 'GOAL_REVISION_CONFLICT');
      assert.match(stale.json().error.message, /refresh/i);
      assert.deepEqual((await f.app.inject({ url: path })).json(), changed.json());
    }
    for (const expectedRevision of [0, -1, 1.5, '2', null]) {
      const malformed = await f.app.inject({
        method: 'POST', url: path + '/control', payload: { ...legacy, expectedRevision },
      });
      assert.equal(malformed.statusCode, 400);
    }
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/sessions/' + other.sessionId + '/goal/control',
      payload: { action: 'pause', goalId: goal.goalId } })).statusCode, 404);
    const paused = await f.app.inject({ method: 'POST', url: path + '/control', payload: { action: 'pause', goalId: goal.goalId } });
    assert.equal(paused.statusCode, 200);
    assert.equal(paused.json().goal.status, 'paused');
    assert.equal(paused.json().driver.armed, false);
    const stale = await f.app.inject({
      method: 'POST', url: path + '/control', payload: { ...legacy, expectedRevision: changed.json().goal.revision },
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'GOAL_REVISION_CONFLICT');
    assert.deepEqual((await f.app.inject({ url: path })).json(), paused.json());
  } finally { await f.close(); }
});

test('goal REST rejects controls for a cancelled goal without changing its record or driver', async () => {
  const f = await fixture();
  try {
    const { sessionId } = await f.service.createSession({});
    const path = '/api/sessions/' + sessionId + '/goal';
    const { goal } = await f.service.createGoal({ sessionId, objective: 'Check cancellation', maxRounds: 4 });
    assert.ok(goal);
    const { goalId } = goal;
    const url = path + '/control';
    const response = await f.app.inject({ method: 'POST', url, payload: { action: 'cancel', goalId, reason: 'Abandoned' } });
    assert.equal(response.statusCode, 200);
    const cancelled = response.json();
    assert.equal(cancelled.goal.status, 'cancelled');
    assert.equal(cancelled.driver.armed, false);
    for (const payload of [
      { action: 'stop', goalId },
      { action: 'pause', goalId },
      { action: 'cancel', goalId },
      { action: 'resume', goalId },
      { action: 'resume', goalId, expectedRevision: cancelled.goal.revision },
      { action: 'budget', goalId, expectedRevision: cancelled.goal.revision, maxRounds: 7 },
    ]) {
      const denied = await f.app.inject({ method: 'POST', url, payload });
      assert.equal(denied.statusCode, 409);
      assert.equal(denied.json().error.code, 'GOAL_TRANSITION_INVALID');
      assert.deepEqual((await f.app.inject({ url: path })).json(), cancelled);
    }
  } finally { await f.close(); }
});

test('unknown /api/* routes return JSON 404 without falling through to frontend, and authToken guards API routes', async () => {
  let forwarded = 0;
  const frontend: FrontendTransport = {
    async handleHttp(_request, response) {
      forwarded += 1;
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html>ok</html>');
    }, attach: () => () => {}, async close() {},
  };
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-http-auth-'));
  const db = await openHarnessStore({ dataDir: join(directory, '.data') });
  const blobs = new BlobStore(join(directory, '.data'));
  const globalBus = new GlobalEventBus();
  const service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir: join(directory, '.data'), environment: {} }),
    defaultWorkspace: directory,
    dataDir: join(directory, '.data'),
    demo: true,
    providerFactory: createDemoProvider,
  });
  const token = 'test-local-token-123456';
  const app = createHttpServer({ service, frontend, authToken: token, blobs, globalBus });
  try {
    // Health stays open; other API routes reject missing/wrong token with 401
    assert.equal((await app.inject({ url: '/api/health' })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/info' })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/info', headers: { authorization: 'Bearer wrong' } })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/info', headers: { authorization: `Bearer ${token}` } })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/info', headers: { cookie: `hh_auth=${token}` } })).statusCode, 200);

    // Unknown /api/* routes return JSON 404 instead of forwarding to frontend
    const missing = await app.inject({ method: 'POST', url: '/api/nonexistent/route', headers: { authorization: `Bearer ${token}` }, payload: {} });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json<{ error: { code: string } }>().error.code, 'NOT_FOUND');
    assert.equal(forwarded, 0);

    // Same-site mutating request is rejected with 403
    const sameSite = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { authorization: `Bearer ${token}`, 'sec-fetch-site': 'same-site' },
      payload: {},
    });
    assert.equal(sameSite.statusCode, 403);

    // Blob store serves stored image safely with nosniff + sandbox CSP
    const ref = blobs.put(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png');
    const blobRes = await app.inject({ url: ref.url, headers: { authorization: `Bearer ${token}` } });
    assert.equal(blobRes.statusCode, 200);
    assert.equal(blobRes.headers['content-type'], 'image/png');
    assert.equal(blobRes.headers['x-content-type-options'], 'nosniff');
    assert.ok(String(blobRes.headers['content-security-policy']).includes('sandbox'));

    // HTML upload cannot be rendered inline same-origin (XSS blocked)
    const { sessionId } = await service.createSession({});
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/files`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        items: [{
          kind: 'upload',
          name: 'evil.html',
          mimeType: 'text/html',
          dataBase64: Buffer.from('<script>alert(1)</script>').toString('base64'),
        }],
      },
    });
    assert.equal(uploaded.statusCode, 200);
    const fileId = uploaded.json<{ files: Array<{ fileId: string }> }>().files[0]?.fileId;
    assert.ok(fileId);
    const content = await app.inject({
      url: `/api/sessions/${sessionId}/files/${fileId}/content`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(content.statusCode, 200);
    assert.equal(content.headers['content-type'], 'application/octet-stream');
    assert.ok(String(content.headers['content-disposition']).startsWith('attachment;'));
    assert.ok(String(content.headers['content-security-policy']).includes('sandbox'));
    assert.equal(content.headers['x-content-type-options'], 'nosniff');

    // Non-API routes still forward to frontend
    const rootRes = await app.inject({ url: '/' });
    assert.equal(rootRes.statusCode, 200);
    assert.equal(forwarded, 1);
  } finally {
    await app.close();
    await service.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('actual HTTP SSE carries persisted live deltas and terminal state; cursor replay survives reconnect', async () => {
  const f = await fixture();
  const abort = new AbortController();
  try {
    const origin = await f.app.listen({ port: 0, host: '127.0.0.1' });
    const { sessionId } = await f.service.createSession({});
    const stream = await fetch(`${origin}/api/sessions/${sessionId}/stream?after=0`, { signal: abort.signal });
    assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    assert.ok(stream.body);
    const reader = stream.body.getReader();
    const submit = await fetch(`${origin}/api/sessions/${sessionId}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'http-live', text: 'A real socket' }),
    });
    assert.equal(submit.status, 200);
    let text = '';
    while (!text.includes('"status":"completed"')) {
      const next = await reader.read(); assert.equal(next.done, false);
      text += new TextDecoder().decode(next.value);
    }
    assert.ok(text.includes('"type":"assistant.delta"'));
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1]));
    assert.ok(ids.length > 3);
    assert.deepEqual(ids, [...new Set(ids)].sort((a, b) => a - b));
    const projection = await f.service.getSession({ sessionId });
    assert.equal(projection.lastSeq, ids.at(-1));
    const exposed = await f.app.inject({ url: `/api/sessions/${sessionId}` });
    assert.equal(exposed.statusCode, 200);
    const { messageRunIds, messages, lastSeq } = exposed.json<typeof projection>();
    assert.equal(lastSeq, projection.lastSeq);
    assert.ok(messages.length >= 2);
    const runId = (await submit.json() as { run: { runId: string } }).run.runId;
    assert.deepEqual(messageRunIds, messages.map(() => runId));
    assert.ok(messages.every(message => !('runId' in message)));
    abort.abort(); await reader.cancel().catch(() => {});
    const cursor = ids[1]; assert.ok(cursor !== undefined);
    const reconnect = new AbortController();
    const replay = await fetch(`${origin}/api/sessions/${sessionId}/stream?after=0`, {
      signal: reconnect.signal, headers: { 'last-event-id': String(cursor) },
    });
    assert.ok(replay.body);
    const replayReader = replay.body.getReader();
    let history = '';
    while (!history.includes('"status":"completed"')) {
      const next = await replayReader.read(); assert.equal(next.done, false);
      history += new TextDecoder().decode(next.value);
    }
    const replayIds = [...history.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1]));
    assert.deepEqual(replayIds, ids.filter(id => id > cursor));
    reconnect.abort(); await replayReader.cancel().catch(() => {});
  } finally { abort.abort(); await f.close(); }
});
