import type { JsonObject, JsonValue } from '../domain/json.js';
import type { ToolCall } from '../domain/messages.js';
import type { ToolContentBlock } from '../domain/tool-content.js';

export type ToolConcurrencyMode = 'read_only_parallel' | 'exclusive';

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** JSON Schema (draft-07 subset) describing the tool input object. */
  readonly inputSchema: JsonObject;
  /** File writes and shell execution are expected to set this. */
  readonly requiresApproval: boolean;
  /** Optional concurrency classification; read-only tools may run concurrently in a batch. */
  readonly concurrency?: ToolConcurrencyMode | undefined;
}

export interface PreparedToolCall {
  readonly call: ToolCall;
  /** Local file adapter hint. Backslashes in submitted paths are literal
   * characters unless the adapter resolves them as separators. Read snapshots
   * always use '/' between path components. Not part of the model input. */
  readonly backslashSeparates?: boolean;
  /** Parsed and schema-validated arguments passed to the executor. */
  readonly input: JsonValue;
}

export interface ToolProgressChunk {
  readonly stream?: 'stdout' | 'stderr' | 'status' | undefined;
  readonly text: string;
}

export interface ToolExecutionContext {
  readonly runId: string;
  readonly sessionId: string;
  readonly toolCallId: string;
  /** Aborted when the run is cancelled; executors should stop promptly. */
  readonly signal: AbortSignal;
  /** Optional streaming progress callback for live shell output or long-running tools. */
  readonly onProgress?: ((chunk: ToolProgressChunk) => void) | undefined;
  /** Optional observation of the exact buffer used by the built-in reader.
   * The digest stays local to the adapter boundary, outside ToolResult. */
  readonly onFileRead?: ((snapshot: {
    readonly relativePath: string; readonly sha256: string; readonly bytes: number;
    /** LF split positions, including the one after a final LF. Selection is [start, end). */
    readonly lines: number; readonly start: number; readonly end: number;
    /** Count shown by the adapter, independent of the LF split positions used for selection. */
    readonly headerMode?: 'physical' | 'positions';
    /** Whole-buffer facts, independent of selection, clipping and UTF-8 validity. */
    readonly physicalLines?: number;
    readonly endsWithLf?: boolean;
    /** Empty after excluding one LF or CRLF terminator. Null for a zero-byte file. */
    readonly lastPhysicalLineEmpty?: boolean | null;
    readonly selectedChars: number; readonly returnedChars: number; readonly exactUtf8: boolean;
  }) => void) | undefined;
  /** Runtime-owned dispatch for programmatic calls; adapters must never bypass it. */
  readonly invokeTool?: (name: string, input: JsonValue, options?: { readonly signal?: AbortSignal }) => Promise<ToolResult>;
}

export interface ToolResult {
  /**
   * Mandatory plain-text fallback. It must describe anything the model cannot
   * see directly (for example an image) and never contain base64 image data.
   */
  readonly content: string;
  readonly isError: boolean;
  /**
   * Optional rich content for MCP/image/browser tools. Consumers that only
   * understand text must project it with renderToolContentText().
   */
  readonly contentBlocks?: readonly ToolContentBlock[] | undefined;
  /** Optional structured JSON result; persisted and budgeted separately. */
  readonly structuredContent?: JsonValue | undefined;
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
