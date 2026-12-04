import type { JsonValue } from '../domain/json.js';
import type { ToolResult } from '../ports/tools.js';
import {
  TOOL_CONTENT_LIMITS,
  base64DecodedBytes,
  isBoundedJsonValue,
  isToolImageMediaType,
  renderToolContentText,
  type ToolContentBlock,
  type ToolImageContentBlock,
  type ToolResourceContentBlock,
  type ToolTextContentBlock,
} from '../domain/tool-content.js';
import { RuntimeError } from '../domain/errors.js';

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/u;

/**
 * Validate and canonicalise one executor result before it becomes a
 * `tool.finished` event. Invalid rich content is rejected as a tool error
 * instead of being persisted, because a broken block would otherwise poison
 * every later replay and provider projection.
 *
 * The plain `content` field is preserved as the text fallback. When a result
 * carries blocks but no fallback, the fallback is derived from
 * renderToolContentText(). Any image base64 accidentally embedded in the
 * fallback is replaced by a descriptor so summaries and budgets cannot ingest
 * binary payloads.
 */
export function normalizeToolResult(toolName: string, result: ToolResult): ToolResult {
  if (typeof result !== 'object' || result === null) {
    throw invalid(toolName, 'result is not an object');
  }
  if (typeof result.content !== 'string') {
    throw invalid(toolName, 'content must be a string');
  }
  if (typeof result.isError !== 'boolean') {
    throw invalid(toolName, 'isError must be a boolean');
  }

  const rawBlocks: unknown = result.contentBlocks;
  let blocks: ToolContentBlock[] | undefined;
  if (rawBlocks !== undefined) {
    if (!Array.isArray(rawBlocks)) throw invalid(toolName, 'contentBlocks must be an array');
    if (rawBlocks.length > TOOL_CONTENT_LIMITS.maxBlocks) {
      throw invalid(
        toolName,
        `contentBlocks has ${String(rawBlocks.length)} items; the limit is ${String(TOOL_CONTENT_LIMITS.maxBlocks)}`,
      );
    }
    blocks = rawBlocks.map(block => validateBlock(toolName, block));
    if (blocks.length === 0) blocks = undefined;
    if (blocks !== undefined) assertTotals(toolName, blocks);
  }

  let structuredContent: JsonValue | undefined;
  const rawStructured: unknown = result.structuredContent;
  if (rawStructured !== undefined) {
    if (!isBoundedJsonValue(rawStructured)) {
      throw invalid(toolName, 'structuredContent must be a bounded JSON value');
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(rawStructured) ?? '';
    } catch {
      throw invalid(toolName, 'structuredContent is not JSON-serializable');
    }
    if (serialized.length > TOOL_CONTENT_LIMITS.maxStructuredContentChars) {
      throw invalid(
        toolName,
        `structuredContent exceeds ${String(TOOL_CONTENT_LIMITS.maxStructuredContentChars)} characters`,
      );
    }
    structuredContent = rawStructured;
  }

  let content = result.content;
  if (blocks !== undefined) {
    for (const block of blocks) {
      if (block.type !== 'image') continue;
      if (block.data.length < 32 || !content.includes(block.data)) continue;
      content = content.split(block.data).join(`[image ${block.mimeType} data omitted]`);
    }
  }
  if (content.trim() === '' && blocks !== undefined) {
    content = renderToolContentText(blocks);
  }
  if (content.trim() === '' && structuredContent !== undefined) {
    content = JSON.stringify(structuredContent) ?? '';
  }
  if (content.length > TOOL_CONTENT_LIMITS.maxFallbackChars) {
    throw invalid(
      toolName,
      `content exceeds ${String(TOOL_CONTENT_LIMITS.maxFallbackChars)} characters`,
    );
  }
  if (content.trim() === '' && blocks === undefined && structuredContent === undefined) {
    content = '(tool returned no output)';
  }

  return {
    content,
    isError: result.isError,
    ...(blocks === undefined ? {} : { contentBlocks: blocks }),
    ...(structuredContent === undefined ? {} : { structuredContent }),
  };
}

function assertTotals(toolName: string, blocks: readonly ToolContentBlock[]): void {
  let textChars = 0;
  let imageBytes = 0;
  for (const block of blocks) {
    if (block.type === 'text') textChars += block.text.length;
    else if (block.type === 'resource') textChars += block.text?.length ?? 0;
    else imageBytes += base64DecodedBytes(block.data);
  }
  if (textChars > TOOL_CONTENT_LIMITS.maxTotalTextChars) {
    throw invalid(
      toolName,
      `text content exceeds ${String(TOOL_CONTENT_LIMITS.maxTotalTextChars)} characters`,
    );
  }
  if (imageBytes > TOOL_CONTENT_LIMITS.maxTotalImageBytes) {
    throw invalid(
      toolName,
      `images exceed the ${String(TOOL_CONTENT_LIMITS.maxTotalImageBytes)}-byte total limit`,
    );
  }
}

function validateBlock(toolName: string, value: unknown): ToolContentBlock {
  if (typeof value !== 'object' || value === null) {
    throw invalid(toolName, 'content block is not an object');
  }
  const type = Reflect.get(value, 'type');
  if (type === 'text') return validateTextBlock(toolName, value);
  if (type === 'image') return validateImageBlock(toolName, value);
  if (type === 'resource') return validateResourceBlock(toolName, value);
  throw invalid(toolName, 'content block has an unsupported type');
}

function validateTextBlock(toolName: string, value: object): ToolTextContentBlock {
  const text = Reflect.get(value, 'text');
  if (typeof text !== 'string') throw invalid(toolName, 'text block requires a string text');
  if (text.length > TOOL_CONTENT_LIMITS.maxTextBlockChars) {
    throw invalid(
      toolName,
      `text block exceeds ${String(TOOL_CONTENT_LIMITS.maxTextBlockChars)} characters`,
    );
  }
  return { type: 'text', text };
}

function validateImageBlock(toolName: string, value: object): ToolImageContentBlock {
  const mimeType = Reflect.get(value, 'mimeType');
  if (typeof mimeType !== 'string' || !isToolImageMediaType(mimeType)) {
    throw invalid(toolName, 'image block requires a supported mimeType');
  }
  const data = Reflect.get(value, 'data');
  if (typeof data !== 'string' || data.length === 0) {
    throw invalid(toolName, 'image block requires base64 data');
  }
  if (!BASE64_PATTERN.test(data) || data.length % 4 !== 0) {
    throw invalid(toolName, 'image data must be standard base64 without a data: prefix');
  }
  const bytes = base64DecodedBytes(data);
  if (bytes > TOOL_CONTENT_LIMITS.maxImageBytes) {
    throw invalid(
      toolName,
      `image block exceeds the ${String(TOOL_CONTENT_LIMITS.maxImageBytes)}-byte limit`,
    );
  }
  const name = optionalLabel(toolName, value, 'name');
  const alt = optionalLabel(toolName, value, 'alt');
  return {
    type: 'image',
    mimeType,
    data,
    ...(name === undefined ? {} : { name }),
    ...(alt === undefined ? {} : { alt }),
  };
}

function validateResourceBlock(toolName: string, value: object): ToolResourceContentBlock {
  const uri = Reflect.get(value, 'uri');
  if (typeof uri !== 'string' || uri.length === 0 || uri.length > TOOL_CONTENT_LIMITS.maxUriChars) {
    throw invalid(toolName, 'resource block requires a bounded uri');
  }
  const mimeType = Reflect.get(value, 'mimeType');
  if (
    mimeType !== undefined
    && (typeof mimeType !== 'string' || mimeType.length === 0
      || mimeType.length > TOOL_CONTENT_LIMITS.maxMimeTypeChars)
  ) {
    throw invalid(toolName, 'resource mimeType must be a bounded string');
  }
  const text = Reflect.get(value, 'text');
  if (text !== undefined) {
    if (typeof text !== 'string') throw invalid(toolName, 'resource text must be a string');
    if (text.length > TOOL_CONTENT_LIMITS.maxResourceTextChars) {
      throw invalid(
        toolName,
        `resource text exceeds ${String(TOOL_CONTENT_LIMITS.maxResourceTextChars)} characters`,
      );
    }
  }
  const name = optionalLabel(toolName, value, 'name');
  return {
    type: 'resource',
    uri,
    ...(mimeType === undefined ? {} : { mimeType }),
    ...(text === undefined ? {} : { text }),
    ...(name === undefined ? {} : { name }),
  };
}

function optionalLabel(toolName: string, value: object, key: 'name' | 'alt'): string | undefined {
  const label = Reflect.get(value, key);
  if (label === undefined) return undefined;
  if (typeof label !== 'string' || label.length > TOOL_CONTENT_LIMITS.maxLabelChars) {
    throw invalid(toolName, key + ' must be a bounded string');
  }
  return label;
}

function invalid(toolName: string, reason: string): RuntimeError {
  return new RuntimeError('INVALID_INPUT', `Tool "${toolName}" returned an invalid result: ${reason}`);
}
