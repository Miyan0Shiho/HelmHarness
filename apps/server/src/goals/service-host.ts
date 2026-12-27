import type { RunStatus, SerializedError } from '@helmharness/runtime';
import { isTerminalStatus } from '@helmharness/runtime';
import type { HarnessService, ServiceNotification } from '../service-contract.ts';
import type {
  GoalHostEvent,
  GoalHostIdleState,
  GoalHostPort,
  GoalHostUpdate,
  GoalRunHandle,
  GoalRunOutcome,
  GoalSubmitInput,
  GoalWaitInput,
} from './driver.ts';

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

interface Waiter {
  readonly sessionId: string;
  readonly resolve: (update: GoalHostUpdate) => void;
  readonly finish: () => void;
}

function serializedMessage(error: SerializedError | null): string | null {
  return error === null ? null : error.message;
}

/**
 * GoalHostPort adapter over the existing HarnessService.
 *
 * It uses only the service's public operations (submit, cancel, getSession,
 * subscribe); the goal feature therefore does not enter the runtime or HTTP
 * layers and the main composition root can decide whether to mount it.
 */
export class ServiceGoalHost implements GoalHostPort {
  readonly #service: HarnessService;
  readonly #unsubscribe: () => void;
  readonly #done = new Map<string, Deferred<GoalRunOutcome>>();
  /** Recent terminal outcomes, so a submit that returns after the event still resolves. */
  readonly #terminal = new Map<string, GoalRunOutcome>();
  readonly #waiters = new Set<Waiter>();
  #disposed = false;

  constructor(service: HarnessService) {
    this.#service = service;
    this.#unsubscribe = service.subscribe(notification => { this.#onNotification(notification); });
  }

  async submit(input: GoalSubmitInput): Promise<GoalRunHandle> {
    if (this.#disposed) throw new Error('ServiceGoalHost is disposed.');
    const { run, duplicate } = await this.#service.submit({
      ...input, origin: { kind: 'automation', label: '继续目标' },
      // No response is not evidence of a failed dispatch. The SDK in the
      // production service already has its own retries disabled.
      disableProviderRetries: true,
    });
    const handle = (outcome: Promise<GoalRunOutcome>): GoalRunHandle => ({
      runId: run.runId,
      sessionId: run.sessionId,
      requestId: run.requestId,
      duplicate,
      done: outcome,
    });
    if (this.#disposed) {
      return handle(Promise.resolve({ status: 'interrupted', error: 'Goal host was disposed before the run finished.' }));
    }

    const already = this.#terminal.get(run.runId);
    if (already !== undefined) {
      const existing = this.#done.get(run.runId);
      if (existing !== undefined) {
        this.#done.delete(run.runId);
        existing.resolve(already);
      }
      return handle(Promise.resolve(already));
    }
    if (isTerminalStatus(run.status)) {
      const outcome: GoalRunOutcome = { status: run.status, error: serializedMessage(run.error) };
      this.#rememberTerminal(run.runId, outcome);
      const existing = this.#done.get(run.runId);
      if (existing !== undefined) {
        this.#done.delete(run.runId);
        existing.resolve(outcome);
      }
      return handle(Promise.resolve(outcome));
    }

    // A duplicate submit for the same run must share the one completion
    // promise; replacing it would leave the first caller hanging forever.
    let completion = this.#done.get(run.runId);
    if (completion === undefined) {
      completion = deferred<GoalRunOutcome>();
      this.#done.set(run.runId, completion);
    }
    return handle(completion.promise);
  }

  async waitOrEvents(input: GoalWaitInput): Promise<GoalHostUpdate> {
    if (this.#disposed) return { kind: 'aborted' };
    if (input.signal.aborted) return { kind: 'aborted' };
    return new Promise(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal.removeEventListener('abort', onAbort);
        this.#waiters.delete(waiter);
      };
      const settle = (update: GoalHostUpdate) => {
        if (settled) return;
        finish();
        resolve(update);
      };
      const onAbort = () => { settle({ kind: 'aborted' }); };
      const timer = setTimeout(() => { settle({ kind: 'timeout' }); }, Math.max(1, input.timeoutMs));
      const waiter: Waiter = { sessionId: input.sessionId, resolve: settle, finish };
      input.signal.addEventListener('abort', onAbort, { once: true });
      this.#waiters.add(waiter);
    });
  }

  async inspectIdle(sessionId: string): Promise<GoalHostIdleState> {
    if (this.#disposed) throw new Error('ServiceGoalHost is disposed.');
    const view = await this.#service.getSession({ sessionId });
    if (view.activity.kind === 'run') {
      return { idle: false, activeRunId: view.activity.run.runId, compactionId: null };
    }
    if (view.activity.kind === 'compaction') {
      return { idle: false, activeRunId: null, compactionId: view.activity.compactionId };
    }
    return { idle: true, activeRunId: null, compactionId: null };
  }

  async cancel(input: { readonly sessionId: string; readonly runId: string }): Promise<void> {
    if (this.#disposed) return;
    await this.#service.cancel({ sessionId: input.sessionId, runId: input.runId });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubscribe();
    const settled: GoalRunOutcome = {
      status: 'interrupted',
      error: 'Goal host was disposed before the run finished.',
    };
    for (const completion of this.#done.values()) completion.resolve(settled);
    this.#done.clear();
    for (const waiter of [...this.#waiters]) {
      waiter.resolve({ kind: 'aborted' });
    }
    this.#waiters.clear();
    this.#terminal.clear();
  }

  #onNotification(notification: ServiceNotification): void {
    if (notification.kind !== 'event') return;
    const { record } = notification;
    const event = record.event;
    if (event.type === 'run.status' && isTerminalStatus(event.status)) {
      const outcome: GoalRunOutcome = {
        status: event.status as RunStatus,
        error: serializedMessage(event.error),
      };
      if (event.runId !== null) {
        this.#rememberTerminal(event.runId, outcome);
        const completion = this.#done.get(event.runId);
        if (completion !== undefined) {
          this.#done.delete(event.runId);
          completion.resolve(outcome);
        }
      }
    }
    // Only lifecycle events can change idleness; streaming deltas must not
    // wake the driver on every token.
    if (event.type !== 'run.status' && !event.type.startsWith('compaction.')) return;
    const update: GoalHostUpdate = {
      kind: 'events',
      events: [{ type: event.type, seq: record.seq } satisfies GoalHostEvent],
    };
    for (const waiter of [...this.#waiters]) {
      if (waiter.sessionId !== event.sessionId) continue;
      waiter.resolve(update);
    }
  }

  #rememberTerminal(runId: string, outcome: GoalRunOutcome): void {
    if (runId === '') return;
    this.#terminal.set(runId, outcome);
    if (this.#terminal.size > 500) {
      const oldest = this.#terminal.keys().next();
      if (!oldest.done) this.#terminal.delete(oldest.value);
    }
  }
}

export function createServiceGoalHost(service: HarnessService): ServiceGoalHost {
  return new ServiceGoalHost(service);
}
