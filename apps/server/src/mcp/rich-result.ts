import type { JsonObject, JsonValue, ToolContentBlock, ToolImageContentBlock, ToolResourceContentBlock, ToolResult } from '@helmharness/runtime';
import {
  TOOL_CONTENT_LIMITS,
  base64DecodedBytes,
  isToolImageMediaType,
  normalizeToolResult,
  renderToolContentText,
} from '@helmharness/runtime';
import type { CallToolResult, GetPromptResult, ReadResourceResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpCallOutcome } from './render.ts';

interface MappedBlocks {
  readonly blocks: ToolContentBlock[];
  readonly metadata: JsonObject[];
}

function textBlock(text: string): ToolContentBlock {
  return { type: 'text', text };
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) + '\n... (truncated)' : value;
}

function jsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function resourceText(uri: string, mimeType: string | undefined, text: string): ToolResourceContentBlock {
  return {
    type: 'resource',
    uri,
    ...(mimeType === undefined ? {} : { mimeType }),
    text: truncate(text, TOOL_CONTENT_LIMITS.maxResourceTextChars),
  };
}

function resourceDescriptor(uri: string, mimeType: string | undefined): ToolResourceContentBlock {
  return {
    type: 'resource',
    uri,
    ...(mimeType === undefined ? {} : { mimeType }),
  };
}

function binaryDescriptor(uri: string, mimeType: string | undefined, bytes: number): string {
  const mime = mimeType === undefined ? '' : ' ' + mimeType;
  return '[binary resource ' + uri + mime + ', ' + String(bytes) + ' bytes; base64 omitted]';
}

function imageDescriptor(mimeType: string, bytes: number, reason: string): string {
  return '[image ' + mimeType + ', ' + String(bytes) + ' bytes; ' + reason + ']';
}

/**
 * Projects MCP call content into canonical ToolContentBlock values. Binary
 * resource payloads become a URI resource block plus a descriptor; their
 * base64 is never copied into a block, the fallback or structuredContent.
 */
function mapMcpContent(content: CallToolResult['content']): MappedBlocks {
  const blocks: ToolContentBlock[] = [];
  const metadata: JsonObject[] = [];
  for (const block of content) {
    switch (block.type) {
      case 'text':
        blocks.push(textBlock(block.text));
        metadata.push({ type: 'text', chars: block.text.length });
        break;
      case 'image': {
        const bytes = base64DecodedBytes(block.data);
        if (!isToolImageMediaType(block.mimeType)) {
          blocks.push(textBlock(imageDescriptor(block.mimeType, bytes, 'unsupported image type, data omitted')));
          metadata.push({ type: 'image', mimeType: block.mimeType, bytes, supported: false });
          break;
        }
        const image: ToolImageContentBlock = { type: 'image', mimeType: block.mimeType, data: block.data };
        blocks.push(image);
        metadata.push({ type: 'image', mimeType: block.mimeType, bytes, supported: true });
        break;
      }
      case 'audio': {
        const bytes = base64DecodedBytes(block.data);
        blocks.push(textBlock('[audio ' + block.mimeType + ', ' + String(bytes) + ' bytes; audio content is not supported]'));
        metadata.push({ type: 'audio', mimeType: block.mimeType, bytes, supported: false });
        break;
      }
      case 'resource': {
        const resource = block.resource;
        if ('text' in resource) {
          blocks.push(resourceText(resource.uri, resource.mimeType, resource.text));
          metadata.push({
            type: 'resource',
            uri: resource.uri,
            ...(resource.mimeType === undefined ? {} : { mimeType: resource.mimeType }),
            kind: 'text',
            chars: resource.text.length,
          });
        } else {
          const bytes = base64DecodedBytes(resource.blob);
          blocks.push(resourceDescriptor(resource.uri, resource.mimeType));
          blocks.push(textBlock(binaryDescriptor(resource.uri, resource.mimeType, bytes)));
          metadata.push({
            type: 'resource',
            uri: resource.uri,
            ...(resource.mimeType === undefined ? {} : { mimeType: resource.mimeType }),
            kind: 'binary',
            bytes,
          });
        }
        break;
      }
      case 'resource_link':
        blocks.push(textBlock('[resource link ' + block.name + ' <' + block.uri + '>]'));
        metadata.push({ type: 'resource_link', uri: block.uri, name: block.name });
        break;
      default:
        blocks.push(textBlock('[unsupported MCP content block type "' + String((block as { type?: unknown }).type) + '"]'));
        metadata.push({ type: 'unsupported', originalType: String((block as { type?: unknown }).type) });
        break;
    }
  }
  return { blocks, metadata };
}

export function finalizeMcpResult(toolName: string, result: ToolResult): ToolResult {
  return normalize(toolName, result);
}

function normalize(toolName: string, result: ToolResult): ToolResult {
  try {
    return normalizeToolResult(toolName, result);
  } catch (error) {
    return {
      content: 'MCP result was rejected by Runtime normalization: ' + messageOf(error),
      isError: true,
    };
  }
}

export function canonicalizeMcpToolCall(toolName: string, outcome: McpCallOutcome): ToolResult {
  const mapped = mapMcpContent(outcome.content);
  const raw: ToolResult = {
    content: renderToolContentText(mapped.blocks),
    isError: outcome.isError,
    ...(mapped.blocks.length === 0 ? {} : { contentBlocks: mapped.blocks }),
    ...(outcome.structuredContent === undefined ? {} : { structuredContent: jsonValue(outcome.structuredContent) }),
  };
  return normalize(toolName, raw);
}

/**
 * Read-resource result: text is carried by resource blocks, binary metadata is
 * carried by structuredContent without the base64 payload.
 */
export function canonicalizeMcpResourceRead(toolName: string, server: string, result: ReadResourceResult): ToolResult {
  const blocks: ToolContentBlock[] = [];
  const metadata: JsonObject[] = [];
  for (const content of result.contents) {
    if ('text' in content) {
      blocks.push(resourceText(content.uri, content.mimeType, content.text));
      metadata.push({
        uri: content.uri,
        ...(content.mimeType === undefined ? {} : { mimeType: content.mimeType }),
        kind: 'text',
        chars: content.text.length,
      });
    } else {
      const bytes = base64DecodedBytes(content.blob);
      blocks.push(resourceDescriptor(content.uri, content.mimeType));
      blocks.push(textBlock(binaryDescriptor(content.uri, content.mimeType, bytes)));
      metadata.push({
        uri: content.uri,
        ...(content.mimeType === undefined ? {} : { mimeType: content.mimeType }),
        kind: 'binary',
        bytes,
      });
    }
  }
  const raw: ToolResult = {
    content: renderToolContentText(blocks),
    isError: false,
    contentBlocks: blocks,
    structuredContent: { server, contents: metadata },
  };
  return normalize(toolName, raw);
}

/**
 * Prompt result: the fallback keeps role labels; blocks carry the raw typed
 * content; structuredContent carries role/type metadata and never base64.
 */
export function canonicalizeMcpPrompt(toolName: string, server: string, result: GetPromptResult): ToolResult {
  const blocks: ToolContentBlock[] = [];
  const metadata: JsonObject[] = [];
  const fallback: string[] = [];
  for (const message of result.messages) {
    const content = message.content;
    switch (content.type) {
      case 'text':
        blocks.push(textBlock(content.text));
        metadata.push({ role: message.role, type: 'text', chars: content.text.length });
        fallback.push(message.role + ': ' + content.text);
        break;
      case 'image': {
        const bytes = base64DecodedBytes(content.data);
        if (isToolImageMediaType(content.mimeType)) {
          blocks.push({ type: 'image', mimeType: content.mimeType, data: content.data });
          metadata.push({ role: message.role, type: 'image', mimeType: content.mimeType, bytes, supported: true });
          fallback.push(message.role + ': ' + imageDescriptor(content.mimeType, bytes, 'image content'));
        } else {
          blocks.push(textBlock(roleDescriptor(message.role, imageDescriptor(content.mimeType, bytes, 'unsupported image type, data omitted'))));
          metadata.push({ role: message.role, type: 'image', mimeType: content.mimeType, bytes, supported: false });
          fallback.push(message.role + ': ' + imageDescriptor(content.mimeType, bytes, 'unsupported image type, data omitted'));
        }
        break;
      }
      case 'audio': {
        const bytes = base64DecodedBytes(content.data);
        const descriptor = '[audio ' + content.mimeType + ', ' + String(bytes) + ' bytes; audio content is not supported]';
        blocks.push(textBlock(roleDescriptor(message.role, descriptor)));
        metadata.push({ role: message.role, type: 'audio', mimeType: content.mimeType, bytes, supported: false });
        fallback.push(message.role + ': ' + descriptor);
        break;
      }
      case 'resource': {
        const resource = content.resource;
        if ('text' in resource) {
          blocks.push(resourceText(resource.uri, resource.mimeType, resource.text));
          metadata.push({
            role: message.role, type: 'resource', uri: resource.uri,
            ...(resource.mimeType === undefined ? {} : { mimeType: resource.mimeType }),
            kind: 'text', chars: resource.text.length,
          });
          fallback.push(message.role + ': [resource ' + resource.uri + ']\n' + truncate(resource.text, TOOL_CONTENT_LIMITS.maxResourceTextChars));
        } else {
          const bytes = base64DecodedBytes(resource.blob);
          blocks.push(resourceDescriptor(resource.uri, resource.mimeType));
          blocks.push(textBlock(roleDescriptor(message.role, binaryDescriptor(resource.uri, resource.mimeType, bytes))));
          metadata.push({
            role: message.role, type: 'resource', uri: resource.uri,
            ...(resource.mimeType === undefined ? {} : { mimeType: resource.mimeType }),
            kind: 'binary', bytes,
          });
          fallback.push(message.role + ': ' + binaryDescriptor(resource.uri, resource.mimeType, bytes));
        }
        break;
      }
      case 'resource_link':
        blocks.push(textBlock(roleDescriptor(message.role, '[resource link ' + content.name + ' <' + content.uri + '>]')));
        metadata.push({ role: message.role, type: 'resource_link', uri: content.uri, name: content.name });
        fallback.push(message.role + ': [resource link ' + content.name + ' <' + content.uri + '>]');
        break;
      default:
        blocks.push(textBlock(roleDescriptor(message.role, '[unsupported prompt content]')));
        metadata.push({ role: message.role, type: 'unsupported' });
        fallback.push(message.role + ': [unsupported prompt content]');
        break;
    }
  }
  const structured: JsonObject = { server, messages: metadata };
  if (result.description !== undefined) structured.description = result.description;
  const raw: ToolResult = {
    content: fallback.join('\n'),
    isError: false,
    ...(blocks.length === 0 ? {} : { contentBlocks: blocks }),
    structuredContent: structured,
  };
  return normalize(toolName, raw);
}

function roleDescriptor(role: string, descriptor: string): string {
  return role + ': ' + descriptor;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}