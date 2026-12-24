import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TraceBundle, TraceOverview, TracePage } from '@helmharness/contracts';
import { createDeepSeekProvider, type Provider } from '@helmharness/runtime';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import type { HarnessService } from '../src/service-contract.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';

const headers = { host: '127.0.0.1:4317', authorization: 'Bearer test-access-token' };
const sensitive = 'PRIVATE-TEST-f83ED0k';
const bill = { prompt_tokens: 100, completion_tokens: 23, total_tokens: 123,
  prompt_cache_hit_tokens: 14, completion_tokens_details: { reasoning_tokens: 6 } };
function stream(mode: string) {
  const piece = (delta: unknown, finish_reason: string | null = null) => ({
    id: 'x', choices: [{ index: 0, delta, finish_reason }],
  });
  const parts = [piece({ reasoning_content: sensitive }), mode === 'partial'
    ? piece({ tool_calls: [{ index: 0, id: 'call-' + sensitive, type: 'function',
      function: { name: 'write_file', arguments: '{"path":"' + sensitive } }] }) : piece({ content: 'answer' })];
  if (mode !== 'no-finish') parts.push(piece({}, mode === 'partial' || mode === 'length' ? 'length' : 'stop'));
  const data: unknown[] = [...parts];
  if (mode !== 'missing') data.push({ choices: [], usage: bill });
  if (mode === 'conflicting') data.push({ choices: [], usage: { ...bill, completion_tokens: 24, total_tokens: 124 } });
  return new Response([...data.map(row => 'data: ' + JSON.stringify(row)), 'data: [DONE]', ''].join('\n\n'), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function idle(service: HarnessService, sessionId: string) {
  for (let i = 0; i < 400; i++) {
    if ((await service.getSession({ sessionId })).activity.kind === 'idle') return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('run did not become idle');
}

async function testService(work: (s: HarnessService, request: (url: string, auth?: boolean) => Promise<{
  statusCode: number; json(): unknown; headers: Record<string, unknown>;
}>, hits: () => number, mode: (name: string) => void) => Promise<void>, enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'helm-ledger-'));
  const workspace = join(dir, 'workspace');
  const dataDir = join(dir, 'state');
  mkdirSync(workspace);
  let hits = 0;
  let mode = 'stop';
  const adapter: Provider = createDeepSeekProvider({
    apiKey: sensitive, baseURL: 'https://example.invalid/', maxRetries: 0, fetch: async () => { hits++; return stream(mode); },
  });
  const db = await openHarnessStore({ dataDir });
  try {
    const service = createHarnessService({
      store: db.store, settings: new SettingsStore({ dataDir, environment: {} }), dataDir,
      defaultWorkspace: workspace, providerFactory: () => adapter, runtimeConfig: { maxProviderRetries: 0 },
      memory: { environment: {}, initialConfig: { enabled: false }, modelFactory: () => null },
      toolAllowlist: ['read_file', 'write_file'], trace: { enabled },
    });
    const app = createHttpServer({ service, authToken: 'test-access-token' });
    try {
      await work(service, (url, auth = true) => app.inject({
        method: 'GET', url, headers: auth ? headers : { host: headers.host },
      }), () => hits, name => { mode = name; });
    } finally { await app.close(); await service.close(); }
  } finally { db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

test('session and run reads expose incomplete streams, no raw values, no duplicate settlement', async () => {
  await testService(async (service, request, hits, setMode) => {
    const { sessionId } = await service.createSession({ title: 'test' });
    const prefix = '/api/sessions/' + sessionId + '/trace';
    assert.equal((await request(prefix, false)).statusCode, 401);
    assert.equal((await request(prefix + '/export', false)).statusCode, 401);
    assert.equal((await request(prefix + '/events?limit=5000')).statusCode, 400);
    assert.equal((await request(prefix + '/events?after=-1')).statusCode, 400);
    assert.equal((await request(prefix + '/events?raw=1')).statusCode, 400);
    const other = await service.createSession({ title: 'sibling' });
    let calls = 0;
    for (const [testCase, state, status, issue] of [
      ['stop', 'settled', 'completed', null],
      ['length', 'settled', 'failed', null],
      ['partial', 'provisional', 'failed', 'incomplete_arguments'],
      ['no-finish', 'provisional', 'failed', 'no_finish'],
      ['conflicting', 'conflicting', 'completed', null],
      ['missing', 'missing', 'completed', null],
    ] as const) {
      setMode(testCase);
      const input = { sessionId, requestId: randomUUID(), text: 'test ' + sensitive };
      const { run } = await service.submit(input);
      await idle(service, sessionId);
      assert.equal((await service.submit(input)).duplicate, true);
      assert.equal(hits(), ++calls);
      const runResponse = await request(prefix + '/runs/' + run.runId);
      assert.equal(runResponse.statusCode, 200);
      const view = runResponse.json() as TraceOverview;
      assert.equal(view.runId, run.runId);
      assert.equal(view.overall.modelCalls, 1);
      assert.equal(view.overall.attempts, 1);
      assert.equal(view.overall.dispatches, 1);
      assert.equal(view.overall.terminals, Number(issue === null));
      assert.equal(view.overall[state], 1);
      assert.equal(view.overall.totalTokens, state === 'settled' ? 123 : 0);
      assert.equal(view.overall.provisionalTokens, state === 'provisional' ? 123 : 0);
      assert.deepEqual(view.gaps, []);
      const result = await request(prefix + '/export?runId=' + run.runId);
      assert.equal(result.headers['cache-control'], 'no-store');
      const { manifest, ...body } = result.json() as TraceBundle;
      assert.equal(manifest.sha256, createHash('sha256').update(JSON.stringify(body)).digest('hex'));
      assert.ok(!JSON.stringify(body).includes(sensitive));
      assert.equal(body.overview.overall[state], 1);
      assert.equal(body.events.filter(e => e.kind === 'request.duplicate').length, 1);
      assert.equal(body.events.filter(e => e.kind === 'tool.executing').length, 0);
      const last = body.events.find(e => e.kind === 'provider.finished');
      assert.equal(last?.fields['issue'], issue);
      assert.equal(last?.fields['status'], 200);
      assert.equal(body.events.filter(e => e.fields['type'] === 'message.assistant').length, Number(issue === null));
      assert.equal(body.events.findLast(e => e.fields['type'] === 'run.status')?.fields['status'], status);
      assert.equal((await request('/api/sessions/' + other.sessionId + '/trace/runs/' + run.runId)).statusCode, 404);
    }
    const summary = (await request(prefix)).json() as TraceOverview;
    assert.equal(summary.overall.totalTokens, 246);
    assert.equal(summary.overall.provisionalTokens, 246);
    assert.equal(summary.overall.cachedPromptTokens, 28);
    assert.equal(summary.overall.pending, 0);
    const top = (await request(prefix + '/events?limit=1')).json() as TracePage;
    assert.equal(top.events.length, 1);
    assert.ok(top.next);
    const tail = (await request(prefix + '/events?limit=200&through=' + top.through + '&after=' + top.next)).json() as TracePage;
    assert.equal(tail.events.length + 1, summary.rows);
    const legacy = await service.getObservability({ sessionId });
    assert.equal(legacy.diagnostics?.overall.attempts, 6);
    assert.equal(legacy.totals.modelCalls, 4);
    assert.equal(hits(), 6);
    assert.equal((await request('/api/diagnostics/background', false)).statusCode, 401);
    assert.equal((await request('/api/diagnostics/background')).statusCode, 200);
  });
});

test('disable diagnostics without changing invocation or the existing task history', async () => {
  await testService(async (service, _request, hits) => {
    const session = await service.createSession({ title: 'test' });
    const { sessionId } = session;
    await service.submit({ sessionId, requestId: randomUUID(), text: 'hello' });
    await idle(service, sessionId);
    assert.equal(hits(), 1);
    const report = await service.exportTrace({ sessionId });
    assert.equal(report.events.length, 0);
    assert.deepEqual(report.overview.gaps, ['disabled']);
    assert.equal((await service.getObservability({ sessionId })).totals.modelCalls, 1);
  }, false);
});
