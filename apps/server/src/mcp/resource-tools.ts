import { z } from 'zod';
import type {
  JsonObject,
  JsonValue,
  PreparedToolCall,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
  ToolRegistry,
  ToolResult,
} from '@helmharness/runtime';
import { ToolInputError } from '@helmharness/runtime';
import type {
  GetPromptResult,
  ListPromptsResult,
  ListResourceTemplatesResult,
  ListResourcesResult,
  ReadResourceResult,
} from '@modelcontextprotocol/sdk/types.js';
import { McpConfigError } from './config.ts';
import { McpToolRegistry } from './registry.ts';

const MAX_LIST_ITEMS = 100;
const DEFAULT_LIST_ITEMS = 25;
const MAX_LIST_TEXT = 20_000;
const MAX_ITEM_TEXT = 600;
const MAX_READ_TEXT = 100_000;
const MAX_CURSOR_CHARS = 4_096;
const MAX_DESCRIPTION = 300;

/** Text fallback plus the raw structure for a later rich-result mapping. */
export interface McpStructuredToolResult extends ToolResult {
  readonly structured?: JsonObject;
}

type PageKind = 'resources' | 'templates' | 'prompts';

interface PageCursor {
  readonly upstream?: string;
  readonly offset: number;
}

interface PreparedResourceToolCall {
  readonly name: string;
  readonly server: string;
  readonly cursor?: PageCursor;
  readonly limit?: number;
  readonly uri?: string;
  readonly promptName?: string;
  readonly promptArguments?: Record<string, string>;
}

const ListInput = z.object({
  server: z.string().min(1).max(64).optional(),
  cursor: z.string().min(1).max(MAX_CURSOR_CHARS).optional(),
  limit: z.number().int().min(1).max(MAX_LIST_ITEMS).default(DEFAULT_LIST_ITEMS),
}).strict();
const ReadResourceInput = z.object({
  server: z.string().min(1).max(64).optional(),
  uri: z.string().min(1).max(4_096),
}).strict();
const GetPromptInput = z.object({
  server: z.string().min(1).max(64).optional(),
  name: z.string().min(1).max(256),
  arguments: z.record(z.string().max(256), z.string().max(20_000)).optional(),
}).strict();

const SERVER_PROPERTY: JsonObject = {
  type: 'string',
  maxLength: 64,
  description: 'MCP server id. Defaults to the only connected server.',
};
const CURSOR_PROPERTY: JsonObject = {
  type: 'string',
  maxLength: MAX_CURSOR_CHARS,
  description: 'Opaque nextCursor returned by a previous list call.',
};
const LIMIT_PROPERTY: JsonObject = {
  type: 'integer',
  minimum: 1,
  maximum: MAX_LIST_ITEMS,
  default: DEFAULT_LIST_ITEMS,
  description: 'Maximum entries in this response (1-100).',
};

function listSchema(extra: JsonObject = {}): JsonObject {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      server: SERVER_PROPERTY,
      cursor: CURSOR_PROPERTY,
      limit: LIMIT_PROPERTY,
      ...extra,
    },
    required: [],
  };
}

function text(value: unknown, max: number): string {
  const rendered = value === undefined || value === null ? '' : String(value);
  return rendered.length > max ? rendered.slice(0, max) + '…' : rendered;
}

function truncateTotal(parts: readonly string[], max = MAX_LIST_TEXT): string {
  let output = '';
  for (const part of parts) {
    if (output.length + part.length + 1 > max) {
      output += '\n... (list output truncated; use limit and cursor to continue)';
      break;
    }
    output += (output.length === 0 ? '' : '\n') + part;
  }
  return output;
}

function byteLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

function encodeCursor(kind: PageKind, server: string, cursor: PageCursor): string {
  const payload: Record<string, unknown> = { v: 1, k: kind, s: server, o: cursor.offset };
  if (cursor.upstream !== undefined) payload.u = cursor.upstream;
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string, kind: PageKind, server: string): PageCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ToolInputError('cursor is not a valid MCP page cursor.', ['cursor']);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new ToolInputError('cursor is not a valid MCP page cursor.', ['cursor']);
  }
  const payload = parsed as Record<string, unknown>;
  if (payload.v !== 1 || payload.k !== kind || payload.s !== server || typeof payload.o !== 'number'
    || !Number.isInteger(payload.o) || payload.o < 0 || payload.o > 1_000_000
    || (payload.u !== undefined && (typeof payload.u !== 'string' || payload.u.length > MAX_CURSOR_CHARS))) {
    throw new ToolInputError('cursor does not belong to this server and list operation.', ['cursor']);
  }
  if (payload.u === undefined) return { offset: payload.o };
  return { upstream: payload.u, offset: payload.o };
}

function resolveServer(registry: McpToolRegistry, requested: string | undefined): string {
  if (requested !== undefined) {
    if (!registry.hasServer(requested)) {
      throw new ToolInputError('Unknown MCP server "' + requested + '".', ['server']);
    }
    if (!registry.canUseServer(requested)) {
      throw new ToolInputError(
        'MCP server "' + requested + '" is not connected or not trusted; call connect() explicitly first.',
        ['server'],
      );
    }
    return requested;
  }
  const usable = registry.usableServerIds();
  if (usable.length === 0) {
    throw new ToolInputError('No MCP server is connected; connect a trusted server first.', ['server']);
  }
  if (usable.length === 1) return usable[0]!;
  throw new ToolInputError(
    'Multiple MCP servers are connected; specify server: ' + usable.join(', ') + '.',
    ['server'],
  );
}

function validateResourceUri(uri: string): string {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(uri)) {
    throw new ToolInputError('uri must be an absolute URI with a scheme.', ['uri']);
  }
  if (/[\u0000-\u001f\u007f]/.test(uri)) {
    throw new ToolInputError('uri must not contain control characters.', ['uri']);
  }
  try {
    // The WHATWG parser verifies the URI shape for the common MCP schemes.
    new URL(uri);
  } catch {
    throw new ToolInputError('uri is not a valid absolute URI.', ['uri']);
  }
  return uri;
}

function parseInput<T>(schema: z.ZodType<T>, tool: string, input: JsonValue): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue =>
      issue.path.length === 0 ? issue.message : issue.path.join('.') + ': ' + issue.message,
    );
    throw new ToolInputError(tool + ' input does not match its schema.', issues);
  }
  return parsed.data;
}

function renderResourceLine(resource: ListResourcesResult['resources'][number]): string {
  return '- ' + text(resource.uri, 1_024)
    + ' | ' + text(resource.name === '' ? '(unnamed)' : resource.name, MAX_ITEM_TEXT)
    + (resource.mimeType === undefined ? '' : ' | ' + text(resource.mimeType, 128))
    + (resource.description === undefined ? '' : ' | ' + text(resource.description, MAX_DESCRIPTION));
}

function renderTemplateLine(template: ListResourceTemplatesResult['resourceTemplates'][number]): string {
  return '- ' + text(template.uriTemplate, 1_024)
    + ' | ' + text(template.name === '' ? '(unnamed)' : template.name, MAX_ITEM_TEXT)
    + (template.mimeType === undefined ? '' : ' | ' + text(template.mimeType, 128))
    + (template.description === undefined ? '' : ' | ' + text(template.description, MAX_DESCRIPTION));
}

function renderPromptLine(prompt: ListPromptsResult['prompts'][number]): string {
  const args = (prompt.arguments ?? []).map(argument =>
    argument.name + (argument.required === true ? ' (required)' : ''),
  );
  return '- ' + text(prompt.name, MAX_ITEM_TEXT)
    + (prompt.description === undefined ? '' : ' | ' + text(prompt.description, MAX_DESCRIPTION))
    + (args.length === 0 ? '' : ' | arguments: ' + text(args.join(', '), MAX_ITEM_TEXT));
}

function renderResourceContents(result: ReadResourceResult): string {
  const parts: string[] = [];
  let remaining = MAX_READ_TEXT;
  for (const content of result.contents) {
    const mime = content.mimeType === undefined ? '' : ' ' + content.mimeType;
    if ('text' in content) {
      const header = '[resource ' + content.uri + mime + ']\n';
      const body = content.text.length > remaining
        ? content.text.slice(0, Math.max(0, remaining)) + '\n... (resource text truncated)'
        : content.text;
      parts.push(header + body);
      remaining -= Math.min(content.text.length, remaining);
    } else {
      parts.push('[binary resource ' + content.uri + mime + ', ' + byteLength(content.blob)
        + ' bytes; base64 omitted]');
    }
    if (remaining <= 0) {
      parts.push('... (resource read output truncated)');
      break;
    }
  }
  return truncateTotal(parts, MAX_READ_TEXT);
}

function renderPromptContent(content: GetPromptResult['messages'][number]['content']): string {
  switch (content.type) {
    case 'text':
      return content.text;
    case 'image':
      return '[image ' + content.mimeType + ', ' + byteLength(content.data) + ' bytes; binary content omitted]';
    case 'audio':
      return '[audio ' + content.mimeType + ', ' + byteLength(content.data) + ' bytes; binary content omitted]';
    case 'resource': {
      const resource = content.resource;
      const mime = resource.mimeType === undefined ? '' : ' ' + resource.mimeType;
      return 'text' in resource
        ? '[resource ' + resource.uri + mime + ']\n' + text(resource.text, MAX_ITEM_TEXT)
        : '[binary resource ' + resource.uri + mime + ', ' + byteLength(resource.blob) + ' bytes; base64 omitted]';
    }
    case 'resource_link':
      return '[resource link ' + content.name + ' <' + content.uri + '>]';
    default:
      return '[unsupported prompt content]';
  }
}

function jsonClone(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function pageSlice<T>(
  items: readonly T[],
  kind: PageKind,
  server: string,
  cursor: PageCursor | undefined,
  limit: number,
  upstreamNext: string | undefined,
): { items: T[]; nextCursor?: string } {
  const offset = cursor?.offset ?? 0;
  if (offset >= items.length) {
    if (upstreamNext === undefined) return { items: [] };
    return { items: [], nextCursor: encodeCursor(kind, server, { upstream: upstreamNext, offset: 0 }) };
  }
  const end = Math.min(items.length, offset + limit);
  const selected = items.slice(offset, end);
  if (end < items.length) {
    if (cursor?.upstream === undefined) return { items: selected, nextCursor: encodeCursor(kind, server, { offset: end }) };
    return { items: selected, nextCursor: encodeCursor(kind, server, { upstream: cursor.upstream, offset: end }) };
  }
  if (upstreamNext === undefined) return { items: selected };
  return { items: selected, nextCursor: encodeCursor(kind, server, { upstream: upstreamNext, offset: 0 }) };
}

function toolDefinitions(usableServers: readonly string[]): readonly ToolDefinition[] {
  const serverHint = usableServers.length === 0
    ? 'No MCP server is connected yet.'
    : 'Connected servers: ' + usableServers.join(', ') + '.';
  return [
    {
      name: 'list_mcp_resources',
      description: 'List resources exposed by a connected MCP server. ' + serverHint,
      inputSchema: listSchema(),
      requiresApproval: true,
    },
    {
      name: 'list_mcp_resource_templates',
      description: 'List resource URI templates exposed by a connected MCP server. ' + serverHint,
      inputSchema: listSchema(),
      requiresApproval: true,
    },
    {
      name: 'read_mcp_resource',
      description: 'Read one MCP resource by URI. Binary content is reported as omitted; text is bounded. ' + serverHint,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          server: SERVER_PROPERTY,
          uri: { type: 'string', maxLength: 4_096, description: 'Absolute resource URI.' },
        },
        required: ['uri'],
      },
      requiresApproval: true,
    },
    {
      name: 'list_mcp_prompts',
      description: 'List prompts exposed by a connected MCP server. ' + serverHint,
      inputSchema: listSchema(),
      requiresApproval: true,
    },
    {
      name: 'get_mcp_prompt',
      description: 'Resolve one MCP prompt with arguments and return its messages. ' + serverHint,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          server: SERVER_PROPERTY,
          name: { type: 'string', maxLength: 256 },
          arguments: {
            type: 'object',
            additionalProperties: { type: 'string', maxLength: 20_000 },
            description: 'Prompt argument values.',
          },
        },
        required: ['name'],
      },
      requiresApproval: true,
    },
  ];
}

/**
 * Model-facing MCP resource/prompt tools. They only use servers that were
 * explicitly connected and trusted; a never-connected server is rejected in
 * prepare() without spawning anything. prepare() performs no network I/O.
 */
export class McpResourceToolRegistry implements ToolRegistry {
  readonly #mcp: McpToolRegistry;
  readonly #prepared = new Map<string, PreparedResourceToolCall>();

  constructor(mcp: McpToolRegistry) {
    this.#mcp = mcp;
  }

  list(): readonly ToolDefinition[] {
    return toolDefinitions(this.#mcp.usableServerIds());
  }

  async prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
    const definition = this.list().find(item => item.name === call.name);
    if (definition === undefined) {
      throw new ToolInputError('Unknown MCP resource tool: ' + call.name + '.', ['name']);
    }
    let prepared: Omit<PreparedResourceToolCall, 'name'>;
    switch (call.name) {
      case 'list_mcp_resources':
      case 'list_mcp_resource_templates':
      case 'list_mcp_prompts': {
        const parsed = parseInput(ListInput, call.name, input);
        const server = resolveServer(this.#mcp, parsed.server);
        const kind: PageKind = call.name === 'list_mcp_resources'
          ? 'resources'
          : call.name === 'list_mcp_resource_templates' ? 'templates' : 'prompts';
        const cursor = parsed.cursor === undefined ? undefined : decodeCursor(parsed.cursor, kind, server);
        prepared = { server, limit: parsed.limit, ...(cursor === undefined ? {} : { cursor }) };
        break;
      }
      case 'read_mcp_resource': {
        const parsed = parseInput(ReadResourceInput, call.name, input);
        const server = resolveServer(this.#mcp, parsed.server);
        prepared = { server, uri: validateResourceUri(parsed.uri) };
        break;
      }
      case 'get_mcp_prompt': {
        const parsed = parseInput(GetPromptInput, call.name, input);
        const server = resolveServer(this.#mcp, parsed.server);
        prepared = {
          server,
          promptName: parsed.name,
          ...(parsed.arguments === undefined ? {} : { promptArguments: { ...parsed.arguments } }),
        };
        break;
      }
      default:
        throw new ToolInputError('Unknown MCP resource tool: ' + call.name + '.', ['name']);
    }
    if (this.#prepared.size >= 512) {
      const oldest = this.#prepared.keys().next();
      if (!oldest.done) this.#prepared.delete(oldest.value);
    }
    const state: PreparedResourceToolCall = { name: call.name, ...prepared };
    this.#prepared.set(call.id, state);
    return { call, input };
  }

  async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<McpStructuredToolResult> {
    const state = this.#prepared.get(context.toolCallId);
    if (state === undefined) {
      throw new ToolInputError('Tool call was not prepared by this registry.', []);
    }
    if (prepared.call.id !== context.toolCallId || prepared.call.name !== state.name) {
      throw new ToolInputError('Prepared tool call does not match its execution context.', []);
    }
    this.#prepared.delete(context.toolCallId);
    if (context.signal.aborted) {
      return { content: 'MCP resource tool call was cancelled before execution; the server was not called.', isError: true };
    }
    try {
      return await this.#executeState(state, context.signal);
    } catch (error) {
      if (context.signal.aborted) {
        return {
          content: 'MCP resource tool call was cancelled; any external effect is unknown.',
          isError: true,
        };
      }
      return { content: 'MCP resource tool call failed: ' + messageOf(error), isError: true };
    }
  }

  async #executeState(state: PreparedResourceToolCall, signal: AbortSignal): Promise<McpStructuredToolResult> {
    switch (state.name) {
      case 'list_mcp_resources': {
        const page = await this.#mcp.listResourcesPage(state.server, state.cursor?.upstream, { signal });
        const bounded = pageSlice(page.resources, 'resources', state.server, state.cursor, this.#limitFor(state), page.nextCursor);
        const lines = bounded.items.map(renderResourceLine);
        return this.#listResult(state.server, lines.length === 0 ? ['(no resources)'] : lines, bounded.nextCursor,
          listStructured(state.server, bounded.items, bounded.nextCursor));
      }
      case 'list_mcp_resource_templates': {
        const page = await this.#mcp.listResourceTemplatesPage(state.server, state.cursor?.upstream, { signal });
        const bounded = pageSlice(page.resourceTemplates, 'templates', state.server, state.cursor, this.#limitFor(state), page.nextCursor);
        const lines = bounded.items.map(renderTemplateLine);
        return this.#listResult(state.server, lines.length === 0 ? ['(no resource templates)'] : lines, bounded.nextCursor,
          listStructured(state.server, bounded.items, bounded.nextCursor));
      }
      case 'list_mcp_prompts': {
        const page = await this.#mcp.listPromptsPage(state.server, state.cursor?.upstream, { signal });
        const bounded = pageSlice(page.prompts, 'prompts', state.server, state.cursor, this.#limitFor(state), page.nextCursor);
        const lines = bounded.items.map(renderPromptLine);
        return this.#listResult(state.server, lines.length === 0 ? ['(no prompts)'] : lines, bounded.nextCursor,
          listStructured(state.server, bounded.items, bounded.nextCursor));
      }
      case 'read_mcp_resource': {
        const result = await this.#mcp.readResource(state.server, state.uri!, { signal });
        return {
          content: renderResourceContents(result),
          isError: false,
          structured: { server: state.server, contents: jsonClone(result.contents) },
        };
      }
      case 'get_mcp_prompt': {
        const result = await this.#mcp.getPrompt(state.server, state.promptName!, state.promptArguments, { signal });
        const messages = result.messages.map(message =>
          message.role + ': ' + renderPromptContent(message.content),
        );
        const structured: JsonObject = {
          server: state.server,
          messages: jsonClone(result.messages),
        };
        if (result.description !== undefined) structured.description = result.description;
        return {
          content: truncateTotal(messages.length === 0 ? ['(prompt has no messages)'] : messages),
          isError: false,
          structured,
        };
      }
      default:
        return { content: 'Unknown MCP resource tool.', isError: true };
    }
  }

  #limitFor(state: PreparedResourceToolCall): number {
    return state.limit ?? DEFAULT_LIST_ITEMS;
  }

  #listResult(
    server: string,
    lines: readonly string[],
    nextCursor: string | undefined,
    structured: JsonObject,
  ): McpStructuredToolResult {
    const header = 'MCP server "' + server + '" (' + String(lines.length) + ' entries shown):';
    const parts = [header, ...lines];
    if (nextCursor !== undefined) parts.push('nextCursor: ' + nextCursor);
    return { content: truncateTotal(parts), isError: false, structured };
  }
}

/** Routes list/prepare/execute across independently built registries by tool name. */
export class CompositeToolRegistry implements ToolRegistry {
  readonly #registries: readonly ToolRegistry[];
  readonly #preparedOwner = new Map<string, ToolRegistry>();

  constructor(registries: readonly ToolRegistry[]) {
    this.#registries = [...registries];
  }

  list(): readonly ToolDefinition[] {
    const definitions: ToolDefinition[] = [];
    const seen = new Set<string>();
    for (const registry of this.#registries) {
      for (const definition of registry.list()) {
        if (seen.has(definition.name)) {
          throw new McpConfigError('Duplicate tool name across registries: ' + definition.name + '.', 'tool');
        }
        seen.add(definition.name);
        definitions.push(definition);
      }
    }
    return definitions;
  }

  async prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
    const owner = this.#ownerFor(call.name);
    const prepared = await owner.prepare(call, input);
    if (this.#preparedOwner.size >= 512) {
      const oldest = this.#preparedOwner.keys().next();
      if (!oldest.done) this.#preparedOwner.delete(oldest.value);
    }
    this.#preparedOwner.set(call.id, owner);
    return prepared;
  }

  async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    const owner = this.#preparedOwner.get(context.toolCallId);
    if (owner === undefined) {
      throw new ToolInputError('Tool call was not prepared by this composite registry.', []);
    }
    this.#preparedOwner.delete(context.toolCallId);
    return owner.execute(prepared, context);
  }

  #ownerFor(name: string): ToolRegistry {
    for (const registry of this.#registries) {
      if (registry.list().some(definition => definition.name === name)) return registry;
    }
    throw new ToolInputError('Unknown tool: ' + name + '.', ['name']);
  }
}

/**
 * The model-facing entry for one MCP registry: remote tools plus the local
 * resource/prompt tools. list() remains pure and follows published snapshots.
 * Resource tool results also carry a `structured` field at runtime for the
 * later rich-result mapping; the ToolRegistry return type remains text-based.
 */
export function createMcpModelToolRegistry(mcp: McpToolRegistry): ToolRegistry {
  return new CompositeToolRegistry([mcp, new McpResourceToolRegistry(mcp)]);
}

function listStructured(server: string, items: readonly unknown[], nextCursor: string | undefined): JsonObject {
  const structured: JsonObject = { server, items: jsonClone(items) };
  if (nextCursor !== undefined) structured.nextCursor = nextCursor;
  return structured;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}