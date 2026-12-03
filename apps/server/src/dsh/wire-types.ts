/**
 * Structural wire vocabulary shared by the DSH production backend and its
 * transport adapter.
 *
 * The authoritative source of the shapes below is the fixed upstream tree
 * deepseek-harness@4b399c39 (packages/api/session-controller/src/types.ts and
 * packages/api/gateway/src/stream-protocol.ts). They are restated here rather
 * than imported because apps/web is a separate pnpm workspace and the server
 * package must not depend on a browser/client package. createDshBackend()
 * returns this interface structurally; apps/web wraps thrown DshBackendFailure
 * values into its own BackendFailure (see docs/work/dsh-backend.md).
 */
import type { JsonValue } from '@helmharness/runtime';

export type JsonObject = { [key: string]: JsonValue };

/** Session format version the Web client accepts for a follow opening. */
export const WIRE_HEADER_VERSION = 3;

/** Page size used when draining the service event log. */
export const EVENT_PAGE_SIZE = 10_000;

export type WireSessionHeader = {
  version: number;
  id: string;
  createdAt: number;
  cwd?: string;
  isSeeded: false;
};

/** One durable Session event on the browser wire. */
export type WireEvent = {
  seq: number;
  time: number;
  type: string;
  data: JsonValue;
  surfaceOp?: 'append' | {
    op: 'replace';
    startSeq: number;
    endSeq: number;
  };
  sourceEventSeqs?: number[];
};

export type WireRecord = {
  type: 'event';
  event: WireEvent;
};

export type ProjectionBaseline = {
  asOfSeq: number;
  values: JsonObject;
};

export type AssistantStreamFrame =
  | {
    type: 'start';
    attemptId: string;
    revision: number;
    startedAfterSeq: number;
    turn: number;
    step: number;
  }
  | {
    type: 'chunk';
    attemptId: string;
    revision: number;
    index: number;
    time: number;
    chunk: JsonValue;
  }
  | {
    type: 'end';
    attemptId: string;
    revision: number;
    index: number;
    outcome:
      | { kind: 'committed'; eventType: 'assistant/message'; seq: number }
      | { kind: 'abandoned' };
  };

export type AssistantStreamBaseline = {
  revision: number;
  activeAttempt?: {
    attemptId: string;
    startedAfterSeq: number;
    turn: number;
    step: number;
    nextIndex: number;
    stream: JsonValue[];
  };
};

export type FollowSnapshot = {
  type: 'snapshot';
  header: WireSessionHeader;
  cursor: number;
  records: WireRecord[];
  hasMore: boolean;
  projections: ProjectionBaseline;
  assistantStream?: AssistantStreamBaseline;
};

export type WireStreamError = {
  code: string;
  message: string;
};

export type WorkspaceView = {
  workspaceId: string;
  path: string;
  title: string;
  sessionIds: string[];
  createdAt: string;
  updatedAt: string;
};

export interface DshCallOptions {
  readonly signal: AbortSignal;
}

/** Integration options for the Web host's own failure class. */
export interface DshBackendOptions {
  /** REST control plane owns approvals unless a native approval plugin is explicitly installed. */
  readonly approvalTransport?: 'rest' | 'waterfall';
  /**
   * Build the host's wire error from the adapter's controlled failure. The Web
   * frontend passes its BackendFailure constructor so wireError() preserves
   * code/message/details without an adapter shim.
   */
  readonly failure?: (code: string, message: string, details: JsonValue) => Error;
}

/** One logical stream: emit ordered items, then end once. */
export interface DshStreamOptions {
  readonly emit: (value: JsonValue) => void;
  readonly end: (error?: WireStreamError) => void;
  readonly signal: AbortSignal;
}

/**
 * The wire boundary consumed by apps/web/server/frontend.ts. It matches
 * FrontendBackend exactly so an integration shim can pass it through.
 */
export interface DshBackend {
  call(method: string, payload: unknown, options: DshCallOptions): Promise<JsonValue>;
  openStream(method: string, payload: unknown, options: DshStreamOptions): () => void;
  /** Release service subscriptions and open streams. Does not close the service. */
  dispose(): Promise<void>;
}

/** A controlled failure carrying the code/message/details triple of the wire. */
export class DshBackendFailure extends Error {
  readonly code: string;
  readonly details: JsonValue;

  constructor(code: string, message: string, details: JsonValue = {}) {
    super(message);
    this.name = 'DshBackendFailure';
    this.code = code;
    this.details = details;
  }
}

/** Build a JSON-safe empty details object. */
export function emptyDetails(): JsonObject {
  return {};
}
