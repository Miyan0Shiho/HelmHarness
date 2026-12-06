import assert from 'node:assert/strict'
import test from 'node:test'
import {
  goalActionAvailability,
  goalBudgetIssue,
  goalDisplayState,
  goalRoundRatio,
  type GoalDriverReport,
  type GoalRecord,
  type GoalView,
} from '../shared/goal-contract.ts'
import { goalViewSchema } from '../src/goals/api.ts'
import { controlSuccessText, driverActionLabel, statusHint, statusMeta } from '../src/goals/display.ts'

function goal(patch: Partial<GoalRecord> = {}): GoalRecord {
  const now = Date.UTC(2026, 11, 6, 8, 0, 0)
  return {
    goalId: 'goal-1234',
    sessionId: 'session-1',
    objective: '完成持续目标控制面板',
    sourceRequest: '用户明确要求持续工作',
    status: 'active',
    revision: 7,
    roundsUsed: 3,
    maxRounds: 20,
    createdAt: now - 60_000,
    updatedAt: now,
    progress: [{ at: now - 10_000, note: '已完成入口。' }],
    blockers: [],
    evidence: [{ at: now - 20_000, kind: 'test', summary: 'fixture 契约通过。', details: null }],
    completionSummary: null,
    blockedReason: null,
    ...patch,
  }
}

function driver(patch: Partial<GoalDriverReport> = {}): GoalDriverReport {
  return {
    goalId: 'goal-1234',
    sessionId: 'session-1',
    armed: true,
    status: 'active',
    revision: 7,
    roundsUsed: 3,
    maxRounds: 20,
    pendingRunId: null,
    lastAction: 'waiting',
    lastError: null,
    lastEventAt: Date.UTC(2026, 11, 6, 8, 0, 0),
    ...patch,
  }
}

function view(patch: Partial<GoalRecord> = {}, driverPatch: Partial<GoalDriverReport> = {}): GoalView {
  const record = goal(patch)
  return { goal: record, driver: driver({ ...driverPatch, status: record.status, revision: record.revision }) }
}

test('display state separates durable status from the armed driver', () => {
  assert.equal(goalDisplayState(undefined), 'none')
  assert.equal(goalDisplayState({ goal: null, driver: null }), 'none')
  assert.equal(goalDisplayState(view()), 'active')
  assert.equal(goalDisplayState(view({}, { armed: false, lastAction: 'idle' })), 'unarmed')
  assert.equal(goalDisplayState(view({ roundsUsed: 20 })), 'exhausted')
  assert.equal(goalDisplayState(view({ status: 'paused' }, { armed: false })), 'paused')
  assert.equal(goalDisplayState(view({ status: 'blocked' }, { armed: false })), 'blocked')
  assert.equal(goalDisplayState(view({ status: 'complete' }, { armed: false })), 'complete')
  // Completion wins over a stale budget that happens to be exhausted.
  assert.equal(goalDisplayState(view({ status: 'complete', roundsUsed: 20 }, { armed: false })), 'complete')
})

test('action availability never offers resume on an exhausted budget', () => {
  assert.deepEqual(goalActionAvailability(view()), { resume: false, pause: true, stop: true, budget: true })
  assert.deepEqual(goalActionAvailability(view({}, { armed: false })), { resume: true, pause: false, stop: true, budget: true })
  assert.deepEqual(goalActionAvailability(view({ roundsUsed: 20 })), { resume: false, pause: false, stop: false, budget: true })
  assert.deepEqual(goalActionAvailability(view({ status: 'paused' }, { armed: false })), { resume: true, pause: false, stop: false, budget: true })
  assert.deepEqual(goalActionAvailability(view({ status: 'blocked' }, { armed: false })), { resume: true, pause: false, stop: true, budget: true })
  assert.deepEqual(goalActionAvailability(view({ status: 'complete' }, { armed: false })), { resume: false, pause: false, stop: false, budget: false })
  assert.deepEqual(goalActionAvailability(null), { resume: false, pause: false, stop: false, budget: false })
})

test('round ratio and budget validation stay bounded', () => {
  assert.equal(goalRoundRatio(view({ roundsUsed: 0 })), 0)
  assert.equal(goalRoundRatio(view({ roundsUsed: 10 })), 0.5)
  assert.equal(goalRoundRatio(view({ roundsUsed: 99, maxRounds: 20 })), 1)
  assert.equal(goalBudgetIssue(1, 0), null)
  assert.equal(goalBudgetIssue(1000, 3), null)
  assert.match(goalBudgetIssue(0, 3) ?? '', /1–1000/u)
  assert.match(goalBudgetIssue(1001, 3) ?? '', /1–1000/u)
  assert.match(goalBudgetIssue(2, 3) ?? '', /低于已用轮次/u)
  assert.match(goalBudgetIssue(1.5, 3) ?? '', /整数/u)
})

test('status vocabulary names armed and disarmed separately', () => {
  assert.equal(statusMeta('active').label, '续行中')
  assert.equal(statusMeta('unarmed').label, '未续行')
  assert.equal(statusMeta('exhausted').label, '预算用尽')
  assert.equal(statusMeta('complete').tag, 'success')
  assert.equal(driverActionLabel('budget-exhausted'), '预算用尽')
  assert.match(statusHint(view({}, { armed: false, lastAction: 'failed' })), /失败/u)
  assert.match(statusHint(view({ roundsUsed: 20 })), /提高预算/u)
  assert.match(statusHint({ goal: null, driver: null }), /读取不会启动续行/u)
  assert.equal(controlSuccessText('budget', view({ maxRounds: 9 })), '预算已更新为 9 轮。')
})

test('GoalView schema accepts the service projection and rejects bad budgets', () => {
  const parsed = goalViewSchema.parse(view())
  assert.equal(parsed.goal?.goalId, 'goal-1234')
  assert.equal(parsed.driver?.armed, true)
  const complete = goalViewSchema.parse(view({
    status: 'complete',
    completionSummary: '已完成并验证。',
    evidence: [{ at: 1, kind: 'e2e', summary: '真实操作通过。', details: 'screenshot' }],
  }))
  assert.equal(complete.goal?.status, 'complete')
  assert.equal(goalViewSchema.parse({ goal: null, driver: null }).goal, null)
  assert.throws(() => goalViewSchema.parse(view({ maxRounds: 0 })))
  assert.throws(() => goalViewSchema.parse({ goal: null }))
})
