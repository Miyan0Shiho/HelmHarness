import type { JsonValue, ToolResult } from '@helmharness/runtime';

/**
 * Canonical rich-result blocks used by the Runtime on the integration branch
 * (see packages/runtime/src/domain/tool-content.ts, commit c5f24fb/30bfea4 in
 * the main checkout). The browser branch predates that Runtime commit, so this
 * narrow adapter keeps the exact wire shape without forking the Runtime here.
 * Once main composes these tools, the same object is consumed as a normal
 * ToolResult.contentBlocks value.
 */
export interface BrowserImageContentBlock {
  readonly type: 'image';
  readonly mimeType: 'image/png' | 'image/jpeg';
  /** Raw base64, without a data: URL prefix. */
  readonly data: string;
  readonly name?: string;
  readonly alt?: string;
}

export interface BrowserRichToolResult extends ToolResult {
  readonly contentBlocks?: readonly BrowserImageContentBlock[];
  /** Canonical bounded JSON; optional on older Runtime branches. */
  readonly structuredContent?: JsonValue;
}
