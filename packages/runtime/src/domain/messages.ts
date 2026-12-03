/**
 * Persisted conversation history and the subset exposed to a model provider.
 * Reasoning is kept separate from assistant content and never merged into it.
 */

export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'unknown';

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  /** Raw JSON text exactly as produced by the model; validated before execution. */
  readonly argumentsJson: string;
}

export interface UserMessage {
  readonly role: 'user';
  readonly content: string;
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
  readonly content: string;
  readonly isError: boolean;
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
}

export const EMPTY_USAGE: TokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
};
