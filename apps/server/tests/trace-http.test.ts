import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TraceBundle, TraceOverview, TracePage } from '@helmharness/contracts';
import { createDeepSeekProvider, type Provider } from '@helmharness/runtime';
import { FileArtifactManager } from '../src/files/manager.ts';
import { QuestionManager } from '../src/questions/manager.ts';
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
}>, hits: () => number, mode: (name: string) => void, app: ReturnType<typeof createHttpServer>) => Promise<void>, enabled = true) {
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
      }), () => hits, name => { mode = name; }, app);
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
    assert.equal((await request(prefix + '/events?step=-1')).statusCode, 400);
    assert.equal((await request(prefix + '/events?section=unknown')).statusCode, 400);
    assert.equal((await request(prefix + '/export?section=action')).statusCode, 400);
    assert.equal((await request(prefix + '/export?after=-1')).statusCode, 400);
    assert.equal((await request(prefix + '/export?after=0', false)).statusCode, 401);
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
      assert.ok((body.overview.eventBytes ?? 0) > 0);
      const rangeUrl = prefix + '/export?runId=' + run.runId + '&through=' + view.through;
      const initial = (await request(rangeUrl + '&after=0')).json() as TraceBundle;
      assert.deepEqual(initial.manifest.range, { after: 0, target: view.through, next: null });
      assert.deepEqual(initial.events, body.events);
      const after = body.events.find(r => r.kind === 'model.requested')!.traceSeq;
      const tail = (await request(rangeUrl + '&after=' + after)).json() as TraceBundle;
      assert.ok(tail.overview.gaps.includes('window'));
      assert.equal(tail.overview.coverage, 'partial');
      assert.equal(tail.overview.overall.modelCalls, 0);
      assert.deepEqual(tail.events, body.events.filter(r => r.traceSeq > after));
      assert.equal(body.events.filter(e => e.kind === 'request.duplicate').length, 1);
      assert.equal(body.events.filter(e => e.kind === 'tool.executing').length, 0);
      const last = body.events.find(e => e.kind === 'provider.finished');
      assert.equal(last?.fields['issue'], issue);
      assert.equal(last?.fields['status'], 200);
      const filtered = (await request(prefix + '/events?runId=' + run.runId + '&section=model&step=0')).json() as TracePage;
      assert.ok(filtered.events.length > 2);
      assert.ok(filtered.events.every(x => x.runId === run.runId && x.step === 0 && x.kind !== 'journal.link'));
      assert.equal(filtered.events.at(-1)?.eventId, last?.eventId);
      assert.deepEqual(((await request(prefix + '/events?step=100')).json() as TracePage).events, []);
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
    assert.equal(legacy.totals.providerReportedCalls, 2);
    assert.equal(legacy.totals.estimatedOnlyCalls, 2);
    assert.equal(legacy.totals.providerTotalTokens, 246);
    assert.equal(legacy.totals.providerCachedPromptTokens, 28);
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

test('revisions, prompt resolution, attachments and a fork stay distinct from locally executed requests', async () => {
  await testService(async (service, _request, hits, _mode, app) => {
    const { sessionId } = await service.createSession({ title: 'test' });
    const { goal } = await service.createGoal({ sessionId, objective: sensitive, maxRounds: 3, arm: false });
    assert.ok(goal);
    await service.controlGoal({ sessionId, goalId: goal.goalId, action: 'budget',
      expectedRevision: goal.revision, maxRounds: 4 });
    await service.controlGoal({ sessionId, goalId: goal.goalId, action: 'cancel', reason: sensitive });
    await service.updatePermissions({ sessionId, mode: 'plan' });
    const mgr = service.questions;
    assert.ok(mgr instanceof QuestionManager);
    for (const action of ['dismiss', 'answer', 'cancelled'] as const) {
      const abort = new AbortController();
      const asked = mgr.ask({ sessionId, runId: randomUUID(), toolCallId: randomUUID(), signal: abort.signal,
        questions: [{ id: 'a', question: sensitive, allowCustom: true, options: [], multiSelect: false }] });
      if (action === 'cancelled') {
        abort.abort();
        await assert.rejects(asked);
      } else {
        mgr.resolve(mgr.listPending(sessionId)[0]!.questionId, action === 'dismiss'
          ? { action, note: sensitive } : { action, answers: [{ id: 'a', selected: [], customText: sensitive }] });
        await asked;
      }
    }
    const requestId = randomUUID();
    const rejected = await app.inject({ method: 'POST', headers, url: '/api/sessions/' + sessionId + '/messages',
      payload: { requestId, text: sensitive, attachments: [randomUUID()] } });
    assert.equal(rejected.statusCode, 409);
    assert.equal(rejected.json().error.code, 'ATTACHMENT_UNAVAILABLE');
    assert.ok(!rejected.body.includes(sensitive));
    assert.equal(hits(), 0);
    assert.equal((await service.getSession({ sessionId })).messages.length, 0);
    await service.submit({ sessionId, requestId, text: sensitive });
    await idle(service, sessionId);
    const report = await service.exportTrace({ sessionId });
    assert.equal(report.overview.dropped, 0);
    const controls = report.events.filter(row => row.kind === 'control.changed').map(row => row.fields);
    assert.deepEqual(controls.filter(v => v['control'] === 'goal').map(v => v['limit']), [3, 4, 4]);
    assert.equal(controls.find(v => v['control'] === 'permission')?.['mode'], 'plan');
    assert.deepEqual(controls.filter(v => v['control'] === 'question' && v['stage'] === 'resolved')
      .map(v => v['action']), ['dismiss', 'answer', 'cancelled']);
    const submissions = controls.filter(v => v['control'] === 'submit');
    assert.deepEqual(submissions.map(v => v['stage']), ['rejected', 'received']);
    assert.match(JSON.stringify(submissions[0]), /"included":false/);
    assert.ok(!JSON.stringify(report).includes(sensitive));
    const fork = await service.forkSession({ sessionId, title: 'copy' });
    const copy = await service.getObservability({ sessionId: fork.sessionId });
    assert.equal(copy.runs[0]?.inherited, true);
    assert.equal(copy.runs[0]?.modelCalls.length, 1);
    assert.equal(copy.runs[0]?.totals.modelCalls, 0);
    assert.equal(copy.totals.modelCalls, 0);
    assert.equal(copy.diagnostics?.overall.dispatches, 0);
    assert.equal(hits(), 1);
  });
});

test('a foreign or removed file cannot silently downgrade a message, steer or create an empty branch', async () => {
  await testService(async (service, _request, hits, _mode, app) => {
    const { sessionId, cwd } = await service.createSession({});
    const other = await service.createSession({});
    const upload = async (owner: string, name: string) => (await service.files.uploadFiles({
      sessionId: owner, cwd, items: [{ kind: 'upload', name, dataBase64: Buffer.from('test').toString('base64') }],
    }))[0]!.fileId;
    const own = await upload(sessionId, 'local.txt');
    const foreign = await upload(other.sessionId, 'foreign.txt');
    const stale = await upload(sessionId, 'removed.txt');
    assert.equal(service.files.deleteFile(sessionId, stale), true);
    const post = (endpoint: string, payload: object) => app.inject({
      method: 'POST', headers, url: '/api/sessions/' + sessionId + '/' + endpoint, payload,
    });
    for (const missing of [foreign, stale]) {
      const response = await post('messages', { text: 'one or both', requestId: randomUUID(), attachments: [own, missing] });
      assert.equal(response.statusCode, 409);
      assert.equal(response.json().error.code, 'ATTACHMENT_UNAVAILABLE');
      assert.ok(!response.body.includes(missing));
    }
    // An earlier non-image can disappear while a later image is streaming.
    const previous = await upload(sessionId, 'before.txt');
    const image = await upload(sessionId, 'sample.png');
    const manager = service.files;
    assert.ok(manager instanceof FileArtifactManager);
    const original = manager.readAttachment;
    let removed = false;
    manager.readAttachment = async (...args) => {
      const bytes = await original.call(manager, ...args);
      removed = manager.deleteFile(sessionId, previous);
      return bytes;
    };
    try {
      const changed = await post('messages', { text: 'both', requestId: randomUUID(), attachments: [previous, image] });
      assert.ok(removed);
      assert.equal(changed.statusCode, 409);
      assert.equal(changed.json().error.code, 'ATTACHMENT_UNAVAILABLE');
    } finally { manager.readAttachment = original; }

    const steer = await post('steer', { text: 'adjust', runId: 'stale', requestId: randomUUID(), attachments: [own] });
    assert.equal(steer.statusCode, 400);
    const branch = await post('rewind', { messageCount: 0, newPrompt: 'resend', attachments: [own] });
    assert.equal(branch.statusCode, 409);
    assert.equal(branch.json().error.code, 'ATTACHMENT_UNAVAILABLE');
    assert.equal((await service.listSessions()).length, 2);
    assert.equal((await service.getSession({ sessionId })).messages.length, 0);
    assert.equal(hits(), 0);

    const accepted = await post('messages', { text: 'attached', requestId: randomUUID(), attachments: [own] });
    assert.equal(accepted.statusCode, 200);
    await idle(service, sessionId);
    const first = (await service.getSession({ sessionId })).messages[0];
    assert.ok(first?.role === 'user' && first.content.includes(own));
    assert.ok(!first.content.includes(foreign) && !first.content.includes(stale));
    const staleBranch = await post('rewind', { messageCount: 0, newPrompt: 'late edit', expectedLastSeq: 0 });
    assert.equal(staleBranch.statusCode, 409);
    assert.equal(staleBranch.json().error.code, 'CHECKPOINT_HISTORY_CHANGED');
    assert.equal((await post('rewind', { messageCount: 0, expectedLastSeq: -1 })).statusCode, 400);
    assert.equal((await service.listSessions()).length, 2);
    assert.equal(hits(), 1);
  });
});

test('malformed question replies stay pending across HTTP, one valid partial reply settles them once', async () => {
  await testService(async (service, _request, _hits, _mode, app) => {
    const { sessionId } = await service.createSession({});
    const manager = service.questions;
    assert.ok(manager instanceof QuestionManager);
    const field = { question: sensitive, options: [], multiSelect: false, allowCustom: true };
    const answer = manager.ask({ sessionId, runId: randomUUID(), toolCallId: randomUUID(),
      signal: new AbortController().signal, questions: [{ ...field, id: 'a' }, { ...field, id: 'b' }] });
    const id = manager.listPending(sessionId)[0]!.questionId;
    const post = (key: string) => app.inject({ method: 'POST', headers, url: '/api/questions/' + id,
      payload: { action: 'answer', answers: [{ id: key, selected: [], customText: sensitive }, { id: 'b', selected: [] }] } });
    const wrong = await post('other');
    assert.equal(wrong.statusCode, 400);
    assert.equal(wrong.json().error.code, 'QUESTION_INVALID_RESPONSE');
    assert.ok(!wrong.body.includes(sensitive));
    assert.equal(manager.listPending(sessionId)[0]?.questionId, id);
    assert.equal((await post('a')).statusCode, 200);
    assert.equal((await answer).action, 'answer');
    assert.equal((await post('a')).statusCode, 409);
    const trace = await service.exportTrace({ sessionId });
    const rows = trace.events.map(r => r.fields).filter(f => f['control'] === 'question');
    assert.deepEqual(rows.map(f => f['stage']), ['asked', 'rejected', 'resolved']);
    assert.equal(rows[1]!['reason'], 'unknown_item');
    assert.equal(rows[2]!['answers'], 2);
    assert.equal(rows[2]!['filled'], 1);
    assert.ok(!JSON.stringify(trace).includes(sensitive));
  });
});

test('a clean restart exposes stable journal anchors around a duplicate with no new work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'helm-reopen-'));
  const dataDir = join(root, 'state'), workspace = join(root, 'workspace');
  mkdirSync(workspace);
  let hits = 0;
  const sessionId = randomUUID();
  const submit = { sessionId, requestId: randomUUID(), text: 'same request' };
  try {
    for (const second of [false, true]) {
      const db = await openHarnessStore({ dataDir });
      const service = createHarnessService({ dataDir, defaultWorkspace: workspace, store: db.store,
        providerFactory: () => createDeepSeekProvider({ apiKey: sensitive, baseURL: 'https://example.invalid',
          fetch: async () => { hits++; return stream('stop'); } }),
        settings: new SettingsStore({ dataDir, environment: {} }), toolAllowlist: [],
        memory: { initialConfig: { enabled: false }, environment: {}, modelFactory: () => null },
      });
      try {
        if (!second) await service.createSession({ sessionId, title: 'first' });
        assert.equal((await service.submit(submit)).duplicate, second);
        await idle(service, sessionId);
        if (!second) continue;
        const bundle = await service.exportTrace({ sessionId });
        assert.deepEqual(bundle.overview.gaps, []);
        const anchors = bundle.events.filter(r => r.fields['control'] === 'runtime');
        assert.deepEqual(anchors.map(a => a.fields['stage']), ['open', 'closed', 'open', 'duplicate']);
        assert.notEqual(anchors[1]!.processInstanceId, anchors[2]!.processInstanceId);
        for (const field of ['cursor', 'lastPosition', 'checkpoint']) {
          assert.equal(new Set(anchors.slice(1).map(r => r.fields[field])).size, 1);
        }
        assert.ok(Number(anchors[1]!.fields['cursor']) > 0);
        assert.equal(hits, 1);
      } finally { await service.close(); db.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
});

test('SSE cursors are scoped per connection and socket writes never imply client acknowledgement', async () => {
  await testService(async (service, _request, hits, _mode, app) => {
    const { sessionId } = await service.createSession({ title: 'test' });
    await service.submit({ sessionId, requestId: randomUUID(), text: 'test' });
    await idle(service, sessionId);
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    for (const after of [0, 1]) {
      const response = await fetch(address + '/api/sessions/' + sessionId + '/stream?after=0', {
        headers: { authorization: headers.authorization, 'last-event-id': String(after) },
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      try {
        const { value } = await reader.read();
        assert.match(new TextDecoder().decode(value), new RegExp('^id: ' + String(after + 1) + '\\n'));
      } finally { await reader.cancel(); }
      const end = Date.now() + 3000;
      for (;;) {
        const { events } = await service.exportTrace({ sessionId });
        const row = events.find(r => r.fields['control'] === 'sse' && r.fields['after'] === after && r.fields['stage'] === 'closed');
        if (row) {
          assert.equal(row.fields['clientAck'], 'unknown');
          assert.ok(Number(row.fields['lastWritten']) > after);
          assert.ok(events.some(r => r.fields['connection'] === row.fields['connection'] && r.fields['stage'] === 'opened'));
          break;
        }
        assert.ok(Date.now() < end);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    assert.equal(hits(), 1);
  });
});
