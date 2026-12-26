import type { TraceFields, TraceKind, TracePurpose } from '@helmharness/contracts';

/** The host owns retention, IDs for untrusted strings, consent and storage. */
export interface TraceScope {
  readonly sessionId: string;
  readonly runId?: string | null;
  readonly step?: number | null;
  readonly purpose?: TracePurpose;
  readonly compactionId?: string;
  readonly modelCallId?: string;
  readonly attemptId?: string;
  readonly dispatchId?: string;
  readonly journalSeq?: number;
}

export type EvidenceClass = 'user' | 'assistant' | 'arguments' | 'result' | 'summary' | 'path'
  | 'instructions' | 'memory' | 'attachment' | 'schema' | 'error' | 'hook' | 'artifact';

/** Called synchronously. Do not keep the raw text or callback alive after record returns. */
export interface EvidenceEncoder {
  ref(value: string): string;
  text(category: EvidenceClass, value: string): TraceFields;
  tool(name: string): string;
  model(name: string): string;
  /** Optional, synchronous reuse of fixed-size metadata-only chunks. The identity
   * string is transient input like text(), never itself a diagnostic field. */
  metadataChunk?(kind: 'request' | 'transport', offset: number, identity: string,
    render: () => readonly TraceFields[]): readonly TraceFields[];
  /** Optional exact-body reuse from SDK dispatch to the next forward. The digest
   * is transient. The host must never retain the body or a rendering callback. */
  metadataWire?(digest: string, render: () => TraceFields): TraceFields;
  /** Optional reuse of a previously verified wire prefix during dispatch.
   * Offsets count UTF-16 code units. Retain only a scoped tag and detached,
   * immutable metadata rows, never input text, digests or callbacks. */
  readonly metadataPrefix?: {
    readonly start: number;
    readonly end: number;
    read(digest: string): readonly TraceFields[] | undefined;
    offer(rows: readonly TraceFields[], identify: () => {
      start: number; end: number; digest: string;
    } | undefined): void;
  };
}
export type TraceFieldsFactory = (encoder: EvidenceEncoder) => TraceFields;
export interface DiagnosticPort {
  record(scope: TraceScope, kind: TraceKind, fields: TraceFieldsFactory): void;
}

/** Diagnostics may fail, never veto an action, retry a model, or modify durable history. */
export function observe(port: DiagnosticPort | undefined, scope: TraceScope, kind: TraceKind, fields: TraceFieldsFactory): void {
  if (!port) return;
  try { port.record(scope, kind, fields); } catch { /* side channel only */ }
}

export const transportBlockReasons = [
  'body_limit', 'private_input', 'unexpected_endpoint', 'unexpected_tool', 'invalid_shape', 'request_limit', 'accounting_error',
  'study_policy', 'fixture_input',
] as const;

/** Scoped to one stream invocation. Never attach to a serializable ProviderRequest. */
export interface TransportObserver {
  /** For an explicitly scoped, local provider wrapper. Never sent over the wire. */
  localAttempt?(sessionId: string): { attemptId: string; purpose: 'answer' | 'summary' } | undefined;
  dispatch(body: unknown, route?: 'official' | 'official_injected' | 'custom'): void;
  /** Optional last-mile observation after a trusted wrapper rewrites the SDK body. */
  forwarded?(body: string, route: 'guarded' | 'replay', transform?: 'unchanged' | 'workspace_normalized'): void;
  /** Only the transport wrapper itself can prove that a dispatch did not reach its upstream. */
  blocked?(reason: typeof transportBlockReasons[number], bytes?: number): void;
  headers(status: number): void;
  failed(aborted: boolean, kind?: import('./ports/transport-failure.js').TransportFailureKind): void;
  frame(): void;
  finish(reason: string): void;
  issue(stage: ProtocolIssue): void;
}

export type ProtocolIssue = 'preflight' | 'guard_blocked' | 'http' | 'invalid_frame' | 'after_finish'
  | 'tool_delta' | 'incomplete_arguments' | 'missing_arguments' | 'missing_tool_id'
  | 'missing_tool_name' | 'no_finish' | 'finish_conflict' | 'invalid_terminal' | 'stream'
  | 'missing_terminal' | 'multiple_terminals' | 'invalid_usage' | 'cancelled' | 'timeout' | 'network';
