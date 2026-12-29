import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Provider } from '@helmharness/runtime';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import type { HarnessService, RewindSessionResult } from '../src/service-contract.ts';
import { SettingsStore } from '../src/settings.ts';
import { createDatabaseHandle } from '../src/storage/database.ts';
import { openHarnessStore } from '../src/storage/index.ts';

async function idle(service: HarnessService, sessionId: string) {
  const deadline = Date.now() + 15_000;
  while ((await service.getSession({ sessionId })).activity.kind !== 'idle') {
    assert.ok(Date.now() < deadline, 'controlled run never became idle');
    await delay(5);
  }
}

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'helm-rewind-'));
  const dataDir = join(root, 'service'), workspace = join(root, 'workspace');
  mkdirSync(workspace);
  let calls = 0;
  const provider: Provider = {
    id: 'controlled-rewind',
    async *stream() {
      calls++;
      yield { type: 'content', delta: 'ok' };
      yield { type: 'turn', usage: null, message: {
        role: 'assistant', content: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop',
      } };
    },
  };
  const open = async () => {
    const db = await openHarnessStore({ dataDir });
    const service = createHarnessService({
      store: db.store, settings: new SettingsStore({ dataDir, environment: {} }),
      dataDir, defaultWorkspace: workspace, providerFactory: () => provider, toolAllowlist: [],
      instructions: { userInstructionFiles: [], userSkillDirectories: [] },
      memory: { environment: {}, initialConfig: { enabled: false } },
    });
    const app = createHttpServer({ service });
    return { db, service, app, async close() { await app.close(); await service.close(); db.close(); } };
  };
  let active = await open();
  t.after(async () => {
    await active.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const { sessionId } = await active.service.createSession({});
  return {
    sessionId, get service() { return active.service; }, get db() { return active.db; },
    get calls() { return calls; },
    restart: async () => { await active.close(); active = await open(); },
    branches: () => active.service.listBranches({ sessionId }),
    post: (payload: Record<string, unknown>) => active.app.inject({
      method: 'POST', url: '/api/sessions/' + sessionId + '/rewind', payload,
    }),
    message: (requestId: string) => active.app.inject({
      method: 'POST', url: '/api/sessions/' + sessionId + '/messages',
      payload: { requestId, text: 'private original' },
    }),
    receipt: (source: string, requestId: string) => active.app.inject({
      method: 'GET', url: '/api/sessions/' + source + '/messages/' + encodeURIComponent(requestId),
    }),
  };
}

test('message receipts distinguish a bare reservation from a saved prompt after restart', async t => {
  const f = await fixture(t);
  const sessionId = f.sessionId, requestId = 'lost', runId = 'abandoned';
  await f.db.store.reserveRun({ sessionId, requestId, runId, at: Date.now() });
  await f.restart();
  const before = await f.service.events({ sessionId });
  for (const result of [await f.receipt(sessionId, requestId), await f.message(requestId)]) {
    assert.equal(result.statusCode, 409, result.body);
    assert.equal(result.json().error.code, 'MESSAGE_INCOMPLETE');
    assert.doesNotMatch(result.body, /private original/);
  }
  assert.deepEqual(await f.service.events({ sessionId }), before);
  assert.deepEqual((await f.service.getSession({ sessionId })).messages, []);
  assert.equal((await f.db.store.getRun(runId))?.status, 'interrupted');
  assert.equal(f.calls, 0);
});

test('POST waits for the user message, then reconciles a lost acknowledgement after commit', async t => {
  const f = await fixture(t);
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const append = f.db.store.appendEvent.bind(f.db.store);
  t.mock.method(f.db.store, 'appendEvent', async (event: Parameters<typeof append>[0]) => {
    if (event.type !== 'message.user') return append(event);
    started();
    await gate;
    await append(event);
    throw new Error('lost acknowledgement');
  });
  let acknowledged = false;
  const pending = f.message('held').then(response => { acknowledged = true; return response; });
  try {
    await Promise.race([entered, pending]);
    await delay(0);
    assert.equal(acknowledged, false);
  } finally { release(); }
  const result = await pending;
  assert.equal(result.statusCode, 200, result.body);
  const { runId } = result.json().run;
  await idle(f.service, f.sessionId);
  assert.equal((await f.receipt(f.sessionId, 'held')).json().runId, runId);
  assert.equal((await f.message('held')).json().run.runId, runId);
  assert.equal((await f.service.getSession({ sessionId: f.sessionId })).messages.length, 1);
  assert.equal(f.calls, 0);
});

test('a rejected user write keeps database details out of live events and reopened history', async t => {
  const f = await fixture(t);
  const { sessionId } = f;
  const live: string[] = [];
  const off = f.service.subscribe(note => {
    if (note.kind === 'event') live.push(JSON.stringify(note.record));
  });
  const db = createDatabaseHandle(f.db.filePath);
  try {
    db.exec(`CREATE TRIGGER fail_prompt BEFORE INSERT ON messages WHEN NEW.role = 'user'
      BEGIN SELECT RAISE(ABORT, 'private-marker /secret/folder SELECT token'); END`);
    const failed = await f.message('rejected');
    assert.equal(failed.statusCode, 409, failed.body);
    assert.equal(failed.json().error.code, 'MESSAGE_INCOMPLETE');
    assert.doesNotMatch(failed.body, /private-marker/);
    await idle(f.service, sessionId);
    db.exec('DROP TRIGGER fail_prompt');
  } finally { off(); db.close(); }

  const published = live.join('\n');
  assert.doesNotMatch(published, /private-marker|secret\/folder|SELECT token/);
  assert.match(published, /STORE_FAILURE/);
  assert.match(published, /核对会话记录/);
  await f.restart();
  const events = await f.service.events({ sessionId });
  const failed = events.find(r => r.event.type === 'run.status' && r.event.status === 'failed');
  assert.ok(failed?.event.runId);
  const run = await f.db.store.getRun(failed.event.runId);
  assert.equal(run?.error?.code, 'STORE_FAILURE');
  assert.match(run.error.message, /核对会话记录/);
  assert.doesNotMatch(JSON.stringify({ events, run }), /private-marker|secret\/folder|SELECT token/);
  assert.equal((await f.receipt(sessionId, 'rejected')).statusCode, 409);
  assert.equal(f.calls, 0);
});

test('message receipts reject a failed initial journal write in ordinary and rewind submissions', async t => {
  const f = await fixture(t);
  const db = createDatabaseHandle(f.db.filePath);
  const requestId = 'not-saved';
  try {
    db.exec(`CREATE TRIGGER fail_prompt BEFORE INSERT ON messages WHEN NEW.role = 'user'
      BEGIN SELECT RAISE(ABORT, 'private failure'); END`);
    const failed = await f.message(requestId);
    assert.equal(failed.statusCode, 409, failed.body);
    assert.equal(failed.json().error.code, 'MESSAGE_INCOMPLETE');
    assert.doesNotMatch(failed.body, /private/);
    await idle(f.service, f.sessionId);
    const body = { requestId: 'branch', messageCount: 0, newPrompt: 'private branch prompt' };
    assert.equal((await f.post(body)).statusCode, 409);
    assert.equal(f.db.store.rewindReceipt(f.sessionId, body.requestId)?.admitted, false);
    db.exec('DROP TRIGGER fail_prompt');
    assert.equal((await f.receipt(f.sessionId, requestId)).statusCode, 409);
    assert.equal((await f.message(requestId)).statusCode, 409);
    assert.equal((await f.post(body)).json().error.code, 'REWIND_INCOMPLETE');
    assert.equal(f.calls, 0);
    assert.equal((await f.message('edited')).statusCode, 200);
    await idle(f.service, f.sessionId);
    assert.equal(f.calls, 1);
  } finally { db.close(); }
});

test('message receipt lookup is read-only, scoped to the owning session and survives restart', async t => {
  const f = await fixture(t);
  const requestId = 'same';
  const source = f.sessionId;
  const { session: child } = await f.service.rewindSession({ sessionId: source, requestId, messageCount: 0 });
  const first = await f.service.submit({ sessionId: source, requestId, text: 'private fixture' });
  await idle(f.service, source);
  const before = await f.service.events({ sessionId: source });
  await f.restart();
  const found = await f.receipt(source, requestId);
  assert.equal(found.statusCode, 200);
  assert.equal(found.headers['cache-control'], 'no-store');
  assert.deepEqual(found.json(), { sessionId: source, requestId, runId: first.run.runId });
  const missing = await f.receipt(child.sessionId, requestId);
  assert.deepEqual(missing.json(), { sessionId: child.sessionId, requestId, runId: null });
  assert.equal((await f.receipt('missing', requestId)).statusCode, 404);
  assert.deepEqual(await f.service.events({ sessionId: source }), before);
  assert.equal(f.calls, 1);
  const second = await f.service.submit({ sessionId: child.sessionId, requestId, text: 'other' });
  await idle(f.service, child.sessionId);
  assert.notEqual(first.run.runId, second.run.runId);
  assert.equal((await f.receipt(child.sessionId, requestId)).json().runId, second.run.runId);
  assert.equal((await f.receipt(source, requestId)).json().runId, first.run.runId);
  assert.equal(f.calls, 2);
});

test('concurrent rewind retries share one branch and run, including after a lost response and restart', async t => {
  const f = await fixture(t);
  const body = { requestId: 'edit', messageCount: 0, expectedLastSeq: 0, newPrompt: 'corrected text', title: 'edit' };
  const results = await Promise.all([f.post(body), f.post(body)]);
  for (const r of results) assert.equal(r.statusCode, 200, r.body);
  const { session, run } = results[0].json<RewindSessionResult>();
  assert.ok(run);
  assert.equal(run.requestId, body.requestId);
  const second = results[1].json<RewindSessionResult>();
  assert.equal(second.session.sessionId, session.sessionId);
  assert.equal(second.run?.runId, run.runId);
  await idle(f.service, session.sessionId);
  assert.equal(f.calls, 1);
  assert.equal((await f.branches()).length, 2);

  await f.service.submit({ sessionId: f.sessionId, requestId: 'advance', text: 'another prompt' });
  await idle(f.service, f.sessionId);
  await f.restart();
  const previous = await f.post(body);
  assert.equal(previous.statusCode, 200, previous.body);
  assert.equal(previous.json<RewindSessionResult>().run?.runId, run.runId);
  assert.equal(previous.json<RewindSessionResult>().run?.status, 'completed');
  const stale = await f.post({ ...body, requestId: 'different' });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error.code, 'CHECKPOINT_HISTORY_CHANGED');
  for (const changes of [
    { newPrompt: 'altered' }, { messageCount: 1 }, { title: 'different' },
    { expectedLastSeq: 1 }, { skills: ['new'] }, { attachments: ['new'] },
  ]) {
    const conflict = await f.post({ ...body, ...changes });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().error.code, 'REWIND_REQUEST_CONFLICT');
    assert.ok(!conflict.body.includes(body.newPrompt));
  }
  assert.equal(f.calls, 2);
  assert.equal((await f.branches()).length, 2);

  await f.service.deleteSession({ sessionId: session.sessionId });
  await f.restart();
  const removed = await f.post(body);
  assert.equal(removed.statusCode, 409);
  assert.equal(removed.json().error.code, 'REWIND_BRANCH_REMOVED');
  assert.equal((await f.branches()).length, 1);
  assert.equal(f.calls, 2);
});

test('a rejected second stage cannot dispatch or claim another prompt on retry', async t => {
  const f = await fixture(t);
  const body = { requestId: 'retry', messageCount: 0, newPrompt: 'corrected', skills: ['unavailable'] };
  const refused = await f.post(body);
  assert.equal(refused.statusCode, 400, refused.body);
  assert.equal(refused.json().error.code, 'SKILL_ACTIVATE_FAILED');
  const child = (await f.branches()).find(b => b.sessionId !== f.sessionId);
  assert.ok(child);
  assert.equal(f.calls, 0);
  await f.service.submit({ sessionId: child.sessionId, requestId: body.requestId, text: 'unrelated ordinary prompt' });
  await idle(f.service, child.sessionId);
  await f.restart();
  const retry = await f.post(body);
  assert.equal(retry.statusCode, 409);
  assert.equal(retry.json().error.code, 'REWIND_INCOMPLETE');
  assert.ok(retry.json().error.message.includes(child.sessionId));
  assert.equal((await f.branches()).length, 2);
  assert.equal(f.calls, 1);
});

test('the branch and receipt commit together and a late acknowledgement failure never resends', async t => {
  const f = await fixture(t);
  const body = { requestId: 'failure', messageCount: 0, newPrompt: 'only once' };
  const db = createDatabaseHandle(f.db.filePath);
  try {
    db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON rewind_receipts BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    const rejected = await f.post(body);
    assert.equal(rejected.statusCode, 500);
    assert.equal((await f.branches()).length, 1);
    assert.equal(f.calls, 0);
    db.exec("DROP TRIGGER fail_insert; CREATE TRIGGER fail_ack BEFORE UPDATE ON rewind_receipts BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    const unknown = await f.post(body);
    assert.equal(unknown.statusCode, 409);
    assert.equal(unknown.json().error.code, 'REWIND_INCOMPLETE');
    const child = (await f.branches()).find(b => b.sessionId !== f.sessionId);
    assert.ok(child);
    await idle(f.service, child.sessionId);
    assert.equal(f.calls, 1);
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM rewind_receipts').all()).includes(body.newPrompt));
    db.exec('DROP TRIGGER fail_ack');
  } finally { db.close(); }
  await f.restart();
  const retry = await f.post(body);
  assert.equal(retry.statusCode, 409);
  assert.equal(retry.json().error.code, 'REWIND_INCOMPLETE');
  assert.equal(f.calls, 1);
  assert.equal((await f.branches()).length, 2);
});

test('a different client using the same request id in the new branch cannot supply the rewind acknowledgement', async t => {
  const f = await fixture(t);
  const body = { requestId: 'shared-id', messageCount: 0, newPrompt: 'corrected' };
  let intervening: Promise<unknown> | undefined;
  const off = f.service.subscribe(event => {
    if (event.kind === 'session-created') {
      intervening = f.service.submit({ sessionId: event.session.sessionId, requestId: body.requestId, text: 'unrelated' });
    }
  });
  const result = await f.post(body);
  off();
  assert.ok(intervening);
  await intervening;
  assert.equal(result.statusCode, 409);
  assert.equal(result.json().error.code, 'REWIND_INCOMPLETE');
  const child = (await f.branches()).find(b => b.sessionId !== f.sessionId);
  assert.ok(child);
  await idle(f.service, child.sessionId);
  assert.equal((await f.post(body)).json().error.code, 'REWIND_INCOMPLETE');
  assert.equal(f.calls, 1);
});

test('branch-only receipts are scoped to their source and old clients can still request separate forks', async t => {
  const f = await fixture(t);
  const body = { requestId: 'fork', messageCount: 0 };
  const a = await f.post(body), b = await f.post(body);
  assert.equal(a.statusCode, 200);
  assert.deepEqual(a.json(), b.json());
  assert.equal(a.json().run, undefined);
  const other = await f.service.rewindSession({ sessionId: a.json().session.sessionId, ...body });
  assert.notEqual(other.session.sessionId, a.json().session.sessionId);
  const c = await f.post({ messageCount: 0 });
  const d = await f.post({ messageCount: 0 });
  assert.equal(c.statusCode, 200);
  assert.equal(d.statusCode, 200);
  assert.notEqual(c.json().session.sessionId, d.json().session.sessionId);
  assert.equal(f.calls, 0);
  await f.service.deleteSession({ sessionId: f.sessionId });
  assert.equal(f.db.store.rewindReceipt(f.sessionId, body.requestId), null);
});
