import type { HistoryMessage, ModelMessage } from '../domain/messages.js';
import type { ToolDefinition } from '../ports/tools.js';

export interface EstimateOptions {
  /** True when provider history includes reasoning for every assistant turn (tools present). */
  readonly includeAllReasoning?: boolean;
}

/**
 * Character-based token approximation. It is used only for relative
 * comparisons and context-budget guards; it is never presented as billing or
 * exact provider usage.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function estimateMessageTokens(
  message: ModelMessage,
  options: EstimateOptions = {},
): number {
  let size = 4;
  switch (message.role) {
    case 'system':
    case 'user':
      size += estimateTokens(message.content);
      break;
    case 'assistant':
      size += estimateTokens(message.content);
      if (message.toolCalls.length > 0 || options.includeAllReasoning === true) {
        size += estimateTokens(message.reasoning);
      }
      for (const call of message.toolCalls) {
        size += estimateTokens(call.name) + estimateTokens(call.argumentsJson) + 8;
      }
      break;
    case 'tool':
      size += estimateTokens(message.content) + 8;
      break;
  }
  return size;
}

export function estimateMessagesTokens(
  messages: readonly ModelMessage[],
  options: EstimateOptions = {},
): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message, options);
  return total;
}

export function estimateHistoryTokens(
  messages: readonly HistoryMessage[],
  options: EstimateOptions = {},
): number {
  return estimateMessagesTokens(messages, options);
}

/** Tool definitions are part of the provider request and therefore the context budget. */
export function estimateToolDefinitionsTokens(tools: readonly ToolDefinition[]): number {
  let total = 0;
  for (const tool of tools) {
    const schema = JSON.stringify(tool.inputSchema) ?? '';
    total += estimateTokens(tool.name) + estimateTokens(tool.description) + estimateTokens(schema) + 16;
  }
  return total;
}
