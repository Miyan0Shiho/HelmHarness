import type { RunStatus } from '@helmharness/runtime';
import { GoalStoreError, type GoalRecord } from './types.ts';
import type { GoalStore } from './store.ts';

/** Result of one continuation run, as observed by the host port. */
export interface GoalRunOutcome {
  readonly status: RunStatus;
  readonly error: string | null;
  /** Only a trusted host that can prove no dispatch or effects may opt in. */
  readonly retryableBeforeDispatch?: true;
}

export interface GoalSubmitInput {
  readonly sessionId: string;
  readonly requestId: string;
  readonly text: string;
}

export interface GoalRunHandle {
  readonly runId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly duplicate: boolean;
  /** Resolves on a terminal run status; never rejects for a normal run failure. */
  readonly done: Promise<GoalRunOutcome>;
}

export interface GoalHostIdleState {
  readonly idle: boolean;
  readonly activeRunId: string | null;
  readonly compactionId: string | null;
}

export interface GoalHostEvent {
  readonly type: string;
  readonly seq: number | null;
}

export type GoalHostUpdate =
  | { readonly kind: 'timeout' }
  | { readonly kind: 'idle' }
  | {
    readonly kind: 'run-finished';
    readonly sessionId: string;
    readonly runId: string;
    readonly status: RunStatus;
  }
  | { readonly kind: 'events'; readonly events: readonly GoalHostEvent[] }
  | { readonly kind: 'aborted' };

export interface GoalWaitInput {
  readonly sessionId: string;
  readonly afterSeq?: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

/**
 * The only boundary through which the goal driver starts and observes real
 * agent runs. The host owns session mutual exclusion; the driver observes it
 * with inspectIdle and never bypasses the runtime's submit path.
 */
export interface GoalHostPort {
  /** SESSION_BUSY and COMPACTION_BUSY certify rejection before admission. All other errors are indeterminate. */
  submit(input: GoalSubmitInput): Promise<GoalRunHandle>;
  /** Wait for a session event, idle, timeout or abort without busy polling. */
  waitOrEvents(input: GoalWaitInput): Promise<GoalHostUpdate>;
  inspectIdle(sessionId: string): Promise<GoalHostIdleState>;
  /** Stop the continuation run owned by this driver. Must be safe after it finished. */
  cancel(input: { readonly sessionId: string; readonly runId: string }): Promise<void>;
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
  | 'failed';

export interface GoalDriverReport {
  readonly goalId: string;
  readonly sessionId: string;
  readonly armed: boolean;
  readonly status: GoalRecord['status'];
  readonly revision: number;
  readonly roundsUsed: number;
  readonly maxRounds: number;
  readonly pendingRunId: string | null;
  readonly lastAction: GoalDriverAction;
  readonly lastError: string | null;
  readonly lastEventAt: number | null;
}

export type GoalDriverEvent =
  | {
    readonly type: 'armed' | 'disarmed' | 'paused' | 'stopped' | 'completed' | 'blocked';
    readonly goalId: string;
    readonly sessionId: string;
    readonly at: number;
  }
  | {
    readonly type: 'cancelled';
    readonly goalId: string;
    readonly sessionId: string;
    readonly runId: string;
    readonly at: number;
  }
  | {
    readonly type: 'continuation-submitted';
    readonly basisRevision: number;
    readonly revisionInPrompt: number | null;
    readonly goalId: string;
    readonly sessionId: string;
    readonly runId: string;
    readonly round: number;
    readonly at: number;
  }
  | {
    readonly type: 'round-finished';
    readonly goalId: string;
    readonly sessionId: string;
    readonly runId: string;
    readonly round: number;
    readonly status: RunStatus;
    readonly at: number;
  }
  | {
    readonly type: 'retry-scheduled';
    readonly goalId: string;
    readonly sessionId: string;
    readonly reason: 'busy' | 'run-failed';
    readonly attempt: number;
    readonly delayMs: number;
    readonly at: number;
  }
  | {
    readonly type: 'budget-exhausted';
    readonly goalId: string;
    readonly sessionId: string;
    readonly roundsUsed: number;
    readonly maxRounds: number;
    readonly at: number;
  }
  | {
    readonly type: 'driver-error';
    readonly goalId: string;
    readonly sessionId: string;
    readonly message: string;
    readonly at: number;
  };

export interface GoalDriverOptions {
  readonly store: GoalStore;
  readonly host: GoalHostPort;
  /** Consecutive SESSION_BUSY / COMPACTION_BUSY rejections before disarming. */
  readonly maxBusyRetries?: number;
  /** Extra rounds for failures certified retryable before dispatch by the host. */
  readonly maxFailureRetries?: number;
  readonly busyBackoffMs?: number;
  readonly failureBackoffMs?: number;
  readonly idleWaitTimeoutMs?: number;
  readonly maxIdleWaits?: number;
  readonly now?: () => number;
}

export interface GoalRef {
  readonly sessionId: string;
  readonly goalId: string;
}

interface DriverState {
  readonly goalId: string;
  readonly sessionId: string;
  armed: boolean;
  epoch: number;
  pumpToken: number;
  pumping: boolean;
  pendingRunId: string | null;
  controller: AbortController | null;
  lastAction: GoalDriverAction;
  lastError: string | null;
  lastEventAt: number | null;
  busyStreak: number;
  failureStreak: number;
}

const BUSY_CODES = new Set(['SESSION_BUSY', 'COMPACTION_BUSY']);

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function delay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Continuation prompt for one autonomous round. It carries the durable goal,
 * its budget and the recording contract so a resumed process cannot lose the
 * objective even when the context was compacted.
 */
export function buildContinuationPrompt(goal: GoalRecord, round: number): string {
  const progress = goal.progress.slice(-8).map(entry => '- ' + entry.note).join('\n') || '- No progress recorded yet.';
  const evidence = goal.evidence.slice(-5)
    .map(entry => '- [' + entry.kind + '] ' + entry.summary + (entry.details === null ? '' : ' (' + entry.details + ')'))
    .join('\n') || '- No verification evidence recorded yet.';
  const blocked = goal.blockedReason === null ? '' : '\nCurrent blocker: ' + goal.blockedReason;
  return [
    'You are continuing a persistent goal in this session. This is an autonomous continuation round, not a new user request.',
    '',
    'Goal id: ' + goal.goalId,
    'Objective: ' + goal.objective,
    'User authorization: ' + goal.sourceRequest,
    'Continuation round ' + round + ' of ' + goal.maxRounds + '.' + blocked,
    '',
    'Progress so far:',
    progress,
    '',
    'Verification evidence so far:',
    evidence,
    '',
    'Take the next concrete step now. Work autonomously and verify actual behavior rather than restating the plan. Do not create another goal.',
    'Before calling update_goal, call get_goal. Starting this round changes the revision. Check goalId "' + goal.goalId + '", status and objective, then use the returned revision as expectedRevision.',
    'Record progress before ending this round. On a revision conflict, re-read the goal and check what changed before updating. Do not repeat completed actions.',
    'If the goal is blocked on a user decision, call update_goal action=blocked with the reason. If the objective is genuinely achieved and verified, call update_goal action=complete with a result summary and concrete evidence entries; never claim completion from status alone.',
  ].join('\n');
}

/**
 * Persistent-goal continuation driver.
 *
 * The driver starts disarmed after every process start. Only an explicit
 * arm/resume puts one session's goal back into autonomous continuation.
 * Pause/stop invalidate the current epoch before cancelling, so a terminal
 * event that arrives late can never schedule another run.
 */
export class GoalDriver {
  readonly #store: GoalStore;
  readonly #host: GoalHostPort;
  readonly #maxBusyRetries: number;
  readonly #maxFailureRetries: number;
  readonly #busyBackoffMs: number;
  readonly #failureBackoffMs: number;
  readonly #idleWaitTimeoutMs: number;
  readonly #maxIdleWaits: number;
  readonly #clock: () => number;
  readonly #states = new Map<string, DriverState>();
  readonly #listeners = new Set<(event: GoalDriverEvent) => void>();
  readonly #unsubscribe: () => void;
  #disposed = false;

  constructor(options: GoalDriverOptions) {
    this.#store = options.store;
    this.#host = options.host;
    this.#maxBusyRetries = options.maxBusyRetries ?? 5;
    this.#maxFailureRetries = options.maxFailureRetries ?? 2;
    this.#busyBackoffMs = options.busyBackoffMs ?? 1_000;
    this.#failureBackoffMs = options.failureBackoffMs ?? 2_000;
    this.#idleWaitTimeoutMs = options.idleWaitTimeoutMs ?? 30_000;
    this.#maxIdleWaits = options.maxIdleWaits ?? 120;
    this.#clock = options.now ?? (() => Date.now());
    for (const name of ['maxBusyRetries', 'maxFailureRetries'] as const) {
      const value = options[name];
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
        throw new RangeError(name + ' must be a non-negative integer.');
      }
    }
    for (const name of ['busyBackoffMs', 'failureBackoffMs', 'idleWaitTimeoutMs', 'maxIdleWaits'] as const) {
      const value = options[name];
      if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
        throw new RangeError(name + ' must be a positive integer.');
      }
    }
    this.#store.recoverPendingRounds();
    this.#unsubscribe = this.#store.subscribe(goal => { this.#observeGoal(goal); });
  }

  subscribe(listener: (event: GoalDriverEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Start autonomous continuation for an active goal. Idempotent while running. */
  async arm(ref: GoalRef): Promise<GoalDriverReport> {
    this.#ensureOpen();
    const goal = this.#requireGoal(ref);
    if (goal.status !== 'active') {
      throw new GoalStoreError('GOAL_TRANSITION_INVALID', 'Only an active goal can be armed.', {
        goalId: goal.goalId, status: goal.status,
      });
    }
    const state = this.#stateFor(goal);
    if (state.armed && state.pumping) return this.report(ref);
    // A prior attempt to save an uncertain outcome may itself have failed.
    // Show the blocker before accepting a new decision to continue.
    const interrupted = this.#store.blockPendingRound(ref.sessionId, ref.goalId);
    if (interrupted !== null) {
      state.lastError = interrupted.blockedReason;
      this.#disarmForGoal(state, interrupted);
      return this.report(ref);
    }
    if (goal.roundsUsed >= goal.maxRounds) {
      state.lastAction = 'budget-exhausted';
      state.armed = false;
      this.#emit({
        type: 'budget-exhausted', goalId: goal.goalId, sessionId: goal.sessionId,
        roundsUsed: goal.roundsUsed, maxRounds: goal.maxRounds, at: this.#clock(),
      });
      return this.report(ref);
    }
    state.armed = true;
    state.epoch += 1;
    state.lastError = null;
    state.busyStreak = 0;
    state.failureStreak = 0;
    state.controller?.abort();
    state.controller = new AbortController();
    state.lastAction = 'armed';
    state.lastEventAt = this.#clock();
    this.#emit({ type: 'armed', goalId: goal.goalId, sessionId: goal.sessionId, at: this.#clock() });
    void this.#pump(ref, state);
    return this.report(ref);
  }

  /** Resume only the goal revision the caller reviewed, including a disarmed active goal. */
  async resume(ref: GoalRef & { readonly expectedRevision: number | null }): Promise<GoalDriverReport> {
    this.#ensureOpen();
    const latest = this.#requireOpenGoal(ref);
    if (ref.expectedRevision !== latest.revision) {
      throw new GoalStoreError('GOAL_REVISION_CONFLICT',
        'The goal changed or expectedRevision is missing. Refresh the goal and review it before resuming.',
        { goalId: latest.goalId, currentRevision: latest.revision });
    }
    if (latest.status === 'blocked' && latest.roundsUsed >= latest.maxRounds) {
      this.#stateFor(latest).lastAction = 'budget-exhausted';
      return this.report(ref);
    }
    if (latest.status !== 'active') {
      // A retry with a fresher revision would approve a different objective or blocker.
      this.#store.update({
        sessionId: ref.sessionId, goalId: ref.goalId, expectedRevision: ref.expectedRevision,
        action: { kind: 'resume' },
      });
    }
    return this.arm(ref);
  }

  /** Pause the goal, disarm it and cancel the in-flight continuation. */
  async pause(ref: GoalRef): Promise<GoalDriverReport> {
    return this.#stopInternal(ref, 'paused');
  }

  /** Stop the goal explicitly: disarm, mark it paused and cancel in-flight work. */
  async stop(ref: GoalRef): Promise<GoalDriverReport> {
    return this.#stopInternal(ref, 'stopped');
  }

  /** Permanently cancel/abandon the goal so a new goal can be created in the same session. */
  async cancel(ref: GoalRef, reason?: string): Promise<GoalDriverReport> {
    this.#ensureOpen();
    const current = this.#requireOpenGoal(ref);
    const state = this.#stateFor(current);
    state.epoch += 1;
    state.armed = false;
    state.controller?.abort();
    state.controller = null;
    const pending = state.pendingRunId;
    state.pendingRunId = null;
    state.lastAction = 'stopped';
    state.lastEventAt = this.#clock();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const goal = attempt === 0 ? current : this.#requireOpenGoal(ref);
      try {
        this.#store.update({
          sessionId: ref.sessionId,
          goalId: ref.goalId,
          expectedRevision: goal.revision,
          action: { kind: 'cancel', ...(reason ? { reason } : {}) },
        });
        break;
      } catch (error) {
        if (error instanceof GoalStoreError && error.code === 'GOAL_REVISION_CONFLICT' && attempt < 2) {
          continue;
        }
        state.lastError = messageOf(error);
        break;
      }
    }
    this.#emit({ type: 'stopped', goalId: ref.goalId, sessionId: ref.sessionId, at: this.#clock() });
    if (pending !== null) {
      try {
        await this.#host.cancel({ sessionId: ref.sessionId, runId: pending });
      } catch { /* ignore */ }
    }
    return this.report(ref);
  }

  /** Adjust the visible continuation budget without changing the objective. */
  async setBudget(input: GoalRef & { readonly expectedRevision: number; readonly maxRounds: number }): Promise<GoalDriverReport> {
    this.#ensureOpen();
    const goal = this.#store.setBudget({
      sessionId: input.sessionId, goalId: input.goalId,
      expectedRevision: input.expectedRevision, maxRounds: input.maxRounds,
    });
    const state = this.#stateFor(goal);
    if (state.lastAction === 'budget-exhausted') state.lastAction = 'idle';
    return this.report(input);
  }

  async report(ref: GoalRef): Promise<GoalDriverReport> {
    const goal = this.#requireGoal(ref);
    const state = this.#stateFor(goal);
    return {
      goalId: goal.goalId,
      sessionId: goal.sessionId,
      armed: state.armed,
      status: goal.status,
      revision: goal.revision,
      roundsUsed: goal.roundsUsed,
      maxRounds: goal.maxRounds,
      pendingRunId: state.pendingRunId,
      lastAction: state.lastAction,
      lastError: state.lastError,
      lastEventAt: state.lastEventAt,
    };
  }

  /** Reports for every goal this driver has observed, for UI listing. */
  reports(): readonly GoalDriverReport[] {
    const reports: GoalDriverReport[] = [];
    for (const state of this.#states.values()) {
      const goal = this.#store.get(state.sessionId, state.goalId);
      if (goal === null) continue;
      reports.push({
        goalId: goal.goalId, sessionId: goal.sessionId, armed: state.armed,
        status: goal.status, revision: goal.revision, roundsUsed: goal.roundsUsed,
        maxRounds: goal.maxRounds, pendingRunId: state.pendingRunId,
        lastAction: state.lastAction, lastError: state.lastError, lastEventAt: state.lastEventAt,
      });
    }
    return reports;
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubscribe();
    const pending: Promise<void>[] = [];
    for (const state of this.#states.values()) {
      state.armed = false;
      state.epoch += 1;
      state.controller?.abort();
      if (state.pendingRunId !== null) {
        const runId = state.pendingRunId;
        state.pendingRunId = null;
        pending.push(this.#host.cancel({ sessionId: state.sessionId, runId }).catch(() => undefined));
      }
    }
    this.#listeners.clear();
    await Promise.all(pending);
  }

  async #stopInternal(ref: GoalRef, action: 'paused' | 'stopped'): Promise<GoalDriverReport> {
    this.#ensureOpen();
    const current = this.#requireOpenGoal(ref);
    const state = this.#stateFor(current);
    state.epoch += 1;
    state.armed = false;
    state.controller?.abort();
    state.controller = null;
    const pending = state.pendingRunId;
    state.pendingRunId = null;
    state.lastAction = action;
    state.lastEventAt = this.#clock();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const goal = attempt === 0 ? current : this.#requireOpenGoal(ref);
      // A fresh pause or stop supersedes any pending resume approval, even
      // when the durable status is already paused. Advance its revision.
      try {
        this.#store.update({
          sessionId: ref.sessionId, goalId: ref.goalId, expectedRevision: goal.revision,
          action: { kind: 'pause' },
        });
        break;
      } catch (error) {
        if (error instanceof GoalStoreError && error.code === 'GOAL_REVISION_CONFLICT' && attempt < 2) {
          continue;
        }
        state.lastError = messageOf(error);
        break;
      }
    }
    this.#emit({
      type: action === 'paused' ? 'paused' : 'stopped',
      goalId: ref.goalId, sessionId: ref.sessionId, at: this.#clock(),
    });
    if (pending !== null) {
      try {
        await this.#host.cancel({ sessionId: ref.sessionId, runId: pending });
      } catch (error) {
        state.lastError = 'Cancellation failed: ' + messageOf(error);
        this.#emit({
          type: 'driver-error', goalId: ref.goalId, sessionId: ref.sessionId,
          message: state.lastError, at: this.#clock(),
        });
      }
    }
    return this.report(ref);
  }

  async #pump(ref: GoalRef, state: DriverState): Promise<void> {
    const epoch = state.epoch;
    // A new epoch may supersede a pump that is still awaiting a cancelled
    // run. The token makes the old pump exit without clearing the new one.
    const token = state.pumpToken + 1;
    state.pumpToken = token;
    state.pumping = true;
    const controller = state.controller;
    if (controller === null) {
      state.pumping = false;
      return;
    }
    const signal = controller.signal;
    try {
      while (this.#current(state, epoch, token) && !this.#disposed) {
        let goal = this.#store.get(ref.sessionId, ref.goalId);
        if (goal === null) {
          this.#fail(state, 'Goal disappeared while continuing.');
          return;
        }
        if (goal.status !== 'active') {
          this.#disarmForGoal(state, goal);
          return;
        }
        if (goal.roundsUsed >= goal.maxRounds) {
          this.#exhaustBudget(state, goal);
          return;
        }
        if (!(await this.#waitForIdle(state, ref, signal))) return;
        if (!this.#current(state, epoch, token)) return;

        goal = this.#store.get(ref.sessionId, ref.goalId);
        if (goal === null || goal.status !== 'active') {
          if (goal !== null) this.#disarmForGoal(state, goal);
          else this.#fail(state, 'Goal disappeared while continuing.');
          return;
        }
        if (goal.roundsUsed >= goal.maxRounds) {
          this.#exhaustBudget(state, goal);
          return;
        }

        const round = goal.roundsUsed + 1;
        const requestId = 'goal:' + goal.goalId + ':r' + String(round) + ':e' + String(epoch);
        const text = buildContinuationPrompt(goal, round);
        // The runtime may already have dispatched by the time submit resolves
        // or throws. Persist the debit and its correlation key first.
        this.#store.recordRound({
          sessionId: ref.sessionId, goalId: ref.goalId, expectedRevision: goal.revision, requestId,
        });
        if (!this.#current(state, epoch, token)) return;
        state.lastAction = 'waiting';
        let handle: GoalRunHandle;
        try {
          handle = await this.#host.submit({ sessionId: ref.sessionId, requestId, text });
        } catch (error) {
          if (!this.#current(state, epoch, token)) return;
          const code = errorCode(error);
          if (code !== null && BUSY_CODES.has(code)) {
            this.#store.settleRound(ref.sessionId, ref.goalId, requestId, 'busy');
            if (!this.#current(state, epoch, token)) return;
            state.busyStreak += 1;
            if (state.busyStreak > this.#maxBusyRetries) {
              this.#fail(state, 'Session stayed busy for ' + String(state.busyStreak) + ' attempts: ' + messageOf(error));
              return;
            }
            const backoff = this.#busyBackoffMs * state.busyStreak;
            state.lastAction = 'retry';
            state.lastError = messageOf(error);
            this.#emit({
              type: 'retry-scheduled', goalId: ref.goalId, sessionId: ref.sessionId,
              reason: 'busy', attempt: state.busyStreak, delayMs: backoff, at: this.#clock(),
            });
            if (!(await delay(backoff, signal))) return;
            continue;
          }
          throw error;
        }
        if (handle.duplicate || handle.sessionId !== ref.sessionId || handle.requestId !== requestId) {
          // An existing or unrelated run is not ours to cancel or count as success.
          throw new Error('Could not identify a new continuation run for this reservation.');
        }

        if (!this.#current(state, epoch, token)) {
          await this.#cancelQuiet(ref, handle.runId);
          return;
        }

        state.busyStreak = 0;
        state.pendingRunId = handle.runId;
        state.lastAction = 'running';
        state.lastEventAt = this.#clock();
        this.#emit({
          type: 'continuation-submitted', goalId: ref.goalId, sessionId: ref.sessionId,
          basisRevision: goal.revision, revisionInPrompt: null,
          runId: handle.runId, round, at: this.#clock(),
        });

        let outcome: GoalRunOutcome;
        try {
          outcome = await handle.done;
        } catch (error) {
          outcome = { status: 'failed', error: messageOf(error) };
        }
        if (state.pendingRunId === handle.runId) state.pendingRunId = null;
        this.#emit({
          type: 'round-finished', goalId: ref.goalId, sessionId: ref.sessionId,
          runId: handle.runId, round, status: outcome.status, at: this.#clock(),
        });

        // A pause/stop increments the epoch before cancelling. This late
        // terminal result must never restart the driver.
        if (!this.#current(state, epoch, token)) return;

        const after = this.#store.get(ref.sessionId, ref.goalId);
        if (after === null) {
          this.#fail(state, 'Goal disappeared after a continuation round.');
          return;
        }
        if (after.status !== 'active') {
          this.#disarmForGoal(state, after);
          return;
        }
        if (outcome.status === 'completed' || outcome.status === 'cancelled' || outcome.status === 'interrupted'
          || (outcome.status === 'failed' && outcome.retryableBeforeDispatch === true)) {
          this.#store.settleRound(ref.sessionId, ref.goalId, requestId, 'finished');
        }
        if (outcome.status === 'cancelled' || outcome.status === 'interrupted') {
          // A user cancel or a process interruption is not a transient
          // failure: never auto-restart it. An explicit resume re-arms.
          state.armed = false;
          state.epoch += 1;
          state.controller?.abort();
          state.lastAction = 'cancelled';
          state.lastError = outcome.error ?? outcome.status;
          state.lastEventAt = this.#clock();
          this.#emit({
            type: 'cancelled', goalId: ref.goalId, sessionId: ref.sessionId,
            runId: handle.runId, at: this.#clock(),
          });
          return;
        }
        if (outcome.status !== 'completed') {
          // A failed journal entry or an interrupted stream cannot tell us
          // whether a request reached the provider or a tool took effect.
          // Leave the accepted round charged and require an explicit resume.
          if (outcome.status !== 'failed' || outcome.retryableBeforeDispatch !== true) {
            const reason = 'Autonomous run failed. Check the run, possible side effects and usage before resuming.';
            state.lastError = reason;
            try {
              // The store observer disarms this epoch as part of the update.
              this.#store.update({
                sessionId: ref.sessionId, goalId: ref.goalId, expectedRevision: after.revision,
                action: { kind: 'blocked', reason },
              });
            } catch (error) {
              this.#fail(state, reason + ' Could not save the blocker: ' + messageOf(error));
            }
            return;
          }
          state.failureStreak += 1;
          if (state.failureStreak > this.#maxFailureRetries) {
            this.#fail(state, 'Continuation run ' + outcome.status + ' too many times' +
              (outcome.error === null ? '.' : ': ' + outcome.error));
            return;
          }
          const backoff = this.#failureBackoffMs * 2 ** (state.failureStreak - 1);
          state.lastAction = 'retry';
          state.lastError = outcome.error;
          this.#emit({
            type: 'retry-scheduled', goalId: ref.goalId, sessionId: ref.sessionId,
            reason: 'run-failed', attempt: state.failureStreak, delayMs: backoff, at: this.#clock(),
          });
          if (!(await delay(backoff, signal))) return;
          continue;
        }
        state.failureStreak = 0;
        state.lastError = null;
        if (!(await this.#waitForIdle(state, ref, signal))) return;
      }
    } catch (error) {
      if (!this.#disposed && this.#current(state, epoch, token)) {
        try {
          const blocked = this.#store.blockPendingRound(ref.sessionId, ref.goalId);
          if (blocked !== null) {
            state.lastError = blocked.blockedReason;
            return;
          }
        } catch (storeError) {
          this.#fail(state, messageOf(error) + ' Could not reconcile the round: ' + messageOf(storeError));
          return;
        }
        this.#fail(state, messageOf(error));
      }
    } finally {
      if (state.pumpToken === token) state.pumping = false;
    }
  }

  async #waitForIdle(state: DriverState, ref: GoalRef, signal: AbortSignal): Promise<boolean> {
    for (let attempt = 0; attempt < this.#maxIdleWaits; attempt += 1) {
      if (!state.armed || signal.aborted || this.#disposed) return false;
      let idle: GoalHostIdleState;
      try {
        idle = await this.#host.inspectIdle(ref.sessionId);
      } catch (error) {
        this.#fail(state, 'inspectIdle failed: ' + messageOf(error));
        return false;
      }
      if (idle.idle) {
        state.lastAction = state.lastAction === 'running' ? 'idle' : state.lastAction;
        return true;
      }
      if (signal.aborted) return false;
      let update: GoalHostUpdate;
      try {
        update = await this.#host.waitOrEvents({
          sessionId: ref.sessionId,
          timeoutMs: this.#idleWaitTimeoutMs,
          signal,
        });
      } catch (error) {
        if (signal.aborted) return false;
        this.#fail(state, 'waitOrEvents failed: ' + messageOf(error));
        return false;
      }
      if (update.kind === 'aborted' || signal.aborted) return false;
      if (update.kind === 'idle') return true;
    }
    this.#fail(state, 'Timed out waiting for the session to become idle.');
    return false;
  }

  async #cancelQuiet(ref: GoalRef, runId: string): Promise<void> {
    try {
      await this.#host.cancel({ sessionId: ref.sessionId, runId });
    } catch { /* The run may already be terminal; the epoch guard still blocks a restart. */ }
  }

  #observeGoal(goal: GoalRecord): void {
    const state = this.#states.get(goal.goalId);
    if (state === undefined) return;
    if (goal.status === 'active') return;
    if (!state.armed && state.lastAction !== 'running') return;
    state.armed = false;
    state.epoch += 1;
    state.controller?.abort();
    state.lastAction = goal.status === 'complete' ? 'completed' : goal.status === 'blocked' ? 'blocked' : 'paused';
    state.lastEventAt = this.#clock();
    if (goal.status === 'complete') {
      this.#emit({ type: 'completed', goalId: goal.goalId, sessionId: goal.sessionId, at: this.#clock() });
    } else if (goal.status === 'blocked') {
      this.#emit({ type: 'blocked', goalId: goal.goalId, sessionId: goal.sessionId, at: this.#clock() });
    } else {
      this.#emit({ type: 'paused', goalId: goal.goalId, sessionId: goal.sessionId, at: this.#clock() });
    }
  }

  #disarmForGoal(state: DriverState, goal: GoalRecord): void {
    state.armed = false;
    state.epoch += 1;
    state.controller?.abort();
    state.lastAction = goal.status === 'complete' ? 'completed' : goal.status === 'blocked' ? 'blocked' : 'paused';
    state.lastEventAt = this.#clock();
    this.#emit({
      type: goal.status === 'complete' ? 'completed' : goal.status === 'blocked' ? 'blocked' : 'disarmed',
      goalId: goal.goalId, sessionId: goal.sessionId, at: this.#clock(),
    });
  }

  #exhaustBudget(state: DriverState, goal: GoalRecord): void {
    state.armed = false;
    state.epoch += 1;
    state.controller?.abort();
    state.lastAction = 'budget-exhausted';
    state.lastEventAt = this.#clock();
    this.#emit({
      type: 'budget-exhausted', goalId: goal.goalId, sessionId: goal.sessionId,
      roundsUsed: goal.roundsUsed, maxRounds: goal.maxRounds, at: this.#clock(),
    });
  }

  #fail(state: DriverState, message: string): void {
    state.armed = false;
    state.epoch += 1;
    state.controller?.abort();
    state.lastAction = 'failed';
    state.lastError = message;
    state.lastEventAt = this.#clock();
    this.#emit({
      type: 'driver-error', goalId: state.goalId, sessionId: state.sessionId,
      message, at: this.#clock(),
    });
  }

  #current(state: DriverState, epoch: number, token: number): boolean {
    return state.armed && state.epoch === epoch && state.pumpToken === token && !this.#disposed;
  }

  // Cache ownership only from a row already verified by the store. After a
  // restart the first caller might be a different session with a stale ID.
  #stateFor(ref: GoalRecord): DriverState {
    const existing = this.#states.get(ref.goalId);
    if (existing !== undefined) {
      if (existing.sessionId !== ref.sessionId) {
        throw new GoalStoreError('GOAL_NOT_FOUND', 'Goal not found in this session.', {
          goalId: ref.goalId,
        });
      }
      return existing;
    }
    const state: DriverState = {
      goalId: ref.goalId,
      sessionId: ref.sessionId,
      armed: false,
      epoch: 0,
      pumpToken: 0,
      pumping: false,
      pendingRunId: null,
      controller: null,
      lastAction: 'idle',
      lastError: null,
      lastEventAt: null,
      busyStreak: 0,
      failureStreak: 0,
    };
    this.#states.set(ref.goalId, state);
    return state;
  }

  #requireGoal(ref: GoalRef): GoalRecord {
    const goal = this.#store.get(ref.sessionId, ref.goalId);
    if (goal === null) {
      throw new GoalStoreError('GOAL_NOT_FOUND', 'Goal not found in this session.', {
        goalId: ref.goalId,
      });
    }
    return goal;
  }

  #requireOpenGoal(ref: GoalRef): GoalRecord {
    const goal = this.#requireGoal(ref);
    // A completed goal can still have an accepted run streaming its answer.
    // Old controls must not clear its pending ID or cancel that run.
    if (goal.status === 'complete' || goal.status === 'cancelled') {
      throw new GoalStoreError('GOAL_TRANSITION_INVALID', 'A terminal goal cannot be changed.', {
        goalId: goal.goalId, status: goal.status,
      });
    }
    return goal;
  }

  #emit(event: GoalDriverEvent): void {
    for (const listener of this.#listeners) {
      try { listener(event); } catch { /* Observer failure cannot break the driver. */ }
    }
  }

  #ensureOpen(): void {
    if (this.#disposed) throw new Error('GoalDriver is disposed.');
  }
}
