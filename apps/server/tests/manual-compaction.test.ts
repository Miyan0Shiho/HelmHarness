import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime, ProviderError, type Provider } from '@helmharness/runtime';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { createDatabaseHandle } from '../src/storage/database.ts';
import { openHarnessStore } from '../src/storage/index.ts';

function temporaryWorkspace(t: TestContext) {
  const workspace = mkdtempSync(join(tmpdir(), 'helm-manual-compaction-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 4 }));
  return workspace;
}

async function open(workspace: string, provider: Provider) {
  const dataDir = join(workspace, '.data');
  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: db.store, settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir, defaultWorkspace: workspace, providerFactory: () => provider,
    instructions: { userInstructionFiles: [], userSkillDirectories: [] }, toolAllowlist: [],
    runtimeConfig: { maxProviderRetries: 0, compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 0 } },
  });
  const app = createHttpServer({ service });
  const compact = async (sessionId: string, requestId: string) => {
    const response = await app.inject({
      method: 'POST', url: '/api/sessions/' + sessionId + '/compact', payload: { requestId },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ compactionId: string; duplicate?: true }>();
  };
  const idle = async (sessionId: string) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const view = await service.getSession({ sessionId });
      if (view.activity.kind === 'idle') return view;
      assert.ok(Date.now() < deadline, 'compaction did not settle');
      await delay(5);
    }
  };
  return { db, service, app, compact, idle, async close() {
    try { await app.close(); await service.close(); }
    finally { db.close(); }
  } };
}

test('replaying a lost manual response cannot dispatch again or steal a newer stop target across restart', async t => {
  const workspace = temporaryWorkspace(t);
  let calls = 0;
  const provider: Provider = {
    id: 'controlled-manual',
    async *stream(_request, { signal }) {
      calls++;
      if (calls === 2) throw new ProviderError('provider_network', 'No response', {
        details: { providerOutcome: 'unknown' },
      });
      if (calls === 3) {
        await delay(60_000, undefined, { signal });
        return;
      }
      yield { type: 'turn', usage: null, message: {
        role: 'assistant', reasoning: '', content: calls === 1 ? 'Original context. '.repeat(300) : 'Summary.',
        toolCalls: [], finishReason: 'stop',
      } };
    },
  };
  const first = await open(workspace, provider);
  const sessionId = 'target';
  let failedId: string;
  let cancelledId: string;
  let cursor: number;
  try {
    await first.service.createSession({ sessionId });
    await first.service.submit({ sessionId, requestId: 'same', text: 'Remember these notes.' });
    await first.idle(sessionId);
    const failure = await first.compact(sessionId, 'same');
    failedId = failure.compactionId;
    assert.ok(failedId);
    await first.idle(sessionId);
    const terminal = (await first.service.events({ sessionId })).at(-1)!.event;
    assert.ok(terminal.type === 'compaction.failed');
    assert.equal(terminal.error.details?.['providerOutcome'], 'unknown');
    const requests = await Promise.all([first.compact(sessionId, 'second'), first.compact(sessionId, 'second')]);
    const active = requests.find(x => !x.duplicate)!;
    assert.ok(active);
    cancelledId = active.compactionId;
    assert.deepEqual(requests.find(x => x.duplicate), { compactionId: cancelledId, duplicate: true });
    const deadline = Date.now() + 10_000;
    while (calls < 3 && Date.now() < deadline) await delay(5);
    assert.equal(calls, 3, 'the second request must really be waiting on the provider');
    const target = { kind: 'compaction', compactionId: cancelledId };
    assert.deepEqual((await first.service.getSession({ sessionId })).activity, target);
    assert.deepEqual(await first.compact(sessionId, 'same'), { compactionId: failedId, duplicate: true });
    assert.deepEqual((await first.service.getSession({ sessionId })).activity, target);
    assert.equal((await first.app.inject({
      method: 'POST', url: '/api/sessions/' + sessionId + '/cancel', payload: { target },
    })).statusCode, 200);
    cursor = (await first.idle(sessionId)).lastSeq;
    assert.equal(calls, 3);
  } finally { await first.close(); }

  const second = await open(workspace, provider);
  try {
    for (const [requestId, compactionId] of [['same', failedId], ['second', cancelledId]] as const) {
      const replay = await second.compact(sessionId, requestId);
      assert.deepEqual(replay, { compactionId, duplicate: true });
    }
    assert.equal((await second.idle(sessionId)).lastSeq, cursor);
    assert.equal(calls, 3);
    const next = await second.compact(sessionId, 'explicit-new-request');
    assert.notEqual(next.compactionId, failedId);
    const result = await second.idle(sessionId);
    assert.equal(result.checkpoint?.summary, 'Summary.');
    assert.equal(calls, 4);
  } finally { await second.close(); }
});

test('manual compaction recovery preserves both a reservation and an unacknowledged dispatch without replay', async t => {
  const workspace = temporaryWorkspace(t);
  const dataDir = join(workspace, '.data');
  const original = await openHarnessStore({ dataDir });
  const ids = ['reserved', 'dispatched'];
  try {
    for (const sessionId of ids) {
      await original.store.createSession({ sessionId, cwd: workspace });
      assert.deepEqual(await original.store.reserveCompaction({
        sessionId, requestId: 'manual', compactionId: sessionId, at: 1,
      }), { kind: 'created' });
      assert.deepEqual(await original.store.reserveCompaction({
        sessionId, requestId: 'manual', compactionId: 'other', at: 2,
      }), { kind: 'busy', compactionId: sessionId });
      assert.deepEqual(await original.store.reserveCompaction({
        sessionId, requestId: 'competing', compactionId: 'other', at: 3,
      }), { kind: 'busy', compactionId: sessionId });
    }
    await original.store.appendEvent({
      type: 'compaction.started', trigger: 'manual', sessionId: 'dispatched', runId: null,
      id: 'started', at: 2, compactionId: 'dispatched', estimatedTokens: 100, durableMessages: 2,
    });
  } finally { original.close(); }
  let calls = 0;
  const provider: Provider = { id: 'recovery-control', async *stream() { calls++; throw new Error('Unexpected replay'); } };
  for (let i = 0; i < 2; i++) {
    const f = await open(workspace, provider);
    const runtime = createRuntime({
      store: f.db.store, provider, tools: {
        list: () => [],
        async prepare() { throw new Error('Unexpected tool preparation'); },
        async execute() { throw new Error('Unexpected tool'); },
      },
    });
    try {
      for (const sessionId of ids) {
        const input = { sessionId, requestId: 'manual' };
        const replay = await f.compact(sessionId, input.requestId);
        assert.deepEqual(replay, { compactionId: sessionId, duplicate: true });
        const handle = await runtime.compact(input);
        assert.equal(handle.duplicate, true);
        const recorded = await handle.done;
        assert.ok(recorded.status === 'failed');
        assert.equal(recorded.error.code, 'interrupted');
        assert.equal(recorded.error.details?.['providerOutcome'], 'unknown');
        const events = await f.service.events({ sessionId });
        assert.deepEqual(events.map(x => x.event.type), [
          ...(sessionId === 'dispatched' ? ['compaction.started'] : []), 'compaction.failed',
        ]);
      }
    } finally { await runtime.close(); await f.close(); }
  }
  assert.equal(calls, 0);
});

test('skipped compactions deduplicate after new messages but do not cross forks or survive session deletion', async t => {
  const workspace = temporaryWorkspace(t);
  let calls = 0;
  const provider: Provider = {
    id: 'manual-branch-control',
    async *stream() {
      calls++;
      yield { type: 'turn', usage: null, message: {
        role: 'assistant', reasoning: '', content: calls === 1 ? 'Notes. '.repeat(600) : 'Summary.',
        toolCalls: [], finishReason: 'stop',
      } };
    },
  };
  const first = await open(workspace, provider);
  let skipped: string;
  const sessionId = 'source';
  try {
    await first.service.createSession({ sessionId });
    skipped = (await first.compact(sessionId, 'cut')).compactionId;
    await first.idle(sessionId);
    await first.service.submit({ sessionId, requestId: 'seed', text: 'Long notes' });
    await first.idle(sessionId);
    await first.db.store.forkSession({ sourceSessionId: sessionId, sessionId: 'child' });
  } finally { await first.close(); }
  const second = await open(workspace, provider);
  try {
    assert.deepEqual(await second.compact(sessionId, 'cut'), { compactionId: skipped, duplicate: true });
    assert.equal(calls, 1);
    const child = await second.compact('child', 'cut');
    assert.notEqual(child.compactionId, skipped);
    assert.equal((await second.idle('child')).checkpoint?.summary, 'Summary.');
    const receipt = await second.db.store.reserveCompaction({
      sessionId: 'child', requestId: 'cut', compactionId: 'unused', at: 1,
    });
    assert.ok(receipt.kind === 'existing' && receipt.outcome.status === 'compacted');
    assert.equal(receipt.outcome.compactionId, child.compactionId);
    assert.equal(calls, 2);
    await second.service.deleteSession({ sessionId: 'child' });
    assert.equal(second.db.store.manualCompactionId('child', 'cut'), null);
    assert.equal(second.db.store.manualCompactionId(sessionId, 'cut'), skipped);
  } finally { await second.close(); }
});

test('only an owned, committed terminal event settles a manual request, exactly once', async t => {
  const workspace = temporaryWorkspace(t);
  const db = await openHarnessStore({ dataDir: join(workspace, '.data') });
  try {
    const { store } = db;
    const sessionId = 'owner', compactionId = 'manual-id';
    await store.createSession({ sessionId, cwd: workspace });
    await store.createSession({ sessionId: 'other', cwd: workspace });
    const input = { sessionId, requestId: 'manual', compactionId, at: 1 };
    await store.reserveCompaction(input);
    const base = { sessionId, compactionId, runId: null, at: 2 };
    await assert.rejects(store.appendEvent({
      ...base, id: 'foreign', type: 'compaction.cancelled', sessionId: 'other',
    }), { code: 'STORE_FAILURE' });
    // An invalid cut fails after event insertion. Even the receipt link must roll back.
    await assert.rejects(store.appendEvent({
      ...base, id: 'bad', type: 'compaction.completed', checkpoint: {
        sessionId, checkpointId: 'too-far', cutIndex: 1, coveredMessages: 1, summary: 'invalid',
        createdAt: 2, estimatedTokensBefore: 80, estimatedTokensAfter: 8,
      },
    }), { code: 'INVALID_INPUT' });
    assert.deepEqual(await store.reserveCompaction(input), { kind: 'busy', compactionId });
    const cancelled = { ...base, id: 'cancelled', type: 'compaction.cancelled' } as const;
    await store.appendEvent(cancelled);
    await store.appendEvent(cancelled);
    await assert.rejects(store.appendEvent({
      ...base, id: 'late', type: 'compaction.skipped', reason: 'no_history',
    }), { code: 'STORE_FAILURE' });
    assert.deepEqual(await store.reserveCompaction(input), {
      kind: 'existing', outcome: { sessionId, compactionId, status: 'cancelled' },
    });
    assert.equal(await store.lastEventSeq(sessionId), 1);
    assert.equal(await store.lastEventSeq('other'), 0);
  } finally { db.close(); }
});

test('opening a pre-receipt database preserves older compactions without guessing request identities', async t => {
  const workspace = temporaryWorkspace(t);
  const dataDir = join(workspace, '.data');
  const original = await openHarnessStore({ dataDir });
  const sessionId = 'legacy';
  try {
    await original.store.createSession({ sessionId, cwd: workspace });
    await original.store.appendEvent({
      type: 'compaction.skipped', sessionId, runId: null, id: 'old-event', at: 1,
      compactionId: 'old-id', reason: 'no_history',
    });
  } finally { original.close(); }
  const legacy = createDatabaseHandle(original.filePath);
  try { legacy.exec('DROP TABLE manual_compaction_requests'); }
  finally { legacy.close(); }
  const current = await openHarnessStore({ dataDir });
  try {
    const { store } = current;
    assert.equal(store.manualCompactionId(sessionId, 'old-id'), null);
    assert.deepEqual((await store.listEvents({ sessionId })).map(x => x.event.id), ['old-event']);
    const input = { sessionId, requestId: 'old-id', compactionId: 'new-id', at: 2 };
    assert.deepEqual(await store.reserveCompaction(input), { kind: 'created' });
    await store.appendEvent({
      type: 'compaction.skipped', sessionId, runId: null, id: 'new-event', at: 3,
      compactionId: 'new-id', reason: 'no_history',
    });
    assert.deepEqual(await store.reserveCompaction(input), {
      kind: 'existing', outcome: { sessionId, compactionId: 'new-id', status: 'skipped', reason: 'no_history' },
    });
  } finally { current.close(); }
});
