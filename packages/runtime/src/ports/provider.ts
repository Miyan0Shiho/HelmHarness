import type { AssistantMessage, ModelMessage, TokenUsage } from '../domain/messages.js';
import { RuntimeError } from '../domain/errors.js';
import type { ToolDefinition } from './tools.js';

/** Conservative per-image context charge documented for DeepSeek vision. */
export const DEFAULT_IMAGE_INPUT_TOKENS = 1_024;

/**
 * Provider-declared input capabilities. Absence means "unknown": the Runtime
 * must not send images and must not charge image tokens. A provider may opt in
 * for all of its models or only for exact model ids, so a custom model is
 * never treated as vision-capable by accident.
 */
export interface ProviderCapabilities {
  /** True when every model served by this provider accepts image content. */
  readonly imageInput?: boolean;
  /** Exact model ids that accept image content; ignored when imageInput is true. */
  readonly imageInputModels?: readonly string[];
  /** Non-negative integer token charge per image for the context budget. */
  readonly imageTokensPerImage?: number;
}

export function providerAcceptsImages(
  capabilities: ProviderCapabilities | undefined,
  model: string,
): boolean {
  if (capabilities === undefined) return false;
  if (capabilities.imageInput === true) return true;
  return capabilities.imageInputModels?.includes(model) === true;
}

export function providerImageTokensPerImage(
  capabilities: ProviderCapabilities | undefined,
  model: string,
): number {
  if (!providerAcceptsImages(capabilities, model)) return 0;
  const charge = capabilities?.imageTokensPerImage ?? DEFAULT_IMAGE_INPUT_TOKENS;
  if (!Number.isSafeInteger(charge) || charge < 0) {
    throw new RuntimeError('INVALID_INPUT', 'imageTokensPerImage must be a non-negative safe integer');
  }
  return charge;
}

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
 * message and tool calls. Usage frames, including those following a wire
 * finish_reason, must precede this terminal event. Deltas are persisted by
 * the Runtime before they are published to subscribers.
 */
export type ProviderEvent =
  | { readonly type: 'content'; readonly delta: string }
  | { readonly type: 'reasoning'; readonly delta: string }
  | {
      readonly type: 'tool_call_delta';
      readonly index: number;
      readonly id?: string | undefined;
      readonly name?: string | undefined;
      readonly argumentsDelta?: string | undefined;
    }
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  | { readonly type: 'turn'; readonly message: AssistantMessage; readonly usage: TokenUsage | null };

export interface Provider {
  readonly id: string;
  /** Optional input capabilities; omitted means text only / unknown. */
  readonly capabilities?: ProviderCapabilities | undefined;
  stream(request: ProviderRequest, options: {
    readonly signal: AbortSignal;
    readonly observer?: import('../diagnostics.js').TransportObserver;
  }): AsyncIterable<ProviderEvent>;
}
