import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ToolCall, ToolExecutionContext } from '@helmharness/runtime';
import { GOALS_DATABASE_FILE, GOAL_SCHEMA_VERSION, MAX_GOAL_ROUNDS, GoalStore, GoalStoreError, createGoalTools } from '../src/goals/index.ts';
import { createDatabaseHandle } from '../src/storage/database.ts';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-goals-'));
  const store = GoalStore.open({ dataDir: directory });
  return {
    directory,
    store,
    close() {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function create(store: GoalStore, sessionId = 'session-a') {
  return store.create({
    sessionId,
    objective: 'Ship a verified continuation driver',
    sourceRequest: 'User: keep working on the driver until it is verified.',
    maxRounds: 4,
  });
}

function context(sessionId: string): ToolExecutionContext {
  return { runId: 'run-1', sessionId, toolCallId: 'call-1', signal: new AbortController().signal };
}

function call(name: string, args: unknown): ToolCall {
  return { id: 'call-1', name, argumentsJson: JSON.stringify(args) };
}

for (const version of [1, 2]) {
  test('goal schema v' + String(version) + ' preserves progress and budget without inventing pending work', () => {
    const f = fixture();
    try {
      const goal = create(f.store);
      const ref = { sessionId: goal.sessionId, goalId: goal.goalId };
      const used = f.store.recordRound({ ...ref, expectedRevision: goal.revision });
      const old = f.store.update({
        ...ref, expectedRevision: used.revision, action: { kind: 'progress', note: 'Historical progress' },
      });
      f.store.close();
      const db = createDatabaseHandle(join(f.directory, GOALS_DATABASE_FILE));
      try {
        // Both historic layouts lack a pending request. v1 additionally
        // requires the table rebuild that introduces the cancelled status.
        db.exec('ALTER TABLE goals DROP COLUMN pending_request_id');
        db.pragma('user_version = ' + String(version));
      } finally { db.close(); }
      const reopened = GoalStore.open({ dataDir: f.directory });
      try {
        reopened.recoverPendingRounds();
        assert.deepEqual(reopened.getOpen(goal.sessionId), old);
        const next = reopened.recordRound({ ...ref, expectedRevision: old.revision, requestId: 'next' });
        assert.equal(next.roundsUsed, 2);
        reopened.settleRound(ref.sessionId, ref.goalId, 'next', 'finished');
        reopened.recoverPendingRounds();
        assert.deepEqual(reopened.getOpen(goal.sessionId), next);
      } finally { reopened.close(); }
      const check = createDatabaseHandle(join(f.directory, GOALS_DATABASE_FILE));
      try {
        assert.equal(check.pragma('user_version', { simple: true }), GOAL_SCHEMA_VERSION);
      } finally { check.close(); }
    } finally { f.close(); }
  });
}

test('legacy migration rolls back on journal failure, preserves terminal goals and repairs overages once', () => {
  const f = fixture();
  try {
    const seed = (id: string) => f.store.create({
      sessionId: id, goalId: id, objective: 'Migration', sourceRequest: 'Test', maxRounds: 2,
    });
    const terminal = seed('a-complete');
    const finished = f.store.update({
      sessionId: terminal.sessionId, goalId: terminal.goalId, expectedRevision: terminal.revision,
      action: { kind: 'complete', summary: 'Done', evidence: [{ kind: 'test', summary: 'Checked' }] },
    });
    const interrupted = seed('b-blocked');
    const blocked = f.store.update({
      sessionId: interrupted.sessionId, goalId: interrupted.goalId, expectedRevision: interrupted.revision,
      action: { kind: 'blocked', reason: 'Review before proceeding.' },
    });
    const abandoned = seed('c-cancelled');
    const cancelled = f.store.update({
      sessionId: abandoned.sessionId, goalId: abandoned.goalId, expectedRevision: abandoned.revision,
      action: { kind: 'cancel', reason: 'Abandoned.' },
    });
    const used = seed('d-paid');
    const paid = f.store.recordRound({ sessionId: used.sessionId, goalId: used.goalId, expectedRevision: used.revision });
    f.store.close();
    const path = join(f.directory, GOALS_DATABASE_FILE);
    const db = createDatabaseHandle(path);
    try {
      db.exec('ALTER TABLE goals DROP COLUMN pending_request_id');
      db.pragma('user_version = 2');
    } finally { db.close(); }

    let fail = true;
    const legacyRunJournal = {
      *automationRequestIds(sessionId: string, prefix: string, label: string) {
        assert.equal(label, '继续目标');
        if (sessionId === blocked.sessionId) {
          if (fail) throw new Error('Unavailable journal');
          for (let epoch = 1; epoch <= MAX_GOAL_ROUNDS + 1; epoch += 1) yield prefix + '1:e' + String(epoch);
        } else if (sessionId === finished.sessionId) {
          // The third round establishes the second slot even if its
          // originating event is missing. Both first-round runs still count.
          yield prefix + '3:e4';
          yield prefix + '1:e2';
          yield prefix + '1:e3';
        } else if (sessionId === cancelled.sessionId) {
          yield prefix + '1:e1';
        } else {
          yield prefix + '01:e1';
          yield prefix + '8:e1:other';
          yield prefix + '2:invalid';
        }
      },
    };
    const options = { dataDir: f.directory, legacyRunJournal };
    assert.throws(() => GoalStore.open(options), { code: 'GOAL_STORE_FAILURE' });
    const rolledBack = createDatabaseHandle(path);
    try {
      assert.equal(rolledBack.pragma('user_version', { simple: true }), 2);
      assert.deepEqual(rolledBack.prepare('SELECT rounds_used FROM goals WHERE goal_id = ?').get(terminal.goalId),
        { rounds_used: 0 });
      rolledBack.exec('CREATE TRIGGER skip_repair BEFORE UPDATE OF rounds_used ON goals BEGIN SELECT RAISE(IGNORE); END');
    } finally { rolledBack.close(); }
    fail = false;
    assert.throws(() => GoalStore.open(options), { code: 'GOAL_STORE_FAILURE' });
    const skipped = createDatabaseHandle(path);
    try {
      assert.equal(skipped.pragma('user_version', { simple: true }), 2);
      skipped.exec('DROP TRIGGER skip_repair');
    } finally { skipped.close(); }
    const repaired = GoalStore.open(options);
    let persisted;
    try {
      const complete = repaired.get(finished.sessionId, finished.goalId);
      assert.equal(complete?.status, 'complete');
      assert.equal(complete.roundsUsed, 4);
      assert.deepEqual(complete.evidence, finished.evidence);
      const cancelledAfter = repaired.get(cancelled.sessionId, cancelled.goalId);
      assert.equal(cancelledAfter?.status, 'cancelled');
      assert.equal(cancelledAfter.roundsUsed, 1);
      assert.equal(cancelledAfter.blockedReason, cancelled.blockedReason);
      assert.deepEqual(repaired.get(used.sessionId, used.goalId), paid);
      persisted = repaired.get(blocked.sessionId, blocked.goalId);
      assert.equal(persisted?.status, 'blocked');
      assert.equal(persisted.blockedReason, blocked.blockedReason);
      assert.equal(persisted.maxRounds, 2);
      assert.equal(persisted.roundsUsed, MAX_GOAL_ROUNDS + 1);
      assert.equal(persisted.revision, blocked.revision + 1);
    } finally { repaired.close(); }
    fail = true;
    const again = GoalStore.open(options);
    try { assert.deepEqual(again.get(blocked.sessionId, blocked.goalId), persisted); }
    finally { again.close(); }
  } finally { f.close(); }
});

test('only a matching busy response can release a reservation and a finished round keeps its debit', () => {
  const f = fixture();
  try {
    const goal = create(f.store);
    const ref = { sessionId: goal.sessionId, goalId: goal.goalId };
    const first = f.store.recordRound({ ...ref, expectedRevision: goal.revision, requestId: 'attempt-1' });
    assert.throws(() => f.store.recordRound({ ...ref, expectedRevision: first.revision, requestId: 'attempt-2' }),
      { code: 'GOAL_TRANSITION_INVALID' });
    f.store.settleRound(ref.sessionId, ref.goalId, 'attempt-1', 'busy');
    const refunded = f.store.getOpen(ref.sessionId)!;
    assert.equal(refunded.roundsUsed, 0);
    assert.equal(refunded.revision, first.revision + 1);
    const second = f.store.recordRound({ ...ref, expectedRevision: refunded.revision, requestId: 'attempt-2' });
    for (const [session, request] of [['other', 'attempt-2'], [ref.sessionId, 'attempt-1']] as const) {
      assert.throws(() => f.store.settleRound(session, ref.goalId, request, 'busy'),
        { code: 'GOAL_TRANSITION_INVALID' });
    }
    assert.deepEqual(f.store.getOpen(ref.sessionId), second);
    f.store.settleRound(ref.sessionId, ref.goalId, 'attempt-2', 'finished');
    assert.throws(() => f.store.settleRound(ref.sessionId, ref.goalId, 'attempt-2', 'busy'),
      { code: 'GOAL_TRANSITION_INVALID' });
    assert.deepEqual(f.store.getOpen(ref.sessionId), second);
    assert.equal(second.roundsUsed, 1);
  } finally { f.close(); }
});

test('goal store persists goal state, enforces one unfinished goal per session and session ownership', () => {
  const f = fixture();
  try {
    const goal = create(f.store);
    assert.equal(goal.status, 'active');
    assert.equal(goal.revision, 1);
    assert.equal(goal.roundsUsed, 0);
    assert.equal(goal.maxRounds, 4);
    assert.deepEqual(goal.progress, []);
    assert.deepEqual(goal.evidence, []);
    assert.deepEqual(f.store.get('session-a', goal.goalId), goal);
    assert.equal(f.store.get('session-b', goal.goalId), null);
    assert.throws(() => create(f.store), (error: unknown) =>
      error instanceof GoalStoreError && error.code === 'GOAL_EXISTS');
    const other = create(f.store, 'session-b');
    assert.equal(other.sessionId, 'session-b');
    assert.equal(f.store.getOpen('session-a')?.goalId, goal.goalId);
    assert.equal(f.store.list('session-a').length, 1);
  } finally { f.close(); }
});

test('goal updates use revision CAS and reject cross-session writes', () => {
  const f = fixture();
  try {
    const goal = create(f.store);
    const updated = f.store.update({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision,
      action: { kind: 'progress', note: 'Driver loop implemented.' },
    });
    assert.equal(updated.revision, 2);
    assert.equal(updated.progress.length, 1);
    assert.throws(() => f.store.update({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision,
      action: { kind: 'pause' },
    }), (error: unknown) => error instanceof GoalStoreError && error.code === 'GOAL_REVISION_CONFLICT');
    assert.throws(() => f.store.update({
      sessionId: 'session-b', goalId: goal.goalId, expectedRevision: updated.revision,
      action: { kind: 'pause' },
    }), (error: unknown) => error instanceof GoalStoreError && error.code === 'GOAL_NOT_FOUND');
  } finally { f.close(); }
});

test('pause, resume, blocker and completion transitions are durable and completion needs evidence', () => {
  const f = fixture();
  try {
    let goal = create(f.store);
    goal = f.store.update({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision,
      action: { kind: 'pause' },
    });
    assert.equal(goal.status, 'paused');
    assert.throws(() => create(f.store), (error: unknown) =>
      error instanceof GoalStoreError && error.code === 'GOAL_EXISTS' && /resume/i.test(error.message) && /complete/i.test(error.message));
    goal = f.store.update({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision,
      action: { kind: 'resume' },
    });
    assert.equal(goal.status, 'active');
    goal = f.store.update({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision,
      action: { kind: 'blocked', reason: 'Need a user decision.' },
    });
    assert.equal(goal.status, 'blocked');
    assert.equal(goal.blockedReason, 'Need a user decision.');
    assert.throws(() => f.store.update({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision,
      action: { kind: 'complete', summary: 'Done.', evidence: [] },
    }), (error: unknown) => error instanceof GoalStoreError && error.code === 'GOAL_EVIDENCE_REQUIRED');
    goal = f.store.update({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision,
      action: { kind: 'complete', summary: 'Driver verified.', evidence: [
        { kind: 'test', summary: 'goals-driver tests passed', details: 'node --test tests/goals-driver.test.ts' },
      ] },
    });
    assert.equal(goal.status, 'complete');
    assert.equal(goal.completionSummary, 'Driver verified.');
    assert.equal(goal.evidence.length, 1);
    assert.equal(goal.evidence[0]?.details, 'node --test tests/goals-driver.test.ts');
    assert.throws(() => f.store.update({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision,
      action: { kind: 'resume' },
    }), (error: unknown) => error instanceof GoalStoreError && error.code === 'GOAL_TRANSITION_INVALID');
    assert.throws(() => f.store.setBudget({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision, maxRounds: 8,
    }), (error: unknown) => error instanceof GoalStoreError && error.code === 'GOAL_TRANSITION_INVALID');

    f.store.close();
    const reopened = GoalStore.open({ dataDir: f.directory });
    try {
      const restored = reopened.get('session-a', goal.goalId);
      assert.ok(restored);
      assert.equal(restored.status, 'complete');
      assert.equal(restored.revision, goal.revision);
      assert.deepEqual(restored.evidence, goal.evidence);
      assert.equal(restored.completionSummary, 'Driver verified.');
    } finally { reopened.close(); }
  } finally {
    try { f.store.close(); } catch { /* already closed for reopen */ }
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test('cancelled goals reject budget changes and tool edits even after a replacement is created', async () => {
  const f = fixture();
  try {
    let goal = create(f.store);
    const { sessionId, goalId } = goal;
    const ref = { sessionId, goalId };
    for (const action of [{ kind: 'pause' }, { kind: 'blocked', reason: 'Awaiting input' }] as const) {
      goal = f.store.update({ ...ref, expectedRevision: goal.revision, action });
      const adjusted = f.store.setBudget({ ...ref, expectedRevision: goal.revision, maxRounds: goal.maxRounds + 1 });
      assert.equal(adjusted.maxRounds, goal.maxRounds + 1);
      assert.equal(adjusted.status, goal.status);
      assert.equal(adjusted.blockedReason, goal.blockedReason);
      goal = adjusted;
    }
    const cancelled = f.store.update({ ...ref, expectedRevision: goal.revision, action: { kind: 'cancel', reason: 'Abandoned' } });
    const replacement = create(f.store);
    const input = { ...ref, expectedRevision: cancelled.revision };
    let notifications = 0;
    f.store.subscribe(() => { notifications++; });
    assert.throws(() => f.store.setBudget({ ...ref, expectedRevision: goal.revision, maxRounds: 7 }),
      (error: unknown) => error instanceof GoalStoreError && error.code === 'GOAL_REVISION_CONFLICT');
    assert.throws(() => f.store.setBudget({ ...input, maxRounds: 7 }),
      (error: unknown) => error instanceof GoalStoreError && error.code === 'GOAL_TRANSITION_INVALID'
        && error.details['status'] === 'cancelled');
    assert.throws(() => f.store.recordRound(input),
      (error: unknown) => error instanceof GoalStoreError && error.code === 'GOAL_TRANSITION_INVALID');
    const registry = createGoalTools(f.store);
    for (const action of [{ action: 'edit', objective: 'Change abandoned objective' }, { action: 'resume' }] as const) {
      const args = { goalId, expectedRevision: cancelled.revision, ...action };
      const prepared = await registry.prepare(call('update_goal', args), args);
      const result = await registry.execute(prepared, context(sessionId));
      assert.equal(result.isError, true);
      assert.equal(JSON.parse(result.content).error.code, 'GOAL_TRANSITION_INVALID');
    }
    assert.equal(notifications, 0);
    assert.deepEqual(f.store.get(sessionId, goalId), cancelled);
    assert.deepEqual(f.store.getOpen(sessionId), replacement);
  } finally { f.close(); }
});

test('round budget is recorded with CAS, is visible, adjustable and exhausts', () => {
  const f = fixture();
  try {
    let goal = create(f.store);
    goal = f.store.update({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision,
      action: { kind: 'progress', note: 'Round one done.' },
    });
    goal = f.store.recordRound({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision,
    });
    assert.equal(goal.roundsUsed, 1);
    assert.equal(goal.maxRounds, 4);
    goal = f.store.setBudget({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision, maxRounds: 2,
    });
    assert.equal(goal.maxRounds, 2);
    goal = f.store.recordRound({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision,
    });
    assert.equal(goal.roundsUsed, 2);
    assert.throws(() => f.store.recordRound({
      sessionId: 'session-a', goalId: goal.goalId, expectedRevision: goal.revision,
    }), (error: unknown) => error instanceof GoalStoreError && error.code === 'GOAL_BUDGET_EXHAUSTED');
  } finally { f.close(); }
});

test('goal tools are session-scoped, revision-checked and require completion evidence', async () => {
  const f = fixture();
  try {
    const registry = createGoalTools(f.store);
    const createArgs = {
      objective: 'Land the goal driver', userRequest: 'User: implement persistent goals.', maxRounds: 3,
    };
    const preparedCreate = await registry.prepare(call('create_goal', createArgs), createArgs);
    const created = await registry.execute(preparedCreate, context('session-a'));
    assert.equal(created.isError, false);
    const body = JSON.parse(created.content) as {
      goal: { goalId: string; revision: number; status: string };
      continuation: { configured: boolean; armed: boolean; detail?: string };
    };
    assert.equal(body.goal.status, 'active');
    assert.equal(body.goal.revision, 1);
    assert.deepEqual(body.continuation.configured, false);
    assert.deepEqual(body.continuation.armed, false);

    const get = await registry.prepare(call('get_goal', {}), {});
    const read = await registry.execute(get, context('session-a'));
    assert.equal(read.isError, false);
    assert.equal((JSON.parse(read.content) as { goal: { goalId: string } }).goal.goalId, body.goal.goalId);
    const other = await registry.execute(get, context('session-b'));
    assert.equal((JSON.parse(other.content) as { goal: unknown }).goal, null);

    const noEvidenceArgs = {
      goalId: body.goal.goalId, expectedRevision: 1, action: 'complete', summary: 'Done.',
    };
    const noEvidence = await registry.prepare(call('update_goal', noEvidenceArgs), noEvidenceArgs);
    const rejected = await registry.execute(noEvidence, context('session-a'));
    assert.equal(rejected.isError, true);
    assert.equal((JSON.parse(rejected.content) as { error: { code: string } }).error.code, 'GOAL_EVIDENCE_REQUIRED');

    const args = {
      goalId: body.goal.goalId, expectedRevision: 1, action: 'complete', summary: 'Verified.',
      evidence: [{ kind: 'test', summary: 'driver test passed' }],
    };
    const prepared = await registry.prepare(call('update_goal', args), args);
    const incomplete = await registry.execute(prepared, context('session-a'));
    assert.equal(incomplete.isError, false);
    const completed = JSON.parse(incomplete.content) as { goal: { status: string; evidence: unknown[] } };
    assert.equal(completed.goal.status, 'complete');
    assert.equal(completed.goal.evidence.length, 1);

    const staleArgs = {
      goalId: body.goal.goalId, expectedRevision: 1, action: 'progress', note: 'late',
    };
    const stale = await registry.prepare(call('update_goal', staleArgs), staleArgs);
    const conflict = await registry.execute(stale, context('session-a'));
    assert.equal(conflict.isError, true);
    assert.equal((JSON.parse(conflict.content) as { error: { code: string } }).error.code, 'GOAL_REVISION_CONFLICT');
  } finally { f.close(); }
});
test('goal control hooks report real armed state after create and resume', async () => {
  const f = fixture();
  try {
    const calls: string[] = [];
    const registry = createGoalTools(f.store, {
      onCreated: goal => {
        calls.push('created:' + goal.goalId);
        return { armed: true, detail: 'driver armed for continuation' };
      },
      onResumed: goal => {
        calls.push('resumed:' + goal.goalId);
        return { armed: true, detail: 'driver resumed' };
      },
    });
    const createArgs = {
      objective: 'Wire the control hook', userRequest: 'User: keep this goal running across rounds.',
    };
    const created = await registry.execute(
      await registry.prepare(call('create_goal', createArgs), createArgs),
      context('session-a'),
    );
    assert.equal(created.isError, false);
    const createdBody = JSON.parse(created.content) as {
      goal: { goalId: string; revision: number };
      continuation: { configured: boolean; armed: boolean; detail?: string };
    };
    assert.equal(createdBody.continuation.configured, true);
    assert.equal(createdBody.continuation.armed, true);
    assert.equal(createdBody.continuation.detail, 'driver armed for continuation');
    assert.deepEqual(calls, ['created:' + createdBody.goal.goalId]);

    const pauseArgs = {
      goalId: createdBody.goal.goalId, expectedRevision: createdBody.goal.revision, action: 'pause',
    };
    const paused = await registry.execute(
      await registry.prepare(call('update_goal', pauseArgs), pauseArgs),
      context('session-a'),
    );
    const pausedBody = JSON.parse(paused.content) as { goal: { revision: number }; continuation?: unknown };
    assert.equal(pausedBody.continuation, undefined);
    assert.deepEqual(calls, ['created:' + createdBody.goal.goalId]);

    const resumeArgs = {
      goalId: createdBody.goal.goalId, expectedRevision: pausedBody.goal.revision, action: 'resume',
    };
    const resumed = await registry.execute(
      await registry.prepare(call('update_goal', resumeArgs), resumeArgs),
      context('session-a'),
    );
    const resumedBody = JSON.parse(resumed.content) as {
      continuation: { configured: boolean; armed: boolean; detail?: string };
    };
    assert.equal(resumedBody.continuation.configured, true);
    assert.equal(resumedBody.continuation.armed, true);
    assert.equal(resumedBody.continuation.detail, 'driver resumed');
    assert.deepEqual(calls, [
      'created:' + createdBody.goal.goalId,
      'resumed:' + createdBody.goal.goalId,
    ]);
  } finally { f.close(); }
});

test('a failing control hook keeps the goal and reports armed=false instead of pretending continuation', async () => {
  const f = fixture();
  try {
    const registry = createGoalTools(f.store, {
      onCreated: () => { throw new Error('driver unavailable'); },
    });
    const args = {
      objective: 'Report the failure honestly', userRequest: 'User: continue this objective.',
    };
    const result = await registry.execute(
      await registry.prepare(call('create_goal', args), args),
      context('session-a'),
    );
    const body = JSON.parse(result.content) as {
      goal: { goalId: string };
      continuation: { configured: boolean; armed: boolean; detail?: string; error?: string };
    };
    assert.equal(body.continuation.configured, true);
    assert.equal(body.continuation.armed, false);
    assert.equal(body.continuation.error, 'driver unavailable');
    assert.equal(f.store.getOpen('session-a')?.goalId, body.goal.goalId);
  } finally { f.close(); }
});
