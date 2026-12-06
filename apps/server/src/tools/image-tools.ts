import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import {
  TOOL_CONTENT_LIMITS, ToolInputError, normalizeToolResult,
  type PreparedToolCall, type ToolDefinition, type ToolImageMediaType, type ToolRegistry,
} from '@helmharness/runtime';
import { PathGuard } from './path-guard.ts';

const ImageInput = z.object({ path: z.string().min(1).max(4096) }).strict();
const DEFINITIONS: readonly ToolDefinition[] = [{
  name: 'read_image',
  description: 'Read a workspace PNG, JPEG, WebP or GIF as image content. Vision-capable models receive the image; other models receive a description. Maximum 4 MiB; protected paths and workspace escapes are rejected.',
  inputSchema: { type: 'object', additionalProperties: false,
    properties: { path: { type: 'string', description: 'Image file inside the session workspace.' } }, required: ['path'] },
  requiresApproval: false,
}];

/** The media type comes from file bytes, never from its extension. */
function mediaType(data: Buffer): ToolImageMediaType | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6))) return 'image/gif';
  if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Read at most limit+1 bytes, including when a file grows after fstat. */
function readBounded(path: string): Buffer {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new ToolInputError('Image path must be a regular file.', ['path']);
    const limit = TOOL_CONTENT_LIMITS.maxImageBytes;
    if (stat.size > limit) throw new ToolInputError('Image exceeds the 4 MiB limit.', ['path']);
    const data = Buffer.alloc(Math.min(stat.size + 1, limit + 1));
    let read = 0;
    while (read < data.length) {
      const count = readSync(descriptor, data, read, data.length - read, null);
      if (count === 0) break;
      read += count;
    }
    if (read > stat.size) throw new ToolInputError('Image changed while it was read. Read it again.', ['path']);
    return data.subarray(0, read);
  } finally { closeSync(descriptor); }
}

export function createImageTools(options: { readonly workspace: string; readonly protectedPaths?: readonly string[] }): ToolRegistry {
  const guard = new PathGuard(options.workspace, options.protectedPaths);
  const prepared = new WeakMap<PreparedToolCall, { readonly path: string; readonly canonical: string }>();
  return {
    list: () => DEFINITIONS,
    async prepare(call, input) {
      if (call.name !== 'read_image') throw new ToolInputError('Unknown image tool.', ['name']);
      const parsed = ImageInput.safeParse(input);
      if (!parsed.success) throw new ToolInputError('read_image requires a workspace image path.', ['path']);
      const value: PreparedToolCall = { call, input: parsed.data };
      prepared.set(value, { path: parsed.data.path, canonical: guard.resolve(parsed.data.path) });
      return value;
    },
    async execute(call, context) {
      const state = prepared.get(call);
      if (state === undefined || call.call.id !== context.toolCallId || call.call.name !== 'read_image') {
        throw new ToolInputError('Image call was not prepared by this registry.', []);
      }
      prepared.delete(call);
      if (context.signal.aborted) return { content: 'Image read cancelled before it started.', isError: true };
      try {
        const canonical = guard.resolve(state.path);
        if (canonical !== state.canonical) throw new ToolInputError('Image path changed after preparation.', ['path']);
        const data = readBounded(canonical);
        if (guard.resolve(state.path) !== canonical) throw new ToolInputError('Image path changed while reading.', ['path']);
        const mimeType = mediaType(data);
        if (mimeType === null) throw new ToolInputError('File is not a supported PNG, JPEG, WebP or GIF image.', ['path']);
        return normalizeToolResult('read_image', {
          content: '', isError: false,
          contentBlocks: [{ type: 'image', mimeType, data: data.toString('base64'), name: basename(canonical) }],
          structuredContent: { path: guard.relativePath(canonical), mimeType, bytes: data.length },
        });
      } catch (error) {
        return { content: error instanceof ToolInputError ? error.message : 'Image could not be read.', isError: true };
      }
    },
  };
}
