import type { JsonValue } from './json.js';

/**
 * Rich, optional tool-result content.
 *
 * `ToolResult.content` (and `ToolMessage.content`) stays the mandatory plain
 * text fallback. These blocks carry data that a text-only provider cannot
 * consume directly (images and embedded resources); every consumer that only
 * understands text must project them through renderToolContentText(), which
 * never emits image base64. The fallback string is what budgets and compaction
 * summaries read, so persistent history never turns into an image store for
 * text models.
 */

export type ToolImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export const TOOL_IMAGE_MEDIA_TYPES: readonly ToolImageMediaType[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
];

export interface ToolTextContentBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface ToolImageContentBlock {
  readonly type: 'image';
  readonly mimeType: ToolImageMediaType;
  /** Raw base64 payload without a `data:` URL prefix. */
  readonly data: string;
  readonly name?: string | undefined;
  readonly alt?: string | undefined;
}

/** An MCP-style embedded resource; inline text must stay textual. */
export interface ToolResourceContentBlock {
  readonly type: 'resource';
  readonly uri: string;
  readonly mimeType?: string | undefined;
  readonly text?: string | undefined;
  readonly name?: string | undefined;
}

export type ToolContentBlock =
  | ToolTextContentBlock
  | ToolImageContentBlock
  | ToolResourceContentBlock;

/**
 * Hard bounds applied by the Runtime before a result becomes durable history.
 * They bound SQLite rows, provider requests and compaction inputs; they are
 * not a transport limit for external services.
 */
export const TOOL_CONTENT_LIMITS = {
  maxBlocks: 64,
  maxTextBlockChars: 1_000_000,
  /** Combined text-block and resource-text characters in one result. */
  maxTotalTextChars: 2_000_000,
  maxFallbackChars: 2_000_000,
  /** Decoded bytes for one image block. */
  maxImageBytes: 4 * 1024 * 1024,
  /** Decoded bytes across all image blocks in one result. */
  maxTotalImageBytes: 8 * 1024 * 1024,
  maxResourceTextChars: 200_000,
  maxStructuredContentChars: 262_144,
  maxLabelChars: 256,
  maxUriChars: 2_048,
  maxMimeTypeChars: 200,
  /** Nested JSON depth accepted inside structuredContent. */
  maxStructuredContentDepth: 32,
} as const;

export function isToolImageMediaType(value: string): value is ToolImageMediaType {
  return (TOOL_IMAGE_MEDIA_TYPES as readonly string[]).includes(value);
}

/** Decoded byte count of standard base64 without allocating a Buffer. */
export function base64DecodedBytes(data: string): number {
  if (data.length === 0) return 0;
  let padding = 0;
  if (data.endsWith('==')) padding = 2;
  else if (data.endsWith('=')) padding = 1;
  return Math.floor((data.length * 3) / 4) - padding;
}

function imageDescriptor(block: ToolImageContentBlock): string {
  const parts = [`image ${block.mimeType}`, `${base64DecodedBytes(block.data)} bytes`];
  if (block.name !== undefined && block.name !== '') parts.push(`name: ${block.name}`);
  if (block.alt !== undefined && block.alt !== '') parts.push(`alt: ${block.alt}`);
  return `[${parts.join(', ')}]`;
}

function resourceDescriptor(block: ToolResourceContentBlock): string {
  const mime = block.mimeType === undefined ? '' : ` (${block.mimeType})`;
  const header = `[resource ${block.uri}${mime}]`;
  return block.text === undefined || block.text === '' ? header : header + '\n' + block.text;
}

/**
 * Text-only projection of rich blocks. Image bytes are replaced by a short
 * descriptor; no base64 ever reaches a text provider, a summary or a budget.
 */
export function renderToolContentText(blocks: readonly ToolContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text') parts.push(block.text);
    else if (block.type === 'image') parts.push(imageDescriptor(block));
    else parts.push(resourceDescriptor(block));
  }
  return parts.join('\n\n');
}

/** JSON-safe value check with a depth bound for optional structured content. */
export function isBoundedJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (depth > TOOL_CONTENT_LIMITS.maxStructuredContentDepth) return false;
  if (value === null) return true;
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) {
    return value.every(item => isBoundedJsonValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).every(item =>
      isBoundedJsonValue(item, depth + 1),
    );
  }
  return false;
}
