/** The only wire boundary between the Web frontend transport and an execution backend. */
import type { JsonValue, StreamError } from './contracts.ts'

export interface BackendCallOptions {
  readonly signal: AbortSignal
}

export interface BackendStreamOptions {
  readonly emit: (value: JsonValue) => void
  readonly end: (error?: StreamError) => void
  readonly signal: AbortSignal
}

/**
 * A caller supplies the unary answer and one logical stream at a time.
 * Payloads are unknown here; each concrete backend parses its own methods.
 */
export interface FrontendBackend {
  call(method: string, payload: unknown, options: BackendCallOptions): Promise<JsonValue>
  openStream(method: string, payload: unknown, options: BackendStreamOptions): () => void
}

/** A controlled business failure a backend can throw from call(). */
export class BackendFailure extends Error {
  readonly code: string
  readonly details: JsonValue

  constructor(code: string, message: string, details: JsonValue = {}) {
    super(message)
    this.name = 'BackendFailure'
    this.code = code
    this.details = details
  }
}

/** Project any throw into the wire error shape without leaking a stack. */
export function wireError(error: unknown): { code: string; message: string; details: JsonValue } {
  if (error instanceof BackendFailure) {
    return { code: error.code, message: error.message, details: error.details }
  }
  return {
    code: 'backend/internal',
    message: error instanceof Error ? error.message : String(error),
    details: {},
  }
}
