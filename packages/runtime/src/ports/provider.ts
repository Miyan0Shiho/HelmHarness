import type { AssistantMessage, ModelMessage, TokenUsage } from '../domain/messages.js';
import type { ToolDefinition } from './tools.js';

export interface ProviderRequest {
  readonly model: string;
  /** Stable system instructions; never part of durable history. */
  readonly instructions: string;
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly ToolDefinition[];
}

/**
 * Streaming events. The adapter owns SSE parsing and aggregation, and MUST
 * emit exactly one terminal `turn` event carrying the complete assistant
 * message and tool calls. Deltas are persisted by the Runtime before they are
 * published to subscribers.
 */
export type ProviderEvent =
  | { readonly type: 'content'; readonly delta: string }
  | { readonly type: 'reasoning'; readonly delta: string }
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  | { readonly type: 'turn'; readonly message: AssistantMessage; readonly usage: TokenUsage | null };

export interface Provider {
  readonly id: string;
  stream(request: ProviderRequest, options: { readonly signal: AbortSignal }): AsyncIterable<ProviderEvent>;
}
