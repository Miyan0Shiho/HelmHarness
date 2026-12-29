import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createDeepSeekProvider,
  createRuntime,
  type AssistantMessage,
  type Provider,
  type ProviderEvent,
  type ProviderRequest,
  type ToolCall,
} from '@helmharness/runtime';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { createDatabaseHandle } from '../src/storage/database.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { createCompositeTools, createLocalTools } from '../src/tools/index.ts';
import {
  GOALS_DATABASE_FILE,
  GoalDriver,
  GoalStore,
  type GoalRecord,
  buildContinuationPrompt,
  createDriverGoalControl,
  createGoalTools,
  createServiceGoalHost,
} from '../src/goals/index.ts';

type Step = (request: ProviderRequest, signal: AbortSignal) => AsyncIterable<ProviderEvent>;

class ScriptedProvider implements Provider {
  readonly id = 'controlled-goals-test';
  readonly requests: ProviderRequest[] = [];
  readonly steps: Step[] = [];
  stream(request: ProviderRequest, { signal }: { signal: AbortSignal }): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    const step = this.steps.shift();
    if (step === undefined) throw new Error('Unexpected controlled model request.');
    return step(request, signal);
  }
}

function response(content: string): Step {
  return async function* () {
    if (content) yield { type: 'content', delta: content };
    const message: AssistantMessage = {
      role: 'assistant', content, reasoning: 'controlled reasoning', toolCalls: [], finishReason: 'stop',
    };
    yield { type: 'turn', message, usage: null };
  };
}

function toolResponse(content: string, toolCalls: readonly ToolCall[]): Step {
  return async function* () {
    if (content) yield { type: 'content', delta: content };
    const message: AssistantMessage = {
      role: 'assistant', content, reasoning: 'controlled reasoning', toolCalls, finishReason: 'tool_calls',
    };
    yield { type: 'turn', message, usage: null };
  };
}

function gatedResponse(gate: Promise<void>): Step {
  return async function* () {
    await gate;
    const message: AssistantMessage = {
      role: 'assistant', content: 'Gated round complete.', reasoning: 'controlled reasoning',
      toolCalls: [], finishReason: 'stop',
    };
    yield { type: 'turn', message, usage: null };
  };
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await condition()) return;
    await delay(5);
  }
  throw new Error('Timed out waiting for condition.');
}

async function fixture(providerOverride?: Provider) {
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-goals-runtime-'));
  const dataDir = join(directory, '.data');
  const db = await openHarnessStore({ dataDir });
  const settings = new SettingsStore({ dataDir, environment: {
    HELMHARNESS_API_KEY: 'fixture-key', HELMHARNESS_BASE_URL: 'https://controlled.example',
  } });
  const provider = new ScriptedProvider();
  const service = createHarnessService({
    store: db.store, settings, dataDir, defaultWorkspace: directory,
    providerFactory: () => providerOverride ?? provider,
  });
  const goals = GoalStore.open({ dataDir });
  const host = createServiceGoalHost(service);
  return {
    directory, dataDir, db, provider, service, goals, host,
    async close() {
      host.dispose();
      goals.close();
      await service.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function proposeResume(f: Awaited<ReturnType<typeof fixture>>, goal: GoalRecord) {
  const { sessionId, goalId, revision } = goal;
  const resultIndex = f.provider.requests.length + 1;
  f.provider.steps.push(toolResponse('', [{
    id: 'propose-resume', name: 'update_goal',
    argumentsJson: JSON.stringify({ goalId, expectedRevision: revision, action: 'resume' }),
  }]), response('Reviewed the result.'), response('Autonomous round.'));
  await f.service.submit({ sessionId, requestId: 'ask-resume', text: 'Propose resuming this goal.' });
  await waitFor(async () => (await f.service.getSession({ sessionId })).approvals.length === 1);
  const [approval] = (await f.service.getSession({ sessionId })).approvals;
  assert.ok(approval);
  assert.equal(approval.toolName, 'update_goal');
  return async () => {
    await f.service.approve({ approvalId: approval.approvalId, decision: 'approve' });
    await waitFor(async () => (await f.service.getSession({ sessionId })).activity.kind === 'idle');
    const result = f.provider.requests[resultIndex]?.messages.findLast(message =>
      message.role === 'tool' && message.toolCallId === 'propose-resume');
    assert.ok(result?.role === 'tool');
    return JSON.parse(result.content) as {
      goal?: GoalRecord; continuation?: { armed: boolean; detail?: string }; error?: { code: string };
    };
  };
}

test('stopping an already paused goal invalidates an outstanding resume approval', async () => {
  const f = await fixture();
  try {
    const { sessionId } = await f.service.createSession({});
    const { goal } = await f.service.createGoal({ sessionId, objective: 'Stay paused', maxRounds: 1 });
    assert.ok(goal);
    const ref = { sessionId, goalId: goal.goalId };
    const { goal: paused } = await f.service.controlGoal({ ...ref, action: 'pause' });
    assert.ok(paused);
    const approve = await proposeResume(f, paused);
    const stopped = await f.service.controlGoal({ ...ref, action: 'stop' });
    const result = await approve();
    assert.equal(result.error?.code, 'GOAL_REVISION_CONFLICT');
    assert.equal(stopped.goal?.revision, paused.revision + 1);
    assert.equal(stopped.goal?.status, 'paused');
    assert.equal(stopped.driver?.lastAction, 'stopped');
    assert.deepEqual(await f.service.getGoal({ sessionId }), stopped);
    assert.equal(f.provider.requests.length, 2);
  } finally { await f.close(); }
});

test('approved tool resume preserves an exhausted blocker exactly like direct control', async () => {
  const f = await fixture();
  try {
    const { sessionId } = await f.service.createSession({});
    f.provider.steps.push(async function* () { throw new Error('Lost the provider response.'); });
    await f.service.createGoal({ sessionId, objective: 'Review the failed round', maxRounds: 1, arm: true });
    await waitFor(async () => (await f.service.getGoal({ sessionId })).goal?.status === 'blocked');
    const { goal } = await f.service.getGoal({ sessionId });
    assert.ok(goal?.blockedReason);
    assert.equal(goal.roundsUsed, goal.maxRounds);
    const approve = await proposeResume(f, goal);
    const result = await approve();
    assert.deepEqual(result.goal, goal);
    assert.equal(result.continuation?.armed, false);
    assert.match(result.continuation?.detail ?? '', /budget-exhausted/u);
    const afterTool = await f.service.getGoal({ sessionId });
    assert.deepEqual(afterTool.goal, goal);
    assert.equal(afterTool.driver?.lastAction, 'budget-exhausted');
    const ref = { sessionId, goalId: goal.goalId };
    const direct = await f.service.controlGoal({ ...ref, action: 'resume', expectedRevision: goal.revision });
    assert.deepEqual(direct, afterTool);
    assert.equal(f.provider.requests.length, 3);

    const { goal: raised } = await f.service.controlGoal({
      ...ref, action: 'budget', maxRounds: 2, expectedRevision: goal.revision,
    });
    assert.ok(raised);
    assert.equal(raised.blockedReason, goal.blockedReason);
    await f.service.controlGoal({ ...ref, action: 'resume', expectedRevision: raised.revision });
    await waitFor(async () => (await f.service.getGoal({ sessionId })).driver?.lastAction === 'budget-exhausted');
    assert.equal(f.provider.requests.length, 4);
  } finally { await f.close(); }
});

test('goal REST reports refused SQLite writes and still cancels the pending autonomous run', async () => {
  const f = await fixture();
  const app = createHttpServer({ service: f.service });
  const db = createDatabaseHandle(join(f.dataDir, GOALS_DATABASE_FILE));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { sessionId } = await f.service.createSession({});
    f.provider.steps.push(async function* (request, signal) {
      signal.addEventListener('abort', release, { once: true });
      yield* gatedResponse(gate)(request, signal);
    });
    await f.service.createGoal({ sessionId, objective: 'Stop despite a storage error', maxRounds: 2, arm: true });
    await waitFor(() => f.provider.requests.length === 1);
    const running = await f.service.getGoal({ sessionId });
    assert.ok(running.goal && running.driver?.pendingRunId);
    const { goalId } = running.goal;
    const runId = running.driver.pendingRunId;
    db.exec(`
      CREATE TRIGGER refuse_stop BEFORE UPDATE OF status ON goals
      WHEN NEW.status IN ('paused', 'cancelled')
      BEGIN SELECT RAISE(ABORT, 'private-trigger-detail'); END;
    `);
    const url = '/api/sessions/' + sessionId + '/goal/control';
    for (const action of ['pause', 'stop', 'cancel']) {
      const denied = await app.inject({ method: 'POST', url, payload: { action, goalId } });
      assert.equal(denied.statusCode, 500);
      assert.equal(denied.json().error.code, 'GOAL_STORE_FAILURE');
      assert.doesNotMatch(denied.body, /private-trigger-detail/u);
      const failed = await f.service.getGoal({ sessionId });
      assert.deepEqual(failed.goal, running.goal);
      assert.equal(failed.driver?.armed, false);
      assert.equal(failed.driver?.lastAction, 'failed');
      assert.doesNotMatch(failed.driver?.lastError ?? '', /private-trigger-detail/u);
    }
    await waitFor(async () => (await f.db.store.getRun(runId))?.status === 'cancelled');
    assert.equal(f.provider.requests.length, 1);
    db.exec('DROP TRIGGER refuse_stop');
    const retried = await app.inject({ method: 'POST', url, payload: { action: 'cancel', goalId } });
    assert.equal(retried.statusCode, 200);
    assert.equal(retried.json().goal.status, 'cancelled');
    assert.equal(retried.json().driver.lastError, null);
  } finally { release(); db.close(); await app.close(); await f.close(); }
});

test('stale controls on a terminal goal cannot cancel its streaming final answer', async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { sessionId } = await f.service.createSession({});
    const { goal } = await f.service.createGoal({ sessionId, objective: 'Verify the result', maxRounds: 2 });
    assert.ok(goal);
    const ref = { sessionId, goalId: goal.goalId };
    f.provider.steps.push(toolResponse('', [{
      id: 'complete-goal', name: 'update_goal', argumentsJson: JSON.stringify({
        goalId: goal.goalId, expectedRevision: goal.revision + 1, action: 'complete',
        summary: 'Verified.', evidence: [{ kind: 'test', summary: 'Controlled check passed.' }],
      }),
    }]), async function* (request, signal) {
      signal.addEventListener('abort', release, { once: true });
      for await (const event of response('Final answer.')(request, signal)) {
        if (event.type === 'turn') await gate;
        yield event;
      }
    });
    await f.service.controlGoal({ ...ref, action: 'resume', expectedRevision: goal.revision });
    await waitFor(() => f.provider.requests.length === 2);
    const streaming = await f.service.getGoal({ sessionId });
    assert.equal(streaming.goal?.status, 'complete');
    assert.equal(streaming.goal?.revision, 3);
    assert.equal(streaming.driver?.lastAction, 'completed');
    assert.ok(streaming.driver?.pendingRunId);
    const runId = streaming.driver.pendingRunId;
    for (const action of ['stop', 'pause', 'cancel'] as const) {
      await assert.rejects(f.service.controlGoal({ ...ref, action }), { code: 'GOAL_TRANSITION_INVALID' });
      assert.deepEqual(await f.service.getGoal({ sessionId }), streaming);
      assert.equal((await f.db.store.getRun(runId))?.status, 'running');
    }
    release();
    await waitFor(async () => (await f.service.getGoal({ sessionId })).driver?.pendingRunId === null);
    assert.equal((await f.db.store.getRun(runId))?.status, 'completed');
    assert.equal((await f.service.getGoal({ sessionId })).driver?.lastAction, 'completed');
    assert.equal((await f.service.getSession({ sessionId })).messages.at(-1)?.content, 'Final answer.');
    assert.equal(f.provider.requests.length, 2);
  } finally { release(); await f.close(); }
});

for (const version of [1, 2]) {
  test('legacy v' + String(version) + ' recovers only admitted goal runs and never dispatches over budget', async () => {
    const f = await fixture();
    let restarted: typeof f.service | undefined;
    let reopened: typeof f.db | undefined;
    try {
      const { sessionId } = await f.service.createSession({});
      const other = await f.service.createSession({});
      const { goal } = await f.service.createGoal({ sessionId, objective: 'At most one round', maxRounds: 1 });
      assert.ok(goal);
      const prefix = 'goal:' + goal.goalId + ':r';
      const text = buildContinuationPrompt(goal, 1);
      // Reproduce a v1/v2 driver admission before its recordRound write.
      // All callers copy the same prompt, including the ordinary user.
      async function submit(owner: string, requestId: string, label?: string) {
        f.provider.steps.push(response('Accepted.'));
        const { run } = await f.service.submit({
          sessionId: owner, requestId, text, ...(label ? { origin: { kind: 'automation' as const, label } } : {}),
        });
        await waitFor(async () => (await f.db.store.getRun(run.runId))?.status === 'completed');
      }
      await submit(sessionId, prefix + '1:e2', '继续目标');
      if (version === 2) await submit(sessionId, prefix + '1:e4', '继续目标');
      await submit(sessionId, prefix + '8:e2');
      await submit(sessionId, prefix + '9:e2', 'Other automation');
      await submit(other.sessionId, prefix + '10:e2', '继续目标');
      await submit(sessionId, 'goal:branch-only:r1:e2', '继续目标');
      const branch = await f.service.forkSession({ sessionId });
      const branchGoal = f.goals.create({
        sessionId: branch.sessionId, goalId: 'branch-only', objective: 'Forked task', sourceRequest: 'Forked task',
      });
      f.host.dispose();
      f.goals.close();
      await f.service.close();
      f.db.close();
      const legacy = createDatabaseHandle(join(f.dataDir, GOALS_DATABASE_FILE));
      try {
        legacy.exec('ALTER TABLE goals DROP COLUMN pending_request_id');
        legacy.pragma('user_version = ' + String(version));
      } finally { legacy.close(); }

      const provider = new ScriptedProvider();
      reopened = await openHarnessStore({ dataDir: f.dataDir });
      restarted = createHarnessService({
        store: reopened.store, settings: new SettingsStore({ dataDir: f.dataDir, environment: {} }),
        dataDir: f.dataDir, defaultWorkspace: f.directory, providerFactory: () => provider,
      });
      assert.deepEqual((await restarted.getGoal({ sessionId: branch.sessionId })).goal, branchGoal);
      const { goal: restored } = await restarted.getGoal({ sessionId });
      assert.ok(restored?.blockedReason);
      assert.equal(restored.status, 'blocked');
      assert.equal(restored.roundsUsed, version === 1 ? 1 : 2);
      assert.equal(restored.maxRounds, 1);
      assert.equal(restored.revision, goal.revision + 1);
      const ref = { sessionId, goalId: goal.goalId, action: 'resume' as const };
      await assert.rejects(restarted.controlGoal({ ...ref, expectedRevision: goal.revision }),
        { code: 'GOAL_REVISION_CONFLICT' });
      const reviewed = await restarted.controlGoal({ ...ref, expectedRevision: restored.revision });
      assert.deepEqual(reviewed.goal, restored);
      assert.equal(reviewed.driver?.lastAction, 'budget-exhausted');
      assert.equal(reviewed.driver?.armed, false);
      assert.equal(provider.requests.length, 0);
    } finally { await restarted?.close(); reopened?.close(); await f.close(); }
  });
}

test('a foreign goal control after restart cannot block the owner from reading or resuming', async () => {
  const f = await fixture();
  let restarted: typeof f.service | undefined;
  let reopened: typeof f.db | undefined;
  try {
    const { sessionId } = await f.service.createSession({});
    const other = await f.service.createSession({});
    const { goal } = await f.service.createGoal({ sessionId, objective: 'Continue after restart', maxRounds: 1 });
    assert.ok(goal);
    f.host.dispose();
    f.goals.close();
    await f.service.close();
    f.db.close();
    reopened = await openHarnessStore({ dataDir: f.dataDir });
    restarted = createHarnessService({
      store: reopened.store, settings: new SettingsStore({ dataDir: f.dataDir, environment: {} }),
      dataDir: f.dataDir, defaultWorkspace: f.directory, providerFactory: () => f.provider,
    });
    await assert.rejects(restarted.controlGoal({
      sessionId: other.sessionId, goalId: goal.goalId, action: 'pause',
    }), { code: 'GOAL_NOT_FOUND' });
    const restored = await restarted.getGoal({ sessionId });
    assert.deepEqual(restored.goal, goal);
    assert.equal(restored.driver?.lastAction, 'idle');
    assert.equal(f.provider.requests.length, 0);
    f.provider.steps.push(response('Owner resumed.'));
    await restarted.controlGoal({ sessionId, goalId: goal.goalId, action: 'resume', expectedRevision: goal.revision });
    await waitFor(async () => (await restarted!.getGoal({ sessionId })).driver?.lastAction === 'budget-exhausted');
    assert.equal(f.provider.requests.length, 1);
  } finally { await restarted?.close(); reopened?.close(); await f.close(); }
});

test('real runtime bridge: driver performs multiple autonomous rounds and stops on evidenced completion', async () => {
  const f = await fixture();
  let driver: GoalDriver | undefined;
  try {
    const session = await f.service.createSession({ title: 'Multi-round goal' });
    const goal = f.goals.create({
      sessionId: session.sessionId,
      objective: 'Produce a verified multi-round result',
      sourceRequest: 'User: keep going until the result is verified.',
      maxRounds: 10,
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
    f.provider.steps.push(response('Round one complete.'), gatedResponse(secondGate));

    driver = new GoalDriver({
      store: f.goals, host: f.host, busyBackoffMs: 10, failureBackoffMs: 10,
      idleWaitTimeoutMs: 20, maxIdleWaits: 100,
    });
    await driver.arm({ sessionId: session.sessionId, goalId: goal.goalId });
    await waitFor(() => f.goals.get(session.sessionId, goal.goalId)?.roundsUsed === 2 && f.provider.requests.length >= 2);
    assert.equal(f.provider.requests.length, 2);

    const latest = f.goals.get(session.sessionId, goal.goalId);
    assert.ok(latest);
    f.goals.update({
      sessionId: session.sessionId, goalId: goal.goalId, expectedRevision: latest.revision,
      action: {
        kind: 'complete',
        summary: 'Two autonomous rounds produced the verified result.',
        evidence: [{
          kind: 'test', summary: 'Both rounds executed through the real runtime bridge and completed.',
          details: 'controlled provider; real SQLite + AgentRuntime',
        }],
      },
    });
    // Completing the goal disarms future rounds immediately. The already
    // admitted turn still owns the session until its final journal commit.
    const settling = await driver.report({ sessionId: session.sessionId, goalId: goal.goalId });
    assert.equal(settling.armed, false);
    assert.equal(settling.status, 'complete');
    assert.ok(settling.pendingRunId);
    releaseSecond();

    await waitFor(async () => {
      const report = await driver!.report({ sessionId: session.sessionId, goalId: goal.goalId });
      return report.status === 'complete' && !report.armed && report.pendingRunId === null;
    });
    const report = await driver.report({ sessionId: session.sessionId, goalId: goal.goalId });
    assert.equal(report.lastAction, 'completed');
    assert.equal(report.roundsUsed, 2);
    assert.equal(f.provider.requests.length, 2);
    for (const request of f.provider.requests) {
      const last = request.messages.at(-1);
      assert.equal(last?.role, 'user');
      assert.equal(typeof last?.content === 'string' && last.content.includes('persistent goal'), true);
    }
    const view = await f.service.getSession({ sessionId: session.sessionId });
    assert.equal(view.activity.kind, 'idle');
    assert.equal((await f.db.store.getRun(settling.pendingRunId))?.status, 'completed');
    assert.equal(view.messages.filter(message => message.role === 'user').length, 2);
    assert.equal(view.messages.filter(message => message.role === 'assistant').length, 2);
    const persisted = f.goals.get(session.sessionId, goal.goalId);
    assert.ok(persisted);
    assert.equal(persisted.status, 'complete');
    assert.equal(persisted.evidence.length, 1);
    assert.equal(persisted.completionSummary, 'Two autonomous rounds produced the verified result.');
    await delay(40);
    assert.equal(f.provider.requests.length, 2);
  } finally {
    await driver?.dispose();
    await f.close();
  }
});

test('real runtime bridge: driver waits for a user run before continuing and keeps request ordering', async () => {
  const f = await fixture();
  let driver: GoalDriver | undefined;
  try {
    const session = await f.service.createSession({ title: 'Session mutex' });
    const goal = f.goals.create({
      sessionId: session.sessionId,
      objective: 'Continue after the user run',
      sourceRequest: 'User: run this now and then continue the goal.',
      maxRounds: 1,
    });
    let releaseUser!: () => void;
    const userGate = new Promise<void>(resolve => { releaseUser = resolve; });
    f.provider.steps.push(gatedResponse(userGate), response('Goal round complete.'));

    await f.service.submit({ sessionId: session.sessionId, requestId: 'user-run-1', text: 'User task first.' });
    driver = new GoalDriver({
      store: f.goals, host: f.host, busyBackoffMs: 10, failureBackoffMs: 10,
      idleWaitTimeoutMs: 20, maxIdleWaits: 100,
    });
    await driver.arm({ sessionId: session.sessionId, goalId: goal.goalId });
    await delay(100);
    assert.equal(f.provider.requests.length, 1);
    const before = await f.service.events({ sessionId: session.sessionId });
    const beforeUserRequests = before
      .filter(record => record.event.type === 'message.user')
      .map(record => record.event.type === 'message.user' ? record.event.requestId : null)
      .filter((value): value is string => typeof value === 'string');
    assert.deepEqual(beforeUserRequests, ['user-run-1']);

    releaseUser();
    await waitFor(() => f.goals.get(session.sessionId, goal.goalId)?.roundsUsed === 1);
    await waitFor(async () => (await driver!.report({
      sessionId: session.sessionId, goalId: goal.goalId,
    })).lastAction === 'budget-exhausted');
    const report = await driver.report({ sessionId: session.sessionId, goalId: goal.goalId });
    assert.equal(report.armed, false);
    assert.equal(report.roundsUsed, 1);
    assert.equal(report.status, 'active');
    assert.equal(f.provider.requests.length, 2);

    const journal = await f.service.events({ sessionId: session.sessionId });
    const userRequests = journal
      .filter(record => record.event.type === 'message.user')
      .map(record => record.event.type === 'message.user' ? record.event.requestId : null)
      .filter((value): value is string => typeof value === 'string');
    assert.deepEqual(userRequests, ['user-run-1', 'goal:' + goal.goalId + ':r1:e1']);
  } finally {
    await driver?.dispose();
    await f.close();
  }
});

test('real runtime bridge: create_goal/get_goal tools execute through the ToolRegistry with real SQLite', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-goals-tools-'));
  const dataDir = join(directory, '.data');
  const db = await openHarnessStore({ dataDir });
  const goals = GoalStore.open({ dataDir });
  const provider = new ScriptedProvider();
  let runtime: ReturnType<typeof createRuntime> | undefined;
  try {
    const session = await db.store.createSession({ cwd: directory, title: 'Goal tools' });
    const tools = createCompositeTools([
      createLocalTools({ workspace: directory }),
      createGoalTools(goals),
    ]);
    runtime = createRuntime({ store: db.store, provider, tools });
    provider.steps.push(
      toolResponse('Creating the goal.', [{
        id: 'call-create', name: 'create_goal',
        argumentsJson: JSON.stringify({
          objective: 'Tool-created persistent goal',
          userRequest: 'User: create a persistent goal for this session.',
          maxRounds: 6,
        }),
      }]),
      toolResponse('Reading it back.', [{
        id: 'call-get', name: 'get_goal', argumentsJson: '{}',
      }]),
      response('Goal created and read.'),
    );
    const handle = await runtime.submit({
      sessionId: session.sessionId, requestId: 'goal-tool-run',
      text: 'Create a persistent goal and read it back.',
    });
    const outcome = await handle.done;
    assert.equal(outcome.status, 'completed');

    const goal = goals.getOpen(session.sessionId);
    assert.ok(goal);
    assert.equal(goal.objective, 'Tool-created persistent goal');
    assert.equal(goal.maxRounds, 6);
    assert.equal(goal.status, 'active');

    const events = await db.store.listEvents({ sessionId: session.sessionId });
    const toolFinished = events.filter(record => record.event.type === 'tool.finished');
    assert.equal(toolFinished.length, 2);
    const getResult = toolFinished.find(record =>
      record.event.type === 'tool.finished' && record.event.toolName === 'get_goal');
    assert.ok(getResult);
    if (getResult?.event.type !== 'tool.finished') throw new Error('missing get_goal result');
    const parsed = JSON.parse(getResult.event.message.content) as { goal: { goalId: string } };
    assert.equal(parsed.goal.goalId, goal.goalId);
    assert.equal(goals.list(session.sessionId).length, 1);
  } finally {
    await runtime?.close();
    goals.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
for (const failure of ['lost headers', 'usage without finish', 'truncated answer'] as const) {
  test('production goal blocks until explicit resume after ' + failure, async () => {
    let dispatches = 0;
    let allowResume = false;
    const f = await fixture(createDeepSeekProvider({
      apiKey: 'stub', baseURL: 'https://fixture.invalid/v1', maxRetries: 0,
      async fetch() {
        dispatches++;
        if (!allowResume && failure === 'lost headers') throw new TypeError('Simulated loss before headers');
        const chunks: unknown[] = [];
        if (allowResume || failure === 'truncated answer') {
          chunks.push({ choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] });
          chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: allowResume ? 'stop' : 'length' }] });
        }
        chunks.push({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 23, total_tokens: 123 } });
        return new Response([...chunks.map(chunk => 'data: ' + JSON.stringify(chunk)), 'data: [DONE]', ''].join('\n\n'),
          { headers: { 'content-type': 'text/event-stream' } });
      },
    }));
    try {
      const { sessionId } = await f.service.createSession({});
      const { goal } = await f.service.createGoal({ sessionId, objective: 'Verify dispatch limits', maxRounds: 2, arm: true });
      assert.ok(goal);
      await waitFor(async () => (await f.service.getGoal({ sessionId })).driver?.armed === false);
      const paused = await f.service.getGoal({ sessionId });
      assert.equal(paused.driver?.lastAction, 'blocked');
      assert.equal(paused.goal?.roundsUsed, 1);
      assert.equal(f.goals.get(sessionId, goal.goalId)?.status, 'blocked');
      assert.equal(dispatches, 1);
      const records = await f.service.events({ sessionId });
      assert.equal(records.some(row => row.event.type === 'provider.retrying'), false);
      const terminal = records.find(row => row.event.type === 'run.status' && row.event.status === 'failed')?.event;
      assert.ok(terminal?.type === 'run.status');
      assert.equal(terminal.error?.code, failure === 'lost headers' ? 'provider_network'
        : failure === 'usage without finish' ? 'provider_protocol' : 'INCOMPLETE_RESPONSE');

      assert.ok(paused.goal);
      await assert.rejects(f.service.controlGoal({
        sessionId, goalId: goal.goalId, action: 'resume', expectedRevision: goal.revision,
      }), { code: 'GOAL_REVISION_CONFLICT' });
      assert.deepEqual(await f.service.getGoal({ sessionId }), paused);
      assert.equal(dispatches, 1);

      allowResume = true;
      await f.service.controlGoal({
        sessionId, goalId: goal.goalId, action: 'resume', expectedRevision: paused.goal.revision,
      });
      await waitFor(async () => (await f.service.getGoal({ sessionId })).driver?.lastAction === 'budget-exhausted');
      assert.equal(dispatches, 2);
      assert.equal(f.goals.get(sessionId, goal.goalId)?.roundsUsed, 2);
    } finally { await f.close(); }
  });
}

test('duplicate host submits for the same run share one completion promise', async () => {
  const f = await fixture();
  try {
    const session = await f.service.createSession({ title: 'Duplicate submit' });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.provider.steps.push(gatedResponse(gate));
    const input = { sessionId: session.sessionId, requestId: 'duplicate-goal-round', text: 'Round once.' };
    const first = await f.host.submit(input);
    const second = await f.host.submit(input);
    assert.equal(second.runId, first.runId);
    assert.equal(second.requestId, first.requestId);
    release();
    const outcomes = await Promise.all([first.done, second.done]);
    assert.deepEqual(outcomes, [
      { status: 'completed', error: null },
      { status: 'completed', error: null },
    ]);
    const after = await f.host.submit(input);
    assert.deepEqual(await after.done, { status: 'completed', error: null });
  } finally { await f.close(); }
});

test('host dispose settles pending completions and wakes waiters as aborted', async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const session = await f.service.createSession({ title: 'Dispose settlement' });
    f.provider.steps.push(gatedResponse(gate));
    const handle = await f.host.submit({ sessionId: session.sessionId, requestId: 'dispose-round', text: 'Round.' });
    const controller = new AbortController();
    const waiting = f.host.waitOrEvents({
      sessionId: session.sessionId, timeoutMs: 60_000, signal: controller.signal,
    });
    f.host.dispose();
    assert.deepEqual(await handle.done, {
      status: 'interrupted',
      error: 'Goal host was disposed before the run finished.',
    });
    assert.deepEqual(await waiting, { kind: 'aborted' });
    assert.deepEqual(await f.host.waitOrEvents({
      sessionId: session.sessionId, timeoutMs: 1000, signal: controller.signal,
    }), { kind: 'aborted' });
  } finally {
    release();
    await f.close();
  }
});
test('production control: create arms the real driver and resume actually arms it again', async () => {
  const f = await fixture();
  let driver: GoalDriver | undefined;
  try {
    const session = await f.service.createSession({ title: 'Control wiring' });
    f.provider.steps.push(async function* (_request, signal) {
      await delay(60_000, undefined, { signal });
      yield { type: 'content', delta: 'unreachable' };
    });
    driver = new GoalDriver({
      store: f.goals, host: f.host, busyBackoffMs: 10, failureBackoffMs: 10,
      idleWaitTimeoutMs: 20, maxIdleWaits: 100,
    });
    const tools = createGoalTools(f.goals, createDriverGoalControl(driver));
    const createArgs = {
      objective: 'Wire production continuation', userRequest: 'User: keep working across rounds.',
      maxRounds: 2,
    };
    const created = await tools.execute(
      await tools.prepare(
        { id: 'control-create', name: 'create_goal', argumentsJson: JSON.stringify(createArgs) },
        createArgs,
      ),
      { runId: 'tool-run', sessionId: session.sessionId, toolCallId: 'control-create', signal: new AbortController().signal },
    );
    const createdBody = JSON.parse(created.content) as {
      goal: { goalId: string; revision: number };
      continuation: { armed: boolean };
    };
    assert.equal(createdBody.continuation.armed, true);
    await waitFor(() => f.goals.get(session.sessionId, createdBody.goal.goalId)?.roundsUsed === 1);
    await waitFor(() => f.provider.requests.length === 1);

    await driver.pause({ sessionId: session.sessionId, goalId: createdBody.goal.goalId });
    const paused = f.goals.get(session.sessionId, createdBody.goal.goalId);
    assert.ok(paused);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.roundsUsed, 1);
    f.provider.steps.push(response('Second round complete.'));

    const resumeArgs = {
      goalId: createdBody.goal.goalId, expectedRevision: paused.revision, action: 'resume',
    };
    const resumed = await tools.execute(
      await tools.prepare(
        { id: 'control-resume', name: 'update_goal', argumentsJson: JSON.stringify(resumeArgs) },
        resumeArgs,
      ),
      { runId: 'tool-run', sessionId: session.sessionId, toolCallId: 'control-resume', signal: new AbortController().signal },
    );
    const resumedBody = JSON.parse(resumed.content) as {
      continuation: { armed: boolean };
    };
    assert.equal(resumedBody.continuation.armed, true);
    await waitFor(async () => (await driver!.report({
      sessionId: session.sessionId, goalId: createdBody.goal.goalId,
    })).lastAction === 'budget-exhausted');
    const report = await driver.report({ sessionId: session.sessionId, goalId: createdBody.goal.goalId });
    assert.equal(report.roundsUsed, 2);
    assert.equal(report.armed, false);
    assert.equal(report.status, 'active');
  } finally {
    await driver?.dispose();
    await f.close();
  }
});

test('host disposal while submit is returning settles the late completion instead of registering a new waiter', async () => {
  const f = await fixture();
  let releaseSubmit = () => {};
  let releaseRun = () => {};
  let accepted = () => {};
  const submitted = new Promise<void>(resolve => { accepted = resolve; });
  const submitGate = new Promise<void>(resolve => { releaseSubmit = resolve; });
  const runGate = new Promise<void>(resolve => { releaseRun = resolve; });
  const host = createServiceGoalHost({ ...f.service, async submit(input) {
    const result = await f.service.submit(input);
    accepted();
    await submitGate;
    return result;
  } });
  try {
    const { sessionId } = await f.service.createSession({});
    f.provider.steps.push(gatedResponse(runGate));
    const pending = host.submit({ sessionId, requestId: 'late-submit', text: 'Start work.' });
    await submitted;
    host.dispose();
    releaseSubmit();
    const handle = await pending;
    const outcome = await Promise.race([handle.done, delay(1000).then(() => 'unsettled')]);
    assert.deepEqual(outcome, { status: 'interrupted', error: 'Goal host was disposed before the run finished.' });
  } finally { host.dispose(); releaseSubmit(); releaseRun(); await f.close(); }
});
