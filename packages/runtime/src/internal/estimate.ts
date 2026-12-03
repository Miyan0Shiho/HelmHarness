import type { HistoryMessage, ModelMessage } from '../domain/messages.js';

/**
 * Character-based token approximation. It is used only for relative
 * comparisons (did compaction shrink the projection?) and never presented as
 * an exact token count. Real provider usage is recorded separately.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function estimateMessageTokens(message: ModelMessage): number {
  let size = 4;
  switch (message.role) {
    case 'system':
    case 'user':
      size += estimateTokens(message.content);
      break;
    case 'assistant':
      size += estimateTokens(message.content);
      if (message.toolCalls.length > 0) size += estimateTokens(message.reasoning);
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

export function estimateMessagesTokens(messages: readonly ModelMessage[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

export function estimateHistoryTokens(messages: readonly HistoryMessage[]): number {
  return estimateMessagesTokens(messages);
}
