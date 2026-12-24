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

/** Scoped to one stream invocation. Never attach to a serializable ProviderRequest. */
export interface TransportObserver {
  dispatch(body: unknown, route?: 'official' | 'official_injected' | 'custom'): void;
  /** Optional last-mile observation after a trusted wrapper rewrites the SDK body. */
  forwarded?(body: string, route: 'guarded' | 'replay', transform?: 'unchanged' | 'workspace_normalized'): void;
  headers(status: number): void;
  failed(aborted: boolean): void;
  frame(): void;
  finish(reason: string): void;
  issue(stage: ProtocolIssue): void;
}

export type ProtocolIssue = 'preflight' | 'http' | 'invalid_frame' | 'after_finish'
  | 'tool_delta' | 'incomplete_arguments' | 'missing_arguments' | 'missing_tool_id'
  | 'missing_tool_name' | 'no_finish' | 'finish_conflict' | 'invalid_terminal' | 'stream'
  | 'missing_terminal' | 'multiple_terminals' | 'invalid_usage' | 'cancelled' | 'timeout' | 'network';
