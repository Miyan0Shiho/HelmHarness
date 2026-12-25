/** Stable read-side schema. Only already sanitised values belong in this protocol. */
export type TracePurpose = 'answer' | 'summary' | 'memory';
export type TraceMode = 'off' | 'metadata' | 'review';
export type TraceField = string | number | boolean | null | readonly TraceField[] | TraceFields;
export interface TraceFields { readonly [name: string]: TraceField }
export type TraceKind =
  | 'session.opened' | 'session.forked' | 'session.resume' | 'request.duplicate'
  | 'context.sources' | 'context.budget' | 'context.compaction' | 'context.segment'
  | 'model.requested' | 'provider.attempted' | 'transport.dispatched' | 'transport.forwarded' | 'transport.blocked' | 'transport.headers'
  | 'transport.failure' | 'provider.progress' | 'usage.observed' | 'provider.finished'
  | 'tool.decision' | 'tool.executing' | 'tool.returned' | 'tool.effect'
  | 'journal.link' | 'control.changed' | 'hook.routed' | 'hook.started' | 'hook.finished' | 'memory.updated' | 'capture.gap';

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
  readonly stepSource?: 'call_link' | 'approval_link';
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
  readonly blockedDispatches: number;
  readonly forwardedDispatches: number;
  readonly replayedDispatches: number;
  readonly terminals: number;
  readonly retries: number;
  readonly sdkRetries: number;
  readonly unresolvedDispatches: number;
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
  readonly nonStopFinishes: number;
  /** Only priced, settled attempts. No conversion from USD. */
  readonly priced: number;
  readonly injectedPrices: number;
  readonly priceMinNanoCny: number;
  readonly priceMaxNanoCny: number;
}

export type TraceGap = 'disabled' | 'unavailable' | 'legacy' | 'journal_ahead' | 'interrupted'
  | 'dropped' | 'expired' | 'corrupt' | 'capped' | 'inherited' | 'pending' | 'unsupported' | 'window';

export interface TraceOverview {
  readonly schemaVersion: 1;
  readonly traceId: string;
  readonly mode: TraceMode;
  readonly through: number;
  readonly firstSeq: number | null;
  readonly rows: number;
  /** Uncompressed event payload bytes before transport wrappers. Older exports lack this measurement. */
  readonly eventBytes?: number;
  readonly journalThrough: number;
  /** Independent of the 500-row recent Hook preview. */
  readonly hookRecords: number;
  readonly gaps: readonly TraceGap[];
  readonly dropped: number;
  readonly removed: number;
  readonly inherited: boolean;
  readonly runId: string | null;
  readonly coverage: 'recorded' | 'partial' | 'none';
  readonly disclosure: {
    readonly metadataDays: number;
    readonly detailDays: number;
    readonly grantActive: boolean;
    readonly reviewedItems: number;
    readonly protectedReasoning: true;
  };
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
  readonly evidence: readonly TraceEvidence[];
}

/** Only host-preapproved literal excerpts and label locations. Never executable. */
export interface TraceEvidence {
  /** Storage reference scoped to a consent lease. contentVersion ties back to a redacted descriptor. */
  readonly version: string;
  readonly contentVersion?: string;
  readonly markers?: readonly { readonly label: string; readonly chars: number; readonly literalId: string }[];
  readonly tags: readonly { readonly label: string; readonly start: number; readonly end: number }[];
  readonly publicText?: string;
  readonly expiresAt: number;
  readonly clipped: boolean;
  /** First occurrence retained for every matching label, despite a cap on repeated positions. */
  readonly completePresence?: boolean;
}
export interface TraceBundle {
  readonly manifest: {
    readonly schemaVersion: 1;
    readonly format: 'helmharness-trace';
    readonly exportedAt: number;
    /** Cursor page of a larger export. Interval (after, through], target fixed across all parts. */
    readonly range?: { readonly after: number; readonly target: number; readonly next: number | null };
    readonly through: number;
    readonly scope: 'session' | 'run' | 'memory';
    readonly sha256: string;
    readonly size: number;
    readonly completeness: 'facts_only' | 'selected_evidence';
    readonly includesRawProtocol: false;
    readonly untrustedData: true;
    readonly limitations: readonly string[];
  };
  readonly overview: TraceOverview;
  readonly events: readonly TraceRow[];
  readonly evidence: readonly TraceEvidence[];
}
export interface TraceQuery {
  readonly sessionId: string;
  readonly runId?: string;
  /** Only events pages accept these two filters. */
  readonly step?: number;
  readonly section?: 'model' | 'context' | 'action' | 'control' | 'journal';
  /** On /export an explicit after (including zero) requests a bounded archive part. */
  readonly after?: number;
  readonly limit?: number;
  readonly through?: number;
}
