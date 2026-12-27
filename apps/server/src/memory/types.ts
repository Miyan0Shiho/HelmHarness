import type { HistoryMessage } from '@helmharness/runtime';
import type { MemoryIdentity, MemoryScope } from './scope.ts';

export type { MemoryIdentity, MemoryScope } from './scope.ts';
export { DEFAULT_MEMORY_IDENTITY, GLOBAL_PROJECT_SCOPE, normalizeIdentity, resolveProjectScope, scopeKey } from './scope.ts';

/**
 * Defaults follow codex-rs/config/src/types.rs (DEFAULT_MEMORIES_*): small bounded
 * work per run, sessions must be idle before they are summarised, and entries
 * that were never used expire.
 */
export interface MemoryConfig {
  /** Master switch. Off by default, like Codex local memories. */
  readonly enabled: boolean;
  /** Whether finished sessions may feed the pipeline. */
  readonly generate: boolean;
  /** Whether the consolidated summary is injected into new runs. */
  readonly use: boolean;
  readonly maxSessionsPerRun: number;
  readonly maxSessionAgeDays: number;
  readonly minSessionIdleHours: number;
  readonly maxSummariesForConsolidation: number;
  readonly maxUnusedDays: number;
  readonly concurrency: number;
  readonly leaseSeconds: number;
  readonly retryDelaySeconds: number;
  readonly maxRolloutBytes: number;
  readonly maxSummaryBytes: number;
  readonly maxSearchResults: number;
}

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  enabled: false,
  generate: true,
  use: true,
  maxSessionsPerRun: 2,
  maxSessionAgeDays: 10,
  minSessionIdleHours: 6,
  maxSummariesForConsolidation: 256,
  maxUnusedDays: 30,
  concurrency: 8,
  leaseSeconds: 3_600,
  retryDelaySeconds: 3_600,
  maxRolloutBytes: 200_000,
  maxSummaryBytes: 10_000,
  maxSearchResults: 8,
};

export interface MemorySessionInfo {
  readonly sessionId: string;
  readonly cwd: string;
  readonly title: string | null;
  readonly updatedAt: number;
  readonly identity?: MemoryIdentity;
  readonly projectScope?: string;
  readonly sourceSessionId?: string | null;
}

/** Read-only view of the durable conversation store; the memory module never writes sessions. */
export interface MemorySessionSource {
  listSessions(): Promise<readonly MemorySessionInfo[]>;
  /** Exact existence check so orphan cleanup never drops memory due to a listing cap. */
  sessionExists(sessionId: string): Promise<boolean>;
  loadMessages(sessionId: string): Promise<readonly HistoryMessage[]>;
  /** True while a run is active; such sessions are never summarised. */
  isActive(sessionId: string): Promise<boolean>;
}

export interface MemoryModelRequest {
  readonly diagnostic?: {
    readonly phase: 'extract' | 'consolidate';
    readonly sources: readonly string[];
    readonly operationId: string;
  };
  readonly system: string;
  readonly user: string;
  readonly signal: AbortSignal;
}

/** One auxiliary, tool-free model call. Implemented over the configured Provider. */
export interface MemoryModel {
  readonly diagnostics?: import('@helmharness/runtime').DiagnosticPort;
  complete(request: MemoryModelRequest): Promise<string>;
}

export type Stage1Status = 'running' | 'succeeded' | 'succeeded_no_output' | 'failed';
export type OutputProvenance = 'extracted' | 'user_edited';
export type NoteKind = 'remember' | 'forget' | 'correct';
export type NoteProvenance = 'user_note' | 'agent_recorded';

export interface Stage1Output {
  readonly sessionId: string;
  readonly cwd: string;
  readonly userId: string;
  readonly agentId: string;
  readonly projectScope: string;
  readonly sourceSessionId: string | null;
  readonly provenance: OutputProvenance;
  readonly sourceUpdatedAt: number;
  readonly generatedAt: number;
  readonly slug: string;
  readonly fileName: string;
  readonly summary: string;
  readonly usageCount: number;
  readonly lastUsage: number | null;
}

export interface MemoryNote {
  readonly noteId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly projectScope: string;
  readonly kind: NoteKind;
  readonly provenance: NoteProvenance;
  readonly text: string;
  readonly userQuote: string | null;
  readonly sessionId: string | null;
  readonly createdAt: number;
}

export interface MemorySearchHit {
  readonly kind: 'summary' | 'note';
  readonly id: string;
  readonly fileName: string | null;
  readonly sessionId: string | null;
  readonly cwd: string | null;
  readonly projectScope: string;
  readonly provenance: OutputProvenance | NoteProvenance;
  readonly snippet: string;
  readonly usageCount: number;
  readonly updatedAt: number;
}

export interface MemoryCitationEntry {
  readonly path: string;
  readonly fileName: string;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
  readonly note: string;
}

export interface MemoryCitation {
  readonly entries: readonly MemoryCitationEntry[];
  readonly rolloutIds: readonly string[];
}

export type MemoryAuditKind = 'injected' | 'read' | 'search' | 'cited' | 'note';

export interface MemoryAuditEntry {
  readonly eventId: string;
  readonly sessionId: string;
  readonly runId: string | null;
  readonly scopeKey: string;
  readonly kind: MemoryAuditKind;
  readonly targetId: string | null;
  readonly detail: Record<string, unknown>;
  readonly createdAt: number;
}

export interface SessionMemoryAudit {
  readonly injections: readonly MemoryAuditEntry[];
  readonly reads: readonly MemoryAuditEntry[];
  readonly citations: readonly MemoryAuditEntry[];
  readonly searches: readonly MemoryAuditEntry[];
  readonly notes: readonly MemoryAuditEntry[];
}

export type Phase2Status = 'skipped_no_input' | 'superseded' | 'unchanged' | 'updated' | 'busy' | 'failed' | 'not_run';

export interface PipelineReport {
  readonly skipped?: 'disabled' | 'no_model' | 'aborted';
  readonly claimed: number;
  readonly withOutput: number;
  readonly noOutput: number;
  readonly failed: number;
  readonly phase2: Phase2Status;
  readonly scopesUpdated: number;
  readonly scopeReports: Readonly<Record<string, Phase2Status>>;
}

export interface ScopedSummaryRecord {
  readonly scope: MemoryScope;
  readonly scopeKey: string;
  readonly text: string;
  readonly inputSignature: string;
  readonly generatedAt: number;
}

export class MemoryError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = 'MemoryError';
    this.code = code;
  }
}
