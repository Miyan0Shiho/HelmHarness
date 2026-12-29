import type { GoalDriverReport, GoalRef } from './driver.ts';
import type { GoalControlOutcome, GoalToolControl } from './tools.ts';

/** The driver operations a production tool control needs. */
export interface GoalContinuationController {
  arm(ref: GoalRef): Promise<GoalDriverReport>;
  resume(ref: GoalRef & { readonly expectedRevision: number }): Promise<GoalDriverReport>;
}

function continuation(report: GoalDriverReport): GoalControlOutcome {
  if (report.armed) {
    return { armed: true, detail: 'driver armed; last action: ' + report.lastAction };
  }
  const reason = report.lastError === null ? report.lastAction : report.lastAction + ': ' + report.lastError;
  return { armed: false, detail: 'driver not armed; ' + reason };
}

/**
 * Standard production wiring: create_goal arms the driver only after the goal
 * is durably stored, and update_goal action=resume actually resumes+arms it.
 * Tool execution therefore reports the same armed state the driver holds.
 *
 * Pause/complete deliberately have no hook: the store observer stops future
 * rounds without awaiting cancellation of the run that is executing the tool.
 */
export function createDriverGoalControl(driver: GoalContinuationController): GoalToolControl {
  return {
    onCreated: async goal => continuation(await driver.arm({
      sessionId: goal.sessionId, goalId: goal.goalId,
    })),
    onResumed: async goal => continuation(await driver.resume({
      sessionId: goal.sessionId, goalId: goal.goalId, expectedRevision: goal.revision,
    })),
  };
}
