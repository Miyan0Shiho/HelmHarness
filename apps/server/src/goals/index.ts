/**
 * Persistent goals: independent SQLite store, session-scoped tools, and the
 * autonomous continuation driver.
 *
 * The main composition root owns wiring: open GoalStore inside the existing
 * data directory/instance ownership, compose createGoalTools(store, control)
 * with the other registries using tools/composite.ts, and construct a
 * GoalDriver with the service host. Everything is disarmed by default after a
 * process restart.
 */
export {
  DEFAULT_GOAL_MAX_ROUNDS,
  GOAL_STATUSES,
  GoalStoreError,
  MAX_GOAL_ROUNDS,
} from './types.ts';
export type {
  CreateGoalInput,
  GoalErrorCode,
  GoalEvidence,
  GoalEvidenceInput,
  GoalProgressEntry,
  GoalRecord,
  GoalStatus,
  GoalUpdateAction,
  RecordGoalRoundInput,
  SetGoalBudgetInput,
  UpdateGoalInput,
} from './types.ts';
export { GOALS_DATABASE_FILE, GOAL_SCHEMA_VERSION, GoalStore, type GoalStoreOptions } from './store.ts';
export {
  GOAL_TOOL_DEFINITIONS,
  GOAL_TOOL_DEFINITIONS_BY_NAME,
  GoalToolRegistry,
  createGoalTools,
} from './tools.ts';
export type {
  GoalContinuationState,
  GoalControlOutcome,
  GoalToolControl,
} from './tools.ts';
export {
  GoalDriver,
  buildContinuationPrompt,
} from './driver.ts';
export type {
  GoalDriverAction,
  GoalDriverEvent,
  GoalDriverOptions,
  GoalDriverReport,
  GoalHostEvent,
  GoalHostIdleState,
  GoalHostPort,
  GoalHostUpdate,
  GoalRef,
  GoalRunHandle,
  GoalRunOutcome,
  GoalSubmitInput,
  GoalWaitInput,
} from './driver.ts';
export { ServiceGoalHost, createServiceGoalHost } from './service-host.ts';
export { createDriverGoalControl } from './control.ts';
export type { GoalContinuationController } from './control.ts';
