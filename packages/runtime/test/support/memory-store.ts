import type { CompactionCheckpoint } from '../../src/domain/compaction.js';
import type { RuntimeEvent, StoredRuntimeEvent } from '../../src/domain/events.js';
import type { HistoryMessage } from '../../src/domain/messages.js';
import type { RunRecord } from '../../src/domain/run.js';
import { isTerminalStatus } from '../../src/domain/run.js';
import type {
  ReserveRunInput,
  ReserveRunResult,
  SessionSnapshot,
  Store,
} from '../../src/ports/store.js';

interface SessionState {
  messages: HistoryMessage[];
  checkpoint: CompactionCheckpoint | null;
  seq: number;
}

/**
 * In-memory Store double. reserveRun is a synchronous critical section (no
 * await inside), so it models the atomic guarantee of a SQLite adapter.
 */
export class MemoryStore implements Store {
  readonly sessions = new Map<string, SessionState>();
  readonly events: StoredRuntimeEvent[] = [];
  readonly trace: string[] = [];
  private readonly runs = new Map<string, RunRecord>();
  private readonly requestIndex = new Map<string, string>();
  private readonly activeBySession = new Map<string, string>();
  private failure: { readonly predicate: (event: RuntimeEvent) => boolean; remaining: number } | null =
    null;

  failAppendOnce(predicate: (event: RuntimeEvent) => boolean): void {
    this.failure = { predicate, remaining: 1 };
  }

  failAppends(predicate: (event: RuntimeEvent) => boolean, count: number): void {
    this.failure = { predicate, remaining: count };
  }

  clearFailure(): void {
    this.failure = null;
  }

  async loadSession(sessionId: string): Promise<SessionSnapshot> {
    const state = this.session(sessionId);
    const activeRunId = this.activeBySession.get(sessionId);
    const activeRun = activeRunId === undefined ? null : this.runs.get(activeRunId) ?? null;
    return {
      sessionId,
      messages: [...state.messages],
      checkpoint: state.checkpoint,
      activeRun,
    };
  }

  async reserveRun(input: ReserveRunInput): Promise<ReserveRunResult> {
    const key = `${input.sessionId}\u0000${input.requestId}`;
    const existingId = this.requestIndex.get(key);
    if (existingId !== undefined) {
      return { kind: 'existing', run: this.run(existingId) };
    }

    const activeId = this.activeBySession.get(input.sessionId);
    if (activeId !== undefined) {
      const active = this.runs.get(activeId);
      if (active !== undefined && !isTerminalStatus(active.status)) {
        return { kind: 'busy', activeRun: active };
      }
      this.activeBySession.delete(input.sessionId);
    }

    const run: RunRecord = {
      runId: input.runId,
      sessionId: input.sessionId,
      requestId: input.requestId,
      status: 'running',
      createdAt: input.at,
      updatedAt: input.at,
      error: null,
    };
    this.runs.set(run.runId, run);
    this.requestIndex.set(key, run.runId);
    this.activeBySession.set(input.sessionId, run.runId);
    return { kind: 'created', run };
  }

  async appendEvent(event: RuntimeEvent): Promise<StoredRuntimeEvent> {
    if (this.failure !== null && this.failure.predicate(event)) {
      this.failure.remaining -= 1;
      if (this.failure.remaining <= 0) this.failure = null;
      throw new Error(`injected store failure for ${event.type}`);
    }
    const state = this.session(event.sessionId);
    state.seq += 1;
    const stored: StoredRuntimeEvent = { event, seq: state.seq };
    this.events.push(stored);
    this.trace.push(`persist:${event.type}`);

    switch (event.type) {
      case 'message.user':
        state.messages.push(event.message);
        break;
      case 'message.assistant':
        state.messages.push(event.message);
        break;
      case 'tool.finished':
        state.messages.push(event.message);
        break;
      case 'run.status': {
        if (event.runId === null) break;
        const previous = this.runs.get(event.runId);
        if (previous !== undefined) {
          this.runs.set(event.runId, {
            ...previous,
            status: event.status,
            updatedAt: event.at,
            error: event.error,
            finishReason: event.finishReason,
          });
        }
        if (isTerminalStatus(event.status)) {
          this.activeBySession.delete(event.sessionId);
        }
        break;
      }
      case 'compaction.completed':
        state.checkpoint = event.checkpoint;
        break;
      default:
        break;
    }
    return stored;
  }

  // test helpers -----------------------------------------------------------

  seed(
    sessionId: string,
    messages: readonly HistoryMessage[],
    checkpoint: CompactionCheckpoint | null = null,
  ): void {
    this.sessions.set(sessionId, { messages: [...messages], checkpoint, seq: 0 });
  }

  /** Simulates a run created by another Store owner / process. */
  seedActiveRun(run: RunRecord): void {
    this.session(run.sessionId);
    this.runs.set(run.runId, run);
    this.requestIndex.set(`${run.sessionId}\u0000${run.requestId}`, run.runId);
    this.activeBySession.set(run.sessionId, run.runId);
  }

  messagesOf(sessionId: string): readonly HistoryMessage[] {
    return this.sessions.get(sessionId)?.messages ?? [];
  }

  checkpointOf(sessionId: string): CompactionCheckpoint | null {
    return this.sessions.get(sessionId)?.checkpoint ?? null;
  }

  eventsOfType<T extends RuntimeEvent['type']>(type: T): Array<Extract<RuntimeEvent, { type: T }>> {
    return this.events
      .map((stored) => stored.event)
      .filter((event): event is Extract<RuntimeEvent, { type: T }> => event.type === type);
  }

  eventsForRun(runId: string): RuntimeEvent[] {
    return this.events.map((stored) => stored.event).filter((event) => event.runId === runId);
  }

  typesForRun(runId: string): string[] {
    return this.eventsForRun(runId).map((event) => event.type);
  }

  getRun(runId: string): RunRecord | undefined {
    return this.runs.get(runId);
  }

  private session(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = { messages: [], checkpoint: null, seq: 0 };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private run(runId: string): RunRecord {
    const run = this.runs.get(runId);
    if (run === undefined) throw new Error(`missing run ${runId}`);
    return run;
  }
}
