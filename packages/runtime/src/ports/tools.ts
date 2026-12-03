import type { JsonObject, JsonValue } from '../domain/json.js';
import type { ToolCall } from '../domain/messages.js';

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** JSON Schema (draft-07 subset) describing the tool input object. */
  readonly inputSchema: JsonObject;
  /** File writes and shell execution are expected to set this. */
  readonly requiresApproval: boolean;
}

export interface PreparedToolCall {
  readonly call: ToolCall;
  /** Parsed and schema-validated arguments passed to the executor. */
  readonly input: JsonValue;
}

export interface ToolExecutionContext {
  readonly runId: string;
  readonly sessionId: string;
  readonly toolCallId: string;
  /** Aborted when the run is cancelled; executors should stop promptly. */
  readonly signal: AbortSignal;
}

export interface ToolResult {
  readonly content: string;
  readonly isError: boolean;
}

/**
 * Tool boundary. The Runtime validates JSON, uniqueness and JSON Schema
 * before approval. `prepare` performs adapter-specific normalisation only
 * (for example resolving a path); it must not cause side effects.
 */
export interface ToolRegistry {
  list(): readonly ToolDefinition[];
  prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall>;
  execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult>;
}
