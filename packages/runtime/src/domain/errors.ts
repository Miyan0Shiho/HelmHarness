import type { JsonObject } from './json.js';

export type RuntimeErrorCode =
  | 'INVALID_INPUT'
  | 'SESSION_BUSY'
  | 'RUN_NOT_FOUND'
  | 'RUN_ALREADY_FINISHED'
  | 'APPROVAL_NOT_FOUND'
  | 'APPROVAL_ALREADY_RESOLVED'
  | 'COMPACTION_BUSY'
  | 'COMPACTION_NOT_FOUND'
  | 'COMPACTION_ALREADY_FINISHED'
  | 'TOOL_INPUT_INVALID'
  | 'TOOL_SCHEMA_INVALID'
  | 'TOOL_LOOP_LIMIT'
  | 'INCOMPLETE_RESPONSE'
  | 'CONTEXT_BUDGET_EXCEEDED'
  | 'STORE_FAILURE'
  | 'INTERNAL';

/** Stable, serializable error shape persisted with run events. */
export interface SerializedError {
  readonly code: string;
  readonly message: string;
  readonly status: number | null;
  readonly details: JsonObject | null;
}

export class RuntimeError extends Error {
  readonly code: RuntimeErrorCode;
  readonly details: JsonObject | null;

  constructor(code: RuntimeErrorCode, message: string, details: JsonObject | null = null) {
    super(message);
    this.name = 'RuntimeError';
    this.code = code;
    this.details = details;
  }
}

export type ProviderErrorCode =
  | 'provider_auth'
  | 'provider_quota'
  | 'provider_rate_limit'
  | 'provider_bad_request'
  | 'provider_network'
  | 'provider_unavailable'
  | 'provider_aborted'
  | 'provider_protocol'
  | 'provider_unknown';

export interface ProviderErrorOptions {
  readonly status?: number | null;
  readonly retriable?: boolean;
  readonly details?: JsonObject;
}

/**
 * Provider failures are typed at the adapter boundary so the kernel never
 * decides cancellation from a string message.
 */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status: number | null;
  readonly retriable: boolean;
  readonly details: JsonObject | null;

  constructor(code: ProviderErrorCode, message: string, options: ProviderErrorOptions = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = options.status ?? null;
    this.retriable = options.retriable ?? false;
    this.details = options.details ?? null;
  }
}

/** Raised by a ToolRegistry when arguments do not satisfy its contract. */
export class ToolInputError extends Error {
  readonly code = 'TOOL_INPUT_INVALID';
  readonly issues: readonly string[];

  constructor(message: string, issues: readonly string[] = []) {
    super(message);
    this.name = 'ToolInputError';
    this.issues = issues;
  }
}

export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'AbortError' ||
    error.name === 'APIUserAbortError' ||
    error.message === 'This operation was aborted' ||
    error.message === 'The operation was aborted'
  );
}

export function toRuntimeError(
  error: unknown,
  fallback: RuntimeErrorCode = 'INTERNAL',
  context: string | null = null,
): RuntimeError {
  if (error instanceof RuntimeError) return error;
  if (error instanceof ProviderError) {
    return new RuntimeError(fallback, error.message, {
      providerCode: error.code,
      status: error.status,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new RuntimeError(fallback, context === null ? message : `${context}: ${message}`, null);
}

export function serializeError(error: unknown): SerializedError {
  if (error instanceof ProviderError) {
    return {
      code: error.code,
      message: error.message,
      status: error.status,
      details: error.details,
    };
  }
  if (error instanceof RuntimeError) {
    return {
      code: error.code,
      message: error.message,
      status: null,
      details: error.details,
    };
  }
  if (error instanceof ToolInputError) {
    return {
      code: error.code,
      message: error.message,
      status: null,
      details: error.issues.length === 0 ? null : { issues: [...error.issues] },
    };
  }
  if (isAbortError(error)) {
    return { code: 'aborted', message: 'Operation aborted', status: null, details: null };
  }
  if (error instanceof Error) {
    return { code: 'internal', message: error.message, status: null, details: null };
  }
  return { code: 'internal', message: String(error), status: null, details: null };
}
