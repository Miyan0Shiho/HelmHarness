import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Provider } from '@helmharness/runtime';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import type { SessionView } from '../src/service-contract.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';

async function fixture() {
  const base = realpathSync(tmpdir());
  const workspace = mkdtempSync(join(base, 'helm-stop-'));
  const dataDir = join(workspace, '.data');
  const db = await openHarnessStore({ dataDir });
  const actions: ('complete' | 'wait' | 'approval')[] = [];
  let calls = 0;
  const provider: Provider = {
    id: 'controlled-stop',
    async *stream(_request, { signal }) {
      calls++;
      const action = actions.shift();
      assert.ok(action, 'an unexpected continuation reached the provider');
      if (action === 'wait') {
        yield { type: 'content', delta: 'Waiting' };
        await delay(60_000, undefined, { signal });
        return;
      }
      const toolCalls = action === 'approval' ? [{
        id: 'write-' + calls, name: 'write_file',
        argumentsJson: JSON.stringify({ path: 'not-approved.txt', content: 'blocked' }),
      }] : [];
      yield { type: 'turn', usage: null, message: {
        role: 'assistant', reasoning: '', content: 'Earlier session context. '.repeat(200),
        toolCalls, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
      } };
    },
  };
  const service = createHarnessService({
    store: db.store, settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir, defaultWorkspace: workspace, demo: true, providerFactory: () => provider,
    runtimeConfig: { compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 2 } },
  });
  const app = createHttpServer({ service });
  const { sessionId } = await service.createSession({});
  const view = () => service.getSession({ sessionId });
  const until = async (ready: (snapshot: SessionView) => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 8_000;
    for (;;) {
      const snapshot = await view();
      if (await ready(snapshot)) return snapshot;
      if (Date.now() > deadline) assert.fail('Timed out waiting for a session change.');
      await delay(5);
    }
  };
  const idle = () => until(snapshot => snapshot.activity.kind === 'idle');
  const cancel = (target?: object, id = sessionId) => app.inject({
    url: '/api/sessions/' + id + '/cancel', method: 'POST', payload: target ? { target } : {},
  });
  const submit = async (action: typeof actions[number]) => {
    actions.push(action);
    const requestId = 'prompt-' + calls;
    const { run } = await service.submit({ sessionId, text: requestId, requestId });
    if (action === 'complete') await idle();
    return { kind: 'run', runId: run.runId };
  };
  return { sessionId, service, workspace, actions, calls: () => calls, until, idle, cancel, view, submit,
    async close() {
      await app.close();
      await service.close();
      db.close();
      if (dirname(workspace) === base && realpathSync(workspace) === workspace) {
        rmSync(workspace, { recursive: true, force: true, maxRetries: 5 });
      }
    },
  };
}

test('a delayed Web stop cannot pause a newer autonomous goal, but stopping its own round disarms it',
  { timeout: 20_000 }, async () => {
    const f = await fixture();
    const { sessionId } = f;
    try {
      const previous = await f.submit('complete');
      f.actions.push('wait');
      await f.service.createGoal({ sessionId, objective: 'Continue until the task is verified.', arm: true, maxRounds: 5 });
      const { activity } = await f.until(async snapshot => snapshot.activity.kind === 'run'
        && f.calls() === 2 && (await f.service.getGoal({ sessionId })).goal?.roundsUsed === 1);
      assert.ok(activity.kind === 'run');
      const target = { kind: 'run', runId: activity.run.runId };
      assert.notEqual(target.runId, previous.runId);

      const stale = await f.cancel(previous);
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().error.code, 'SESSION_ACTIVITY_CHANGED');
      assert.equal((await f.service.getGoal({ sessionId })).driver?.armed, true);
      assert.deepEqual((await f.view()).activity, activity);
      assert.equal((await f.cancel(target)).statusCode, 200);
      await f.idle();
      const paused = await f.service.getGoal({ sessionId });
      assert.equal(paused.driver?.armed, false);
      assert.equal(paused.goal?.status, 'paused');
      assert.equal(paused.goal?.roundsUsed, 1);
      assert.equal(f.calls(), 2);
    } finally { await f.close(); }
  });

test('an old run stop cannot interrupt compaction and an old compaction stop cannot interrupt a new run',
  { timeout: 20_000 }, async () => {
    const f = await fixture();
    try {
      await f.submit('complete');
      const previous = await f.submit('complete');
      f.actions.push('wait');
      const { compactionId } = await f.service.compact({ sessionId: f.sessionId, requestId: 'compact' });
      const target = { kind: 'compaction', compactionId };
      await f.until(snapshot => snapshot.activity.kind === 'compaction' && f.calls() === 3);
      assert.equal((await f.cancel(previous)).statusCode, 409);
      assert.equal((await f.cancel({ kind: 'compaction', compactionId: 'older' })).statusCode, 409);
      assert.deepEqual((await f.view()).activity, target);
      assert.equal((await f.cancel(target)).statusCode, 200);
      await f.idle();

      const current = await f.submit('wait');
      await f.until(snapshot => snapshot.activity.kind === 'run' && f.calls() === 4);
      assert.equal((await f.cancel(target)).statusCode, 409);
      assert.equal((await f.cancel(previous)).statusCode, 409);
      const { activity } = await f.view();
      assert.ok(activity.kind === 'run');
      assert.equal(activity.run.runId, current.runId);
      assert.equal((await f.cancel()).statusCode, 200, 'legacy unscoped stop remains supported');
      await f.idle();
    } finally { await f.close(); }
  });

test('Web stop is scoped to a session, rejects malformed targets and cancels a pending approval without granting it',
  { timeout: 20_000 }, async () => {
    const f = await fixture();
    try {
      const other = await f.service.createSession({});
      const current = await f.submit('approval');
      const { approvals } = await f.until(snapshot => snapshot.approvals.length === 1);
      assert.equal((await f.cancel(current, other.sessionId)).statusCode, 409);
      assert.equal((await f.cancel({ kind: 'run' })).statusCode, 400);
      assert.equal((await f.cancel({ ...current, compactionId: 'mixed' })).statusCode, 400);
      assert.deepEqual((await f.view()).approvals, approvals);
      assert.equal((await f.cancel(current)).statusCode, 200);
      assert.deepEqual((await f.idle()).approvals, []);
      await assert.rejects(f.service.approve({ approvalId: approvals[0]!.approvalId, decision: 'approve' }),
        { code: 'APPROVAL_NOT_FOUND' });
      assert.ok(!existsSync(join(f.workspace, 'not-approved.txt')));
      assert.equal(f.calls(), 1);
    } finally { await f.close(); }
  });
