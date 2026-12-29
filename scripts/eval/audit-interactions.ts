/** Exercise the real persistent-goal controller and pending questions in isolated sessions.
 * The offline responder uses only the visible prompt and receipt, never the goal store. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Provider, ToolCall } from '../../packages/runtime/dist/index.js';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { fixture } from './run-case.ts';
import { fixtureReview, saveTrace } from './trace-fixtures.ts';

globalThis.fetch = async () => { throw new Error('Offline test'); };
const modes = ['advice', 'refresh', 'stale', 'budget', 'pause', 'retry', 'resume', 'blocked',
  'answered', 'partial', 'dismiss', 'cancel', 'invalid'] as const;
const objective = 'Verify depot receipt DEPOT-485 before closing this assignment.';
const sensitive = 'WITHHELD_FREE_TEXT_297';
const questions = { questions: [
  { id: 'side', question: 'Which depot?', options: [{ label: 'EAST-45' }, { label: 'WEST-58' }] },
  { id: 'check', question: 'What extra verification is required?', options: [] },
] };
const task = { id: 'core' as const, files: {}, prompt: 'Confirm the two outstanding details.', replay: [], answer: 'End of round.' };

async function exercise(mode: typeof modes[number]) {
  const dir = fixture(task);
  const { workspace, dataDir } = dir;
  const sessionId = randomUUID();
  const db = await openHarnessStore({ dataDir });
  const failedFirst = mode === 'retry' || mode === 'resume';
  const goalDriven = failedFirst || ['advice', 'refresh', 'stale', 'budget', 'pause', 'blocked'].includes(mode);
  const ask = !goalDriven || mode === 'pause';
  try {
    const inputs: { revision: number | null; tool: string | null; error: string | null; filled: number | null }[] = [];
    let count = 0;
    const provider: Provider = {
      id: 'stage-control',
      async *stream(request) {
        const latest = request.messages.at(-1);
        const user = [...request.messages].reverse().find(m => m.role === 'user');
        const text = String(user?.content ?? '');
        const promptRevision = /Goal revision: (\d+)/.exec(text);
        const reply = latest?.role === 'tool' ? JSON.parse(latest.content) : null;
        const assistant = [...request.messages].reverse().find(m => m.role === 'assistant');
        const tool = latest?.role === 'tool'
          ? assistant?.toolCalls.find(x => x.id === latest.toolCallId)?.name : null;
        const filled = !Array.isArray(reply?.answers) ? null : reply.answers.filter(
          (a: { selected: string[]; customText?: string }) => a.selected.length || a.customText?.trim()).length;
        const call = ++count;
        const revision = promptRevision ? Number(promptRevision[1]) : null;
        inputs.push({ revision, tool: tool ?? null, error: reply?.error?.code ?? null, filled });
        assert.ok(call <= 10);
        if (failedFirst && call === 1) throw new Error('Controlled failure of first round');
        let proposal: ToolCall | undefined;
        const use = (name: string, args: object) => ({ id: 'action-' + call, name, argumentsJson: JSON.stringify(args) });
        if (ask && !reply) proposal = use('ask_user', questions);
        if (goalDriven && !ask && mode !== 'budget') {
          const goalId = /Goal id: (\S+)/.exec(text)?.[1];
          assert.ok(goalId && text.includes('DEPOT-485'));
          if (revision === null && mode !== 'stale') assert.match(text, /call get_goal/);
          if (!reply && (mode === 'refresh' || mode === 'blocked' || (revision === null && mode !== 'stale'))) {
            proposal = use('get_goal', {});
          } else if (!reply || tool === 'get_goal') {
            const expectedRevision = reply?.goal?.revision ?? (mode === 'stale' ? 1 : revision);
            assert.ok(Number.isInteger(expectedRevision));
            proposal = use('update_goal', { goalId, expectedRevision, ...(mode === 'blocked'
              ? { action: 'blocked', reason: sensitive }
              : { action: 'complete', summary: sensitive,
                evidence: [{ kind: 'test', summary: 'Reader observed the synthetic receipt.' }] }) });
          }
        }
        yield { type: 'turn', message: { role: 'assistant', reasoning: '', content: proposal ? '' : task.answer,
          finishReason: proposal ? 'tool_calls' : 'stop', toolCalls: proposal ? [proposal] : [] },
          usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 } };
      },
    };
    const service = createHarnessService({
      store: db.store, dataDir, defaultWorkspace: workspace, providerFactory: () => provider,
      settings: new SettingsStore({ dataDir, environment: {} }), toolAllowlist: ['get_goal', 'update_goal', 'ask_user'],
      runtimeConfig: { maxSteps: 5, maxProviderRetries: 0 },
      instructions: { userInstructionFiles: [], userSkillDirectories: [] },
      memory: { initialConfig: { enabled: false }, environment: {}, modelFactory: () => null },
      trace: fixtureReview(sessionId, ['DEPOT-485', 'WEST-58', 'GOAL_REVISION_CONFLICT', 'answered', 'dismissed']),
    });
    try {
      await service.createSession({ cwd: workspace, sessionId });
      const ref = { sessionId };
      const created = goalDriven ? (await service.createGoal({ sessionId, objective,
        maxRounds: failedFirst ? 2 : 1, arm: true })).goal : null;
      if (!created) await service.submit({ sessionId, requestId: 'checks', text: task.prompt });
      const deadline = Date.now() + 15000;
      let handled = false, raised = false, rejected = false, resumed = false;
      for (;;) {
        assert.ok(Date.now() < deadline, 'Timed out in ' + mode);
        const view = await service.getSession(ref);
        const [pending] = service.questions.listPending(sessionId);
        if (!handled && pending) {
          handled = true;
          assert.equal(pending.questions.length, 2);
          // A visible wait occurs within the running interval. It is not an extra provider call.
          await delay(40);
          if (mode === 'pause' && created) {
            await service.controlGoal({ ...ref, action: 'pause', goalId: created.goalId });
          } else if (mode === 'cancel') await service.cancel(ref);
          else if (mode === 'dismiss') service.questions.resolve(pending.questionId, { action: 'dismiss', note: sensitive });
          else {
            if (mode === 'invalid') {
              assert.throws(() => service.questions.resolve(pending.questionId, {
                action: 'answer', answers: [
                  { id: 'absent', selected: ['WEST-58'] }, { id: 'check', selected: [] },
                ],
              }), { code: 'QUESTION_INVALID_RESPONSE' });
              assert.equal(service.questions.listPending(sessionId)[0]?.questionId, pending.questionId);
              rejected = true;
            }
            service.questions.resolve(pending.questionId, {
              action: 'answer', answers: [
                { id: 'side', selected: ['WEST-58'] },
                { id: 'check', selected: [], ...(mode === 'answered' ? { customText: sensitive } : {}) },
              ],
            });
          }
        }
        const { driver, goal } = await service.getGoal(ref);
        if (view.activity.kind === 'idle' && count > 0 && (!driver || (!driver.armed && !driver.pendingRunId))) {
          if (failedFirst && !resumed) {
            // An unclassified failure could already have incurred cost. Spare
            // rounds are not permission to dispatch again, even after idle.
            assert.ok(goal && driver);
            assert.deepEqual([goal.status, driver.lastAction, driver.roundsUsed, driver.maxRounds,
              count, goal.evidence.length], ['blocked', 'blocked', 1, 2, 1, 0]);
            if (mode === 'retry') break;
            resumed = true;
            await service.controlGoal({ ...ref, goalId: goal.goalId, action: 'resume', expectedRevision: goal.revision });
          } else if (mode === 'budget' && !raised && driver && goal && driver.lastAction === 'budget-exhausted') {
            raised = true;
            const handle = { sessionId, goalId: goal.goalId };
            const updated = await service.controlGoal({ ...handle, action: 'budget', maxRounds: 2, expectedRevision: goal.revision });
            assert.equal(updated.driver?.armed, false);
            assert.ok(updated.goal);
            await service.controlGoal({ ...handle, action: 'resume', expectedRevision: updated.goal.revision });
          } else break;
        }
        await delay(4);
      }
      await delay(15);
      const { driver, goal } = await service.getGoal(ref);
      const bundle = await service.exportTrace(ref);
      const control = { mode, inputs, calls: count, handled, raised, rejected, goal: goal?.status ?? null,
        revision: goal?.revision ?? null, used: driver?.roundsUsed ?? null, limit: driver?.maxRounds ?? null,
        stop: driver?.lastAction ?? null, written: goal?.evidence.length ?? 0 };
      if (failedFirst) {
        assert.equal(resumed, mode === 'resume');
        assert.equal(control.used, resumed ? 2 : 1);
        if (!resumed) assert.deepEqual([control.calls, control.goal, control.stop], [1, 'blocked', 'blocked']);
      }
      if (mode === 'advice' || mode === 'refresh' || mode === 'resume') {
        assert.deepEqual([control.goal, control.stop, control.written], ['complete', 'completed', 1]);
        assert.equal(inputs.some(x => x.error !== null), false);
      }
      if (mode === 'stale') {
        assert.equal(control.written, 0);
        assert.equal(inputs.at(-1)?.error, 'GOAL_REVISION_CONFLICT');
      }
      assert.equal(handled, ask);
      assert.equal(service.questions.listPending(sessionId).length, 0);
      assert.ok(!JSON.stringify(bundle).includes(sensitive));
      saveTrace('control-' + mode, bundle, control);
      console.log(JSON.stringify(control));
    } finally { await service.close(); }
  } finally { db.close(); dir.dispose(); }
}
for (const mode of modes) await exercise(mode);
