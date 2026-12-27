import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { RunStatus } from '@helmharness/runtime';
import {
  GoalDriver,
  GoalStore,
  GoalStoreError,
  type GoalHostIdleState,
  type GoalHostPort,
  type GoalHostUpdate,
  type GoalDriverOptions,
  type GoalRunHandle,
  type GoalRunOutcome,
  type GoalSubmitInput,
  type GoalWaitInput,
} from '../src/goals/index.ts';

interface FakeHandle {
  readonly input: GoalSubmitInput;
  readonly handle: GoalRunHandle;
  readonly resolve: (outcome: GoalRunOutcome) => void;
}

class FakeHost implements GoalHostPort {
  readonly submissions: GoalSubmitInput[] = [];
  readonly handles: FakeHandle[] = [];
  readonly cancels: { sessionId: string; runId: string }[] = [];
  readonly waitCalls: GoalWaitInput[] = [];
  readonly busyErrors: Error[] = [];
  idle = true;
  autoComplete: RunStatus | null = 'completed';
  counter = 0;

  submit(input: GoalSubmitInput): Promise<GoalRunHandle> {
    this.submissions.push(input);
    const busy = this.busyErrors.shift();
    if (busy !== undefined) return Promise.reject(busy);
    this.counter += 1;
    const runId = 'run-' + String(this.counter);
    let resolve!: (outcome: GoalRunOutcome) => void;
    const done = new Promise<GoalRunOutcome>(r => { resolve = r; });
    const handle: GoalRunHandle = {
      runId, sessionId: input.sessionId, requestId: input.requestId, duplicate: false, done,
    };
    this.handles.push({ input, handle, resolve });
    if (this.autoComplete !== null) {
      const status = this.autoComplete;
      setTimeout(() => { resolve({ status, error: null }); }, 0);
    }
    return Promise.resolve(handle);
  }

  inspectIdle(): Promise<GoalHostIdleState> {
    return Promise.resolve({ idle: this.idle, activeRunId: null, compactionId: null });
  }

  waitOrEvents(input: GoalWaitInput): Promise<GoalHostUpdate> {
    this.waitCalls.push(input);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.min(input.timeoutMs, 5));
      input.signal.addEventListener('abort', () => { clearTimeout(timer); resolve({ kind: 'aborted' }); }, { once: true });
    });
  }

  cancel(input: { sessionId: string; runId: string }): Promise<void> {
    this.cancels.push(input);
    return Promise.resolve();
  }
}

function fixture(maxRounds = 3, overrides: Partial<GoalDriverOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-goal-driver-'));
  const store = GoalStore.open({ dataDir: directory });
  const host = new FakeHost();
  const goal = store.create({
    sessionId: 'session-a',
    objective: 'Reach a verified outcome',
    sourceRequest: 'User: continue until verified.',
    maxRounds,
  });
  const driver = new GoalDriver({
    store, host, busyBackoffMs: 5, failureBackoffMs: 5, idleWaitTimeoutMs: 10, maxIdleWaits: 10,
    ...overrides,
  });
  return {
    directory, store, host, goal, driver,
    async close() {
      await driver.dispose();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await condition()) return;
    await delay(5);
  }
  throw new Error('Timed out waiting for condition.');
}

function busy(code = 'SESSION_BUSY'): Error {
  const error = new Error(code) as Error & { code: string };
  error.code = code;
  return error;
}

test('driver starts disarmed after restart, never fabricates a goal, and arms only explicitly', async () => {
  const f = fixture(1);
  try {
    await delay(30);
    assert.equal(f.host.submissions.length, 0);
    assert.equal((await f.driver.report({ sessionId: 'session-a', goalId: f.goal.goalId })).armed, false);

    await f.driver.dispose();
    const restartedHost = new FakeHost();
    const restarted = new GoalDriver({ store: f.store, host: restartedHost, busyBackoffMs: 5 });
    try {
      await delay(30);
      assert.equal(restartedHost.submissions.length, 0);
      assert.equal((await restarted.report({ sessionId: 'session-a', goalId: f.goal.goalId })).armed, false);
      await assert.rejects(restarted.arm({ sessionId: 'session-a', goalId: 'missing' }), (error: unknown) =>
        error instanceof GoalStoreError && error.code === 'GOAL_NOT_FOUND');
      assert.equal(restartedHost.submissions.length, 0);

      await restarted.arm({ sessionId: 'session-a', goalId: f.goal.goalId });
      await waitFor(() => restartedHost.submissions.length === 1);
      await waitFor(async () => (await restarted.report({ sessionId: 'session-a', goalId: f.goal.goalId })).lastAction === 'budget-exhausted');
      const report = await restarted.report({ sessionId: 'session-a', goalId: f.goal.goalId });
      assert.equal(report.armed, false);
      assert.equal(report.status, 'active');
      assert.equal(report.roundsUsed, 1);
    } finally { await restarted.dispose(); }
  } finally { await f.close(); }
});

test('paused or complete goals cannot be armed; resume re-arms a paused goal', async () => {
  const f = fixture(3);
  try {
    const ref = { sessionId: 'session-a', goalId: f.goal.goalId };
    const paused = await f.driver.pause(ref);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.armed, false);
    await assert.rejects(f.driver.arm(ref), (error: unknown) =>
      error instanceof GoalStoreError && error.code === 'GOAL_TRANSITION_INVALID');
    assert.equal(f.host.submissions.length, 0);
    f.host.autoComplete = null;
    await f.driver.resume(ref);
    await waitFor(() => f.host.submissions.length === 1);
    await f.driver.stop(ref);
    assert.equal(f.host.cancels.length, 1);
  } finally { await f.close(); }
});

test('pause cancels the in-flight continuation and a late terminal event cannot restart it', async () => {
  const f = fixture(10);
  f.host.autoComplete = null;
  try {
    const ref = { sessionId: 'session-a', goalId: f.goal.goalId };
    await f.driver.arm(ref);
    await waitFor(() => f.host.submissions.length === 1);
    const running = f.host.handles[0];
    assert.ok(running);
    await waitFor(() => f.store.get('session-a', f.goal.goalId)?.roundsUsed === 1);

    const paused = await f.driver.pause(ref);
    assert.equal(paused.armed, false);
    assert.equal(paused.status, 'paused');
    assert.deepEqual(f.host.cancels, [{ sessionId: 'session-a', runId: running.handle.runId }]);

    // Simulate a provider/runtime terminal update arriving after pause.
    running.resolve({ status: 'completed', error: null });
    await delay(50);
    assert.equal(f.host.submissions.length, 1);
    const report = await f.driver.report(ref);
    assert.equal(report.armed, false);
    assert.equal(report.status, 'paused');
    assert.equal(report.pendingRunId, null);
  } finally { await f.close(); }
});

test('pause followed immediately by resume starts a fresh pump without duplicating the old run', async () => {
  const f = fixture(5);
  f.host.autoComplete = null;
  try {
    const ref = { sessionId: 'session-a', goalId: f.goal.goalId };
    await f.driver.arm(ref);
    await waitFor(() => f.host.submissions.length === 1);
    await f.driver.pause(ref);
    await f.driver.resume(ref);
    await waitFor(() => f.host.submissions.length === 2);
    const first = f.host.handles[0];
    assert.ok(first);
    first.resolve({ status: 'cancelled', error: 'late cancel' });
    await delay(40);
    assert.equal(f.host.submissions.length, 2);
    await f.driver.stop(ref);
  } finally { await f.close(); }
});

test('a continuation prompt cannot lend out the pre-reservation revision for a goal write', async () => {
  const f = fixture(1);
  try {
    const ref = { sessionId: 'session-a', goalId: f.goal.goalId };
    const submissions: [number, number | null][] = [];
    f.driver.subscribe(event => {
      if (event.type !== 'continuation-submitted') return;
      submissions.push([event.basisRevision, event.revisionInPrompt]);
    });
    await f.driver.arm(ref);
    await waitFor(() => f.store.get(ref.sessionId, ref.goalId)?.roundsUsed === 1);
    const prompt = f.host.submissions[0]!.text;
    assert.match(prompt, /call get_goal/);
    assert.doesNotMatch(prompt, /Goal revision: \d+/i);
    assert.deepEqual(submissions, [[f.goal.revision, null]]);
    assert.throws(() => f.store.update({ ...ref, expectedRevision: f.goal.revision,
      action: { kind: 'progress', note: 'Stale' } }), (e: unknown) =>
      e instanceof GoalStoreError && e.code === 'GOAL_REVISION_CONFLICT');
    const current = f.store.get(ref.sessionId, ref.goalId)!;
    assert.equal(current.revision, f.goal.revision + 1);
    assert.equal(current.progress.length, 0);
    const saved = f.store.update({ ...ref, expectedRevision: current.revision,
      action: { kind: 'progress', note: 'Fresh' } });
    assert.equal(saved.progress.length, 1);
    assert.equal(saved.roundsUsed, 1);
  } finally { await f.close(); }
});

test('driver never submits while the session is busy or compacting', async () => {
  const f = fixture(1, { maxIdleWaits: 100 });
  f.host.idle = false;
  try {
    const ref = { sessionId: 'session-a', goalId: f.goal.goalId };
    await f.driver.arm(ref);
    await delay(30);
    assert.equal(f.host.submissions.length, 0);
    assert.equal(f.host.waitCalls.length > 0, true);
    f.host.idle = true;
    await waitFor(() => f.host.submissions.length === 1);
    await waitFor(async () => (await f.driver.report(ref)).lastAction === 'budget-exhausted');
  } finally { await f.close(); }
});

test('a user-cancelled continuation disarms and is not automatically retried', async () => {
  const f = fixture(5);
  f.host.autoComplete = null;
  try {
    const ref = { sessionId: 'session-a', goalId: f.goal.goalId };
    await f.driver.arm(ref);
    await waitFor(() => f.host.submissions.length === 1);
    const running = f.host.handles[0];
    assert.ok(running);
    running.resolve({ status: 'cancelled', error: 'Run cancelled' });
    await waitFor(async () => (await f.driver.report(ref)).lastAction === 'cancelled');
    const report = await f.driver.report(ref);
    assert.equal(report.armed, false);
    assert.equal(report.status, 'active');
    assert.equal(f.host.submissions.length, 1);
    await delay(50);
    assert.equal(f.host.submissions.length, 1);
  } finally { await f.close(); }
});

test('budget exhaustion disarms and reports without completing the goal', async () => {
  const f = fixture(2);
  try {
    const ref = { sessionId: 'session-a', goalId: f.goal.goalId };
    await f.driver.arm(ref);
    await waitFor(async () => (await f.driver.report(ref)).lastAction === 'budget-exhausted');
    const report = await f.driver.report(ref);
    assert.equal(report.armed, false);
    assert.equal(report.status, 'active');
    assert.equal(report.roundsUsed, 2);
    assert.equal(report.maxRounds, 2);
    assert.equal(f.host.submissions.length, 2);
    await delay(30);
    assert.equal(f.host.submissions.length, 2);
  } finally { await f.close(); }
});

test('busy rejections use bounded backoff and do not consume a round or spin forever', async () => {
  const f = fixture(5, { maxBusyRetries: 2 });
  f.host.busyErrors.push(busy(), busy(), busy());
  try {
    const ref = { sessionId: 'session-a', goalId: f.goal.goalId };
    await f.driver.arm(ref);
    await waitFor(async () => (await f.driver.report(ref)).lastAction === 'failed');
    const report = await f.driver.report(ref);
    assert.equal(report.armed, false);
    assert.equal(report.lastError?.includes('Session stayed busy'), true);
    assert.equal(f.host.submissions.length, 3);
    assert.equal(f.store.get('session-a', f.goal.goalId)?.roundsUsed, 0);
    await delay(40);
    assert.equal(f.host.submissions.length, 3);
  } finally { await f.close(); }
});

test('only a host-certified pre-dispatch failure can consume a bounded retry', async () => {
  const f = fixture(5, { maxFailureRetries: 1 });
  f.host.autoComplete = null;
  const ref = { sessionId: 'session-a', goalId: f.goal.goalId };
  const retries: string[] = [];
  f.driver.subscribe(event => { if (event.type === 'retry-scheduled') retries.push(event.reason); });
  try {
    await f.driver.arm(ref);
    await waitFor(() => f.host.handles.length === 1);
    const failed = { status: 'failed', error: 'No dispatch', retryableBeforeDispatch: true } as const;
    f.host.handles[0]!.resolve(failed);
    await waitFor(() => f.host.handles.length === 2);
    f.host.handles[1]!.resolve(failed);
    await waitFor(async () => (await f.driver.report(ref)).lastAction === 'failed');
    assert.deepEqual(retries, ['run-failed']);
    assert.equal(f.host.submissions.length, 2);
    assert.equal((await f.driver.report(ref)).armed, false);
  } finally { await f.close(); }
});

test('one continuation round is pending at most once per goal', async () => {
  const f = fixture(5);
  f.host.autoComplete = null;
  try {
    const ref = { sessionId: 'session-a', goalId: f.goal.goalId };
    await Promise.all([f.driver.arm(ref), f.driver.arm(ref), f.driver.arm(ref)]);
    await waitFor(() => f.host.submissions.length === 1);
    await delay(30);
    assert.equal(f.host.submissions.length, 1);
    const running = f.host.handles[0];
    assert.ok(running);
    running.resolve({ status: 'completed', error: null });
    await waitFor(async () => {
      const report = await f.driver.report(ref);
      return report.pendingRunId !== null && report.roundsUsed >= 1;
    });
    await f.driver.stop(ref);
  } finally { await f.close(); }
});
