/** Stable read-side schema. Only already sanitised values belong in this protocol. */
export type TracePurpose = 'answer' | 'summary' | 'memory';
export type TraceMode = 'off' | 'metadata' | 'review';
export type TraceField = string | number | boolean | null | readonly TraceField[] | TraceFields;
export interface TraceFields { readonly [name: string]: TraceField }
export type TraceKind =
  | 'session.opened' | 'session.forked' | 'session.resume' | 'request.duplicate'
  | 'context.sources' | 'context.budget' | 'context.compaction' | 'context.segment'
  | 'model.requested' | 'provider.attempted' | 'transport.dispatched' | 'transport.headers'
  | 'transport.failure' | 'usage.observed' | 'provider.finished'
  | 'tool.decision' | 'tool.executing' | 'tool.returned' | 'tool.effect'
  | 'journal.link' | 'control.changed' | 'hook.finished' | 'memory.updated' | 'capture.gap';

export interface TraceRow {
  readonly schemaVersion: 1;
  /** Monotone store cursor. Unrelated sessions may have intervening entries. */
  readonly traceSeq: number;
  readonly traceId: string;
  readonly eventId: string;
  readonly processInstanceId: string;
  readonly recordedAt: number;
  readonly captureMode: TraceMode;
  readonly kind: TraceKind;
  readonly runId: string | null;
  readonly step: number | null;
  readonly compactionId: string | null;
  readonly modelCallId: string | null;
  readonly attemptId: string | null;
  readonly dispatchId: string | null;
  readonly purpose: TracePurpose | null;
  readonly journalSeq: number | null;
  readonly fields: TraceFields;
}

export interface TraceMeter {
  readonly modelCalls: number;
  readonly attempts: number;
  readonly dispatches: number;
  readonly terminals: number;
  readonly retries: number;
  readonly settled: number;
  readonly provisional: number;
  readonly missing: number;
  readonly conflicting: number;
  readonly pending: number;
  readonly notDispatched: number;
  readonly unobservedTransports: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly provisionalTokens: number;
  readonly cachedPromptTokens: number;
  readonly reasoningTokens: number;
  readonly knownCacheCalls: number;
  readonly knownReasoningCalls: number;
  readonly inputOverReserve: number;
  readonly durationMs: number;
}

export type TraceGap = 'disabled' | 'unavailable' | 'legacy' | 'journal_ahead' | 'interrupted'
  | 'dropped' | 'expired' | 'corrupt' | 'capped' | 'inherited' | 'pending' | 'unsupported';

export interface TraceOverview {
  readonly schemaVersion: 1;
  readonly traceId: string;
  readonly mode: TraceMode;
  readonly through: number;
  readonly firstSeq: number | null;
  readonly rows: number;
  readonly journalThrough: number;
  readonly gaps: readonly TraceGap[];
  readonly dropped: number;
  readonly removed: number;
  readonly inherited: boolean;
  readonly overall: TraceMeter;
  readonly purposes: Readonly<Record<TracePurpose, TraceMeter>>;
}
export interface TracePage {
  readonly schemaVersion: 1;
  readonly traceId: string;
  readonly through: number;
  readonly next: number | null;
  readonly gaps: readonly TraceGap[];
  readonly events: readonly TraceRow[];
}
export interface TraceQuery {
  readonly sessionId: string;
  readonly runId?: string;
  readonly after?: number;
  readonly limit?: number;
  readonly through?: number;
}
