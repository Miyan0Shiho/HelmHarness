import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

export interface McpCallOutcome {
  /** Raw MCP content blocks are retained for richer result integration. */
  readonly content: CallToolResult['content'];
  readonly structuredContent?: CallToolResult['structuredContent'];
  readonly isError: boolean;
}

function byteLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

function resourceBlock(block: Extract<CallToolResult['content'][number], { type: 'resource' }>): string {
  const resource = block.resource;
  const mime = resource.mimeType === undefined ? '' : ' ' + resource.mimeType;
  if ('text' in resource) return '[resource ' + resource.uri + mime + ']\n' + resource.text;
  return '[binary resource ' + resource.uri + mime + ', ' + byteLength(resource.blob) + ' bytes; not shown]';
}

/**
 * Text fallback for the current ToolResult boundary. Binary content is named
 * and sized, never claimed as text or as model-supported image input.
 */
export function renderMcpToolResult(outcome: McpCallOutcome): string {
  const parts: string[] = [];
  for (const block of outcome.content) {
    switch (block.type) {
      case 'text':
        parts.push(block.text);
        break;
      case 'image':
        parts.push('[image ' + block.mimeType + ', ' + byteLength(block.data) + ' bytes; binary content is not shown]');
        break;
      case 'audio':
        parts.push('[audio ' + block.mimeType + ', ' + byteLength(block.data) + ' bytes; binary content is not shown]');
        break;
      case 'resource':
        parts.push(resourceBlock(block));
        break;
      case 'resource_link':
        parts.push('[resource link ' + block.name + ' <' + block.uri + '>' + (block.mimeType === undefined ? '' : ' ' + block.mimeType) + ']');
        break;
      default:
        parts.push('[unsupported MCP content block type "' + String((block as { type?: unknown }).type) + '"]');
        break;
    }
  }
  if (outcome.structuredContent !== undefined) {
    parts.push('[structured content]\n' + JSON.stringify(outcome.structuredContent, null, 2));
  }
  if (parts.length === 0) {
    return outcome.isError ? 'MCP tool returned an error without content.' : 'MCP tool returned no content.';
  }
  return parts.join('\n');
}