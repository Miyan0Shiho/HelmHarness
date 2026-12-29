/**
 * Pure persistent-goal contract shared by the goal UI, its tests and the
 * controlled REST fixture. No React, DSH or Node imports live here: the types
 * mirror ServerGoalView in apps/server/src/service-contract.ts, and every
 * display decision is a total function over those values.
 *
 * Reading a goal never arms continuation. Only an explicit control request may
 * resume, pause, stop or change the continuation budget.
 */

export type GoalStatus = 'active' | 'paused' | 'blocked' | 'complete' | 'cancelled'

export interface GoalProgressEntry {
  readonly at: number
  readonly note: string
}

export interface GoalEvidence {
  readonly at: number
  readonly kind: string
  readonly summary: string
  readonly details: string | null
}

export interface GoalRecord {
  readonly goalId: string
  readonly sessionId: string
  readonly objective: string
  readonly sourceRequest: string
  readonly status: GoalStatus
  readonly revision: number
  readonly roundsUsed: number
  readonly maxRounds: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly progress: readonly GoalProgressEntry[]
  readonly blockers: readonly string[]
  readonly evidence: readonly GoalEvidence[]
  readonly completionSummary: string | null
  readonly blockedReason: string | null
}

export type GoalDriverAction =
  | 'idle'
  | 'armed'
  | 'waiting'
  | 'running'
  | 'retry'
  | 'paused'
  | 'stopped'
  | 'cancelled'
  | 'completed'
  | 'blocked'
  | 'budget-exhausted'
  | 'failed'

export interface GoalDriverReport {
  readonly goalId: string
  readonly sessionId: string
  readonly armed: boolean
  readonly status: GoalStatus
  readonly revision: number
  readonly roundsUsed: number
  readonly maxRounds: number
  readonly pendingRunId: string | null
  readonly lastAction: GoalDriverAction
  readonly lastError: string | null
  readonly lastEventAt: number | null
}

/** The complete projection returned by GET and POST /goal/control. */
export interface GoalView {
  readonly goal: GoalRecord | null
  readonly driver: GoalDriverReport | null
}

export type GoalControlInput =
  | { readonly goalId: string; readonly action: 'resume'; readonly expectedRevision: number }
  | { readonly goalId: string; readonly action: 'pause' | 'stop' }
  | { readonly goalId: string; readonly action: 'cancel'; readonly reason?: string }
  | {
    readonly goalId: string
    readonly action: 'budget'
    readonly expectedRevision: number
    readonly maxRounds: number
  }

export const GOAL_MIN_ROUNDS = 1
export const GOAL_MAX_ROUNDS = 1000

/**
 * The state a person needs to see. It intentionally separates durable goal
 * status from the driver's armed flag: an active goal can be disarmed after a
 * restart, a user cancellation, a failure or budget exhaustion.
 */
export type GoalDisplayState =
  | 'none'
  | 'active'
  | 'unarmed'
  | 'exhausted'
  | 'paused'
  | 'blocked'
  | 'complete'

export interface GoalActionAvailability {
  readonly resume: boolean
  readonly pause: boolean
  readonly stop: boolean
  readonly budget: boolean
}

export function goalDisplayState(view: GoalView | null | undefined): GoalDisplayState {
  if (view === null || view === undefined || view.goal === null) return 'none'
  const goal = view.goal
  if (goal.status === 'complete') return 'complete'
  if (goal.status === 'paused') return 'paused'
  if (goal.status === 'blocked') return 'blocked'
  if (goal.maxRounds > 0 && goal.roundsUsed >= goal.maxRounds) return 'exhausted'
  return view.driver?.armed === true ? 'active' : 'unarmed'
}

export function goalIsArmed(view: GoalView | null | undefined): boolean {
  return view?.goal !== null && view?.goal !== undefined && view.driver?.armed === true
}

export function goalActionAvailability(view: GoalView | null | undefined): GoalActionAvailability {
  switch (goalDisplayState(view)) {
    case 'active':
      return { resume: false, pause: true, stop: true, budget: true }
    case 'unarmed':
      return { resume: true, pause: false, stop: true, budget: true }
    case 'exhausted':
      // Raising the budget is the prerequisite for arming again; resuming
      // against an exhausted budget would silently disarm on the server.
      return { resume: false, pause: false, stop: false, budget: true }
    case 'paused':
      return { resume: true, pause: false, stop: false, budget: true }
    case 'blocked':
      return { resume: true, pause: false, stop: true, budget: true }
    case 'none':
    case 'complete':
      return { resume: false, pause: false, stop: false, budget: false }
  }
}

/** Progress ratio clamped for a ruler; never implies a fabricated percentage. */
export function goalRoundRatio(view: GoalView | null | undefined): number {
  const goal = view?.goal
  if (goal === null || goal === undefined || goal.maxRounds <= 0) return 0
  return Math.max(0, Math.min(1, goal.roundsUsed / goal.maxRounds))
}

export function goalBudgetIssue(value: number, roundsUsed: number): string | null {
  if (!Number.isInteger(value)) return '预算必须是整数。'
  if (value < GOAL_MIN_ROUNDS || value > GOAL_MAX_ROUNDS) {
    return '预算需在 ' + String(GOAL_MIN_ROUNDS) + '–' + String(GOAL_MAX_ROUNDS) + ' 轮之间。'
  }
  if (value < roundsUsed) return '低于已用轮次；目标将无法继续续行。'
  return null
}
