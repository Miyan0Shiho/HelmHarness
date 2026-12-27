import type { HistoryMessage, ModelMessage } from '../domain/messages.js';
import { RuntimeError } from '../domain/errors.js';
import { renderToolContentText } from '../domain/tool-content.js';
import type { ToolDefinition } from '../ports/tools.js';

export interface EstimateOptions {
  /** True when provider history includes reasoning for every assistant turn (tools present). */
  readonly includeAllReasoning?: boolean;
  /**
   * Conservative context charge per image block when the selected provider and
   * model accept image input. Zero/omitted means images are not sent (the
   * text descriptor still counts).
   */
  readonly imageTokensPerImage?: number;
}

/**
 * Conservative multilingual token approximation.
 *
 * ASCII is estimated at ~4 characters per token. Every non-ASCII code point
 * is charged at least one token, and emoji/symbol code points are charged two,
 * which deliberately overestimates Chinese and emoji-heavy text. It is used
 * for safety margins and relative comparisons only; it is NOT a tokenizer,
 * billing figure, or exact provider usage.
 */
export function estimateTokens(text: string): number {
  let cost = 0;
  for (const char of text) cost += codePointCost(char.codePointAt(0)!);
  return Math.ceil(cost);
}

// Quarter-token increments are exact in binary. Round only after joining
// text fragments, so adjacent ASCII spans share the same final token.
function codePointCost(code: number): number {
  return code <= 0x7f ? 0.25 : isEmojiOrSymbol(code) ? 2 : 1;
}

/** Longest scalar-aligned prefix within the budget, with its unrounded cost.
 * A small segment must not scan or copy the entire remaining document. */
export function measureTokenPrefix(text: string, maxTokens: number): { end: number; cost: number } {
  const limit = Math.floor(maxTokens);
  let end = 0;
  let cost = 0;
  for (const char of text) {
    const next = cost + codePointCost(char.codePointAt(0)!);
    if (next > limit) break;
    end += char.length;
    cost = next;
  }
  return { end, cost };
}

/** Walk scalar boundaries backwards without materializing an array of characters. */
export function takeTokenSuffix(text: string, maxTokens: number): string {
  const limit = Math.floor(maxTokens);
  let start = text.length;
  let cost = 0;
  while (start > 0) {
    let index = start - 1;
    if (index > 0 && text.codePointAt(index - 1)! > 0xffff) index--;
    cost += codePointCost(text.codePointAt(index)!);
    if (cost > limit) break;
    start = index;
  }
  return text.slice(start);
}

function isEmojiOrSymbol(code: number): boolean {
  return (
    code >= 0x1f000
    || (code >= 0x2600 && code <= 0x27bf)
    || (code >= 0x2b00 && code <= 0x2bff)
    || code === 0x200d
    || code === 0xfe0f
  );
}

/** Prefix subtraction and hard context checks both require exact integers. */
export function checkedTokenEstimate(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RuntimeError('INVALID_INPUT', 'Context token estimate is outside the non-negative safe integer range');
  }
  return value;
}

export function estimateMessageTokens(
  message: ModelMessage,
  options: EstimateOptions = {},
): number {
  let size = 4;
  switch (message.role) {
    case 'system':
      size += estimateTokens(message.content);
      break;
    case 'user': {
      size += estimateTokens(message.content);
      if (message.contentBlocks !== undefined && message.contentBlocks.length > 0) {
        const blockText = renderToolContentText(message.contentBlocks);
        if (blockText !== '') size += estimateTokens(blockText);
        const images = message.contentBlocks.filter(block => block.type === 'image').length;
        size += images * checkedTokenEstimate(options.imageTokensPerImage ?? 0);
      }
      break;
    }
    case 'assistant':
      size += estimateTokens(message.content);
      if (message.toolCalls.length > 0 || options.includeAllReasoning === true) {
        size += estimateTokens(message.reasoning);
      }
      for (const call of message.toolCalls) {
        size += estimateTokens(call.name) + estimateTokens(call.argumentsJson) + 8;
      }
      break;
    case 'tool': {
      // The text fallback and the typed blocks describe overlapping content.
      // Count the larger textual projection so a rich result is never
      // under-budgeted, without charging the same text twice. Image base64
      // stays out: renderToolContentText only emits a short descriptor.
      const blockText =
        message.contentBlocks === undefined || message.contentBlocks.length === 0
          ? ''
          : renderToolContentText(message.contentBlocks);
      size += Math.max(estimateTokens(message.content), estimateTokens(blockText)) + 8;
      const images =
        message.contentBlocks === undefined
          ? 0
          : message.contentBlocks.filter(block => block.type === 'image').length;
      size += images * checkedTokenEstimate(options.imageTokensPerImage ?? 0);
      if (message.structuredContent !== undefined) {
        size += estimateTokens(JSON.stringify(message.structuredContent) ?? '');
      }
      break;
    }
  }
  return checkedTokenEstimate(size);
}

export function estimateMessagesTokens(
  messages: readonly ModelMessage[],
  options: EstimateOptions = {},
): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message, options);
  return checkedTokenEstimate(total);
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
