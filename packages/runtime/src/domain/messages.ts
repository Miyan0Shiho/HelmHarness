/**
 * Persisted conversation history and the subset exposed to a model provider.
 * Reasoning is kept separate from assistant content and never merged into it.
 */
import { z } from 'zod';
import type { JsonValue } from './json.js';
import type { ToolContentBlock } from './tool-content.js';

export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'unknown';

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  /** Raw JSON text exactly as produced by the model; validated before execution. */
  readonly argumentsJson: string;
}

/** Host-supplied display metadata. The complete content remains model/audit input. */
export const UserMessageOriginSchema = z.object({
  kind: z.literal('automation'),
  label: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]+$/u),
}).strict().readonly();
export type UserMessageOrigin = z.infer<typeof UserMessageOriginSchema>;

export interface UserMessage {
  readonly role: 'user';
  readonly content: string;
  readonly origin?: UserMessageOrigin | undefined;
  /** Optional multimodal blocks (images/resources) attached directly to the user turn. */
  readonly contentBlocks?: readonly ToolContentBlock[] | undefined;
}

export interface AssistantMessage {
  readonly role: 'assistant';
  readonly content: string;
  /** Empty string when the provider produced no reasoning content. */
  readonly reasoning: string;
  readonly toolCalls: readonly ToolCall[];
  readonly finishReason: FinishReason;
}

export interface ToolMessage {
  readonly role: 'tool';
  readonly toolCallId: string;
  /**
   * Mandatory plain-text fallback. Text-only providers, token estimates,
   * compaction summaries and older stores read this and nothing else.
   */
  readonly content: string;
  readonly isError: boolean;
  /** Optional typed blocks for image/resource-capable consumers. */
  readonly contentBlocks?: readonly ToolContentBlock[] | undefined;
  /** Optional JSON value returned alongside the blocks. */
  readonly structuredContent?: JsonValue | undefined;
}

export type HistoryMessage = UserMessage | AssistantMessage | ToolMessage;

/** System messages exist only in the model-visible projection, not in durable history. */
export interface SystemMessage {
  readonly role: 'system';
  readonly content: string;
}

export type ModelMessage = SystemMessage | HistoryMessage;

export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  /** Provider-reported prompt tokens served from cache, when available. */
  readonly cachedPromptTokens?: number | undefined;
  /** Provider-reported prompt tokens that missed cache, when available. */
  readonly cacheMissPromptTokens?: number | undefined;
  /** Provider-reported reasoning tokens inside completion, when available. */
  readonly reasoningTokens?: number | undefined;
}

export const EMPTY_USAGE: TokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
};
