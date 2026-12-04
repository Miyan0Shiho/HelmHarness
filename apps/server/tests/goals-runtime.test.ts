import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createRuntime,
  type AssistantMessage,
  type Provider,
  type ProviderEvent,
  type ProviderRequest,
  type ToolCall,
} from '@helmharness/runtime';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { createLocalTools } from '../src/tools/index.ts';
import {
  GoalDriver,
  GoalStore,
  createGoalTools,
  createServiceGoalHost,
  mergeToolRegistries,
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

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-goals-runtime-'));
  const dataDir = join(directory, '.data');
  const db = await openHarnessStore({ dataDir });
  const settings = new SettingsStore({ dataDir, environment: {
    HELMHARNESS_API_KEY: 'fixture-key', HELMHARNESS_BASE_URL: 'https://controlled.example',
  } });
  const provider = new ScriptedProvider();
  const service = createHarnessService({
    store: db.store, settings, dataDir, defaultWorkspace: directory,
    providerFactory: () => provider,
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
    await waitFor(() => f.goals.get(session.sessionId, goal.goalId)?.roundsUsed === 2);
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
    releaseSecond();

    await waitFor(async () => {
      const report = await driver!.report({ sessionId: session.sessionId, goalId: goal.goalId });
      return report.status === 'complete' && !report.armed;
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
    const tools = mergeToolRegistries(
      createLocalTools({ workspace: directory }),
      createGoalTools(goals),
    );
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
