import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  ToolInputError,
  type JsonObject,
  type JsonValue,
  type PreparedToolCall,
  type ToolCall,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolRegistry,
  type ToolResult,
} from '@helmharness/runtime';
import { PathGuard } from '../tools/path-guard.ts';
import { messageOf } from './errors.ts';
import { locationUris, LocationFormatter, readSourceText } from './format.ts';
import { canonicalOrResolved, fileUriToPath, languageIdForPath, projectRootFor, serverForLanguage } from './language.ts';
import type { LspClient } from './client.ts';
import { LspManager } from './manager.ts';
import { BUILTIN_LSP_SERVERS } from './servers.ts';
import type {
  LspConnectInput,
  LspServerDefinition,
  LspServerStatus,
  LspToolRegistryOptions,
} from './types.ts';

const MAX_POSITION = 1_000_000;
const POSITION_FIELDS = {
  path: z.string().min(1).max(4096),
  line: z.number().int().min(0).max(MAX_POSITION),
  character: z.number().int().min(0).max(MAX_POSITION),
};
const DefinitionInput = z.object(POSITION_FIELDS).strict();
const ReferencesInput = z.object({
  ...POSITION_FIELDS,
  includeDeclaration: z.boolean().default(true),
}).strict();

function positionSchema(description: string): JsonObject {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      path: { type: 'string', description: 'Source file relative to the workspace root.' },
      line: { type: 'integer', minimum: 0, maximum: MAX_POSITION, description: '0-based line number (UTF-16 document position).' },
      character: { type: 'integer', minimum: 0, maximum: MAX_POSITION, description: '0-based UTF-16 character offset on that line.' },
    },
    required: ['path', 'line', 'character'],
    description,
  };
}

const DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'lsp_definition',
    description: 'Find the definition of the symbol at a 0-based line and character using the project language server. Returns workspace-relative paths, ranges and guarded source lines.',
    inputSchema: positionSchema('Definition lookup through the configured LSP server.'),
    requiresApproval: false,
  },
  {
    name: 'lsp_references',
    description: 'Find references to the symbol at a 0-based line and character using the project language server. Returns workspace-relative paths, ranges and guarded source lines.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Source file relative to the workspace root.' },
        line: { type: 'integer', minimum: 0, maximum: MAX_POSITION, description: '0-based line number (UTF-16 document position).' },
        character: { type: 'integer', minimum: 0, maximum: MAX_POSITION, description: '0-based UTF-16 character offset on that line.' },
        includeDeclaration: { type: 'boolean', description: 'Include the declaration itself (default true).' },
      },
      required: ['path', 'line', 'character'],
    },
    requiresApproval: false,
  },
  {
    name: 'lsp_implementation',
    description: 'Find implementations of the interface, abstract method or type at a 0-based line and character using the project language server.',
    inputSchema: positionSchema('Implementation lookup through the configured LSP server.'),
    requiresApproval: false,
  },
  {
    name: 'lsp_hover',
    description: 'Read type, signature and documentation hover information for the symbol at a 0-based line and character using the project language server.',
    inputSchema: positionSchema('Hover lookup through the configured LSP server.'),
    requiresApproval: false,
  },
];

type ToolName = 'lsp_definition' | 'lsp_references' | 'lsp_implementation' | 'lsp_hover';

interface PreparedState {
  readonly tool: ToolName;
  readonly source: string;
  readonly canonical: string;
  readonly languageId: string;
  readonly server: LspServerDefinition;
  readonly root: string;
  readonly line: number;
  readonly character: number;
  readonly includeDeclaration: boolean;
}

interface Target {
  readonly server: LspServerDefinition;
  readonly root: string;
}

function parseInput<T>(schema: z.ZodType<T>, tool: string, input: JsonValue): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ToolInputError(
      tool + ' input does not match its schema.',
      parsed.error.issues.map(issue => issue.path.length === 0 ? issue.message : issue.path.join('.') + ': ' + issue.message),
    );
  }
  return parsed.data;
}

function errorResult(message: string): ToolResult {
  return { content: message, isError: true };
}

function integerOption(value: number | undefined, fallback: number, name: string, min: number, max: number): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < min || resolved > max) {
    throw new ToolInputError(name + ' must be an integer between ' + min + ' and ' + max + '.', [name]);
  }
  return resolved;
}

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'name') === 'AbortError';
}

/**
 * Read-only code navigation tools backed by real LSP servers. Prepare only
 * validates input; the server is started lazily during execute. All snippets
 * are read through the workspace/protected-path guard, while external result
 * locations are reported without reading their bytes.
 */
export class LspToolRegistry implements ToolRegistry {
  readonly #guard: PathGuard;
  readonly #servers: readonly LspServerDefinition[];
  readonly #manager: LspManager;
  readonly #formatter: LocationFormatter;
  readonly #maxFileBytes: number;
  readonly #maxHoverChars: number;
  readonly #prepared = new Map<string, PreparedState>();
  readonly #known = new Map<string, number>();
  readonly #preloaded = new WeakSet<LspClient>();
  #closed = false;

  constructor(options: LspToolRegistryOptions) {
    this.#guard = new PathGuard(options.workspace, options.protectedPaths ?? []);
    const servers = [...(options.servers ?? BUILTIN_LSP_SERVERS), ...(options.additionalServers ?? [])];
    if (servers.length === 0) {
      throw new ToolInputError('At least one LSP server definition is required.', ['servers']);
    }
    const ids = new Set<string>();
    const languages = new Set<string>();
    for (const server of servers) {
      if (server.command.trim() === '') throw new ToolInputError('LSP server command must not be empty.', ['servers']);
      if (server.args.some(arg => arg.includes('\u0000'))) throw new ToolInputError('LSP server arguments must not contain NUL.', ['servers']);
      if (ids.has(server.id)) throw new ToolInputError('Duplicate LSP server id: ' + server.id + '.', ['servers']);
      ids.add(server.id);
      for (const language of server.languageIds) {
        if (languages.has(language)) throw new ToolInputError('Duplicate LSP language handler: ' + language + '.', ['servers']);
        languages.add(language);
      }
    }
    this.#servers = servers;
    const requestTimeoutMs = integerOption(options.requestTimeoutMs, 10_000, 'requestTimeoutMs', 100, 300_000);
    const initializeTimeoutMs = integerOption(options.initializeTimeoutMs, 15_000, 'initializeTimeoutMs', 100, 300_000);
    const shutdownTimeoutMs = integerOption(options.shutdownTimeoutMs, 2_000, 'shutdownTimeoutMs', 100, 60_000);
    const maxRestarts = integerOption(options.maxRestarts, 3, 'maxRestarts', 0, 10);
    this.#maxFileBytes = integerOption(options.maxFileBytes, 2_000_000, 'maxFileBytes', 1024, 20_000_000);
    const maxResults = integerOption(options.maxResults, 200, 'maxResults', 1, 2_000);
    this.#maxHoverChars = integerOption(options.maxHoverChars, 8_000, 'maxHoverChars', 200, 100_000);
    this.#formatter = new LocationFormatter(this.#guard, this.#maxFileBytes, maxResults);
    this.#manager = new LspManager({
      environment: options.environment ?? process.env,
      requestTimeoutMs,
      initializeTimeoutMs,
      shutdownTimeoutMs,
      maxRestarts,
    });
  }

  get workspace(): string { return this.#guard.workspace; }

  list(): readonly ToolDefinition[] { return DEFINITIONS; }

  async prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
    if (this.#closed) throw new ToolInputError('LSP tool registry is closed.', []);
    switch (call.name) {
      case 'lsp_definition':
      case 'lsp_implementation':
      case 'lsp_hover': {
        const parsed = parseInput(DefinitionInput, call.name, input);
        const state = this.#stateFor(call.name, parsed.path, parsed.line, parsed.character, true);
        this.#remember(call.id, state);
        return { call, input: { path: parsed.path, line: parsed.line, character: parsed.character } };
      }
      case 'lsp_references': {
        const parsed = parseInput(ReferencesInput, call.name, input);
        const state = this.#stateFor(call.name, parsed.path, parsed.line, parsed.character, parsed.includeDeclaration);
        this.#remember(call.id, state);
        return {
          call,
          input: {
            path: parsed.path, line: parsed.line, character: parsed.character,
            includeDeclaration: parsed.includeDeclaration,
          },
        };
      }
      default:
        throw new ToolInputError('Unknown tool: ' + call.name + '.', ['name']);
    }
  }

  #remember(callId: string, state: PreparedState): void {
    if (this.#prepared.size >= 1_000) {
      const oldest = this.#prepared.keys().next();
      if (!oldest.done) this.#prepared.delete(oldest.value);
    }
    this.#prepared.set(callId, state);
  }

  #stateFor(
    tool: ToolName, source: string, line: number, character: number, includeDeclaration: boolean,
  ): PreparedState {
    const canonical = this.#guard.resolve(source);
    let info;
    try {
      info = statSync(canonical);
    } catch (error) {
      throw new ToolInputError('Source file cannot be inspected: ' + messageOf(error), ['path']);
    }
    if (!info.isFile()) throw new ToolInputError('Source path must be a regular file.', ['path']);
    const languageId = languageIdForPath(canonical);
    if (languageId === null) {
      throw new ToolInputError('No LSP language is configured for ' + this.#guard.relativePath(canonical) + '.', ['path']);
    }
    const server = serverForLanguage(languageId, this.#servers);
    if (server === null) {
      throw new ToolInputError('No LSP server is configured for language ' + languageId + '.', ['path']);
    }
    const root = projectRootFor(canonical, this.#guard.workspace, server.rootMarkers);
    try { this.#known.set(canonical, statSync(canonical).mtimeMs); } catch { /* execute reports the read failure */ }
    return { tool, source, canonical, languageId, server, root, line, character, includeDeclaration };
  }

  /**
   * Open a bounded set of project source files once per (server, root) so
   * cross-file lookups do not depend on which file the agent happened to
   * query first. Symlinks and generated/dependency directories are skipped;
   * every read still goes through the workspace guard.
   */
  async #preloadProject(client: LspClient, root: string): Promise<void> {
    if (this.#preloaded.has(client)) return;
    this.#preloaded.add(client);
    const maxFiles = 200;
    const skipped = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'coverage', '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', '.next', 'target']);
    const stack: string[] = [root];
    let opened = 0;
    while (stack.length > 0 && opened < maxFiles) {
      const directory = stack.pop();
      if (directory === undefined) break;
      let entries;
      try {
        entries = readdirSync(directory, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (opened >= maxFiles) break;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (skipped.has(entry.name)) continue;
          const child = join(directory, entry.name);
          if (!this.#guard.contains(child) || this.#guard.isProtected(child)) continue;
          stack.push(child);
          continue;
        }
        if (!entry.isFile()) continue;
        const languageId = languageIdForPath(entry.name);
        if (languageId === null || !client.server.languageIds.includes(languageId)) continue;
        const path = join(directory, entry.name);
        if (!this.#guard.contains(path) || this.#guard.isProtected(path)) continue;
        try {
          const info = statSync(path);
          if (!info.isFile() || info.size > this.#maxFileBytes) continue;
          const text = readSourceText(path, this.#maxFileBytes);
          await client.openDocument(path, languageId, text);
          this.#known.set(path, info.mtimeMs);
          opened += 1;
        } catch {
          // Unreadable project files do not block navigation for the rest.
        }
      }
    }
  }
  async #refreshKnown(client: LspClient, exclude: string): Promise<void> {
    for (const [path, mtimeMs] of [...this.#known]) {
      if (path === exclude) continue;
      try {
        const info = statSync(path);
        if (!info.isFile()) continue;
        if (info.mtimeMs === mtimeMs && client.hasDocument(path)) continue;
        const languageId = languageIdForPath(path);
        if (languageId === null) continue;
        const text = readSourceText(path, this.#maxFileBytes);
        await client.openDocument(path, languageId, text);
        this.#known.set(path, info.mtimeMs);
      } catch {
        // A deleted or unreadable dependency must not fail the query itself.
      }
    }
  }

  #rememberResults(response: unknown): void {
    for (const uri of locationUris(response)) {
      const nativePath = fileUriToPath(uri);
      if (nativePath === null) continue;
      const canonical = canonicalOrResolved(nativePath);
      if (!this.#guard.contains(canonical) || this.#guard.isProtected(canonical)) continue;
      if (languageIdForPath(canonical) === null) continue;
      try {
        const info = statSync(canonical);
        if (!info.isFile()) continue;
        if (this.#known.size >= 500 && !this.#known.has(canonical)) continue;
        this.#known.set(canonical, info.mtimeMs);
      } catch {
        // Missing result files are still formatted by position.
      }
    }
  }
  async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    const state = this.#prepared.get(context.toolCallId);
    if (state === undefined) throw new ToolInputError('Tool call was not prepared by this registry.', []);
    let client: LspClient | null = null;
    try {
      if (prepared.call.id !== context.toolCallId || prepared.call.name !== state.tool) {
        throw new ToolInputError('Prepared tool call does not match its execution context.', []);
      }
      this.#assertPreparedInput(state, prepared.input);
      const canonical = this.#guard.resolve(state.source);
      if (canonical !== state.canonical) {
        throw new ToolInputError('Path changed between preparation and execution.', ['path']);
      }
      let text: string;
      try {
        text = readSourceText(canonical, this.#maxFileBytes);
      } catch (error) {
        throw new ToolInputError('Source file cannot be read: ' + messageOf(error), ['path']);
      }
      try {
        client = await this.#manager.get(state.server, state.root);
      } catch (error) {
        return errorResult('LSP ' + state.tool + ' failed: ' + messageOf(error));
      }
      await this.#preloadProject(client, state.root);
      const relative = this.#guard.relativePath(canonical);
      switch (state.tool) {
        case 'lsp_definition': {
          if (!client.supports('definition')) return errorResult(this.#unsupported(state, 'definition', 'textDocument/definition'));
          await this.#refreshKnown(client, canonical);
          const response = await client.requestDefinition(
            canonical, state.languageId, text, state.line, state.character, context.signal,
          );
          this.#rememberResults(response);
          return { content: this.#formatter.format('definition', response, relative, state), isError: false };
        }
        case 'lsp_references': {
          if (!client.supports('references')) return errorResult(this.#unsupported(state, 'references', 'textDocument/references'));
          await this.#refreshKnown(client, canonical);
          const response = await client.requestReferences(
            canonical, state.languageId, text, state.line, state.character, state.includeDeclaration, context.signal,
          );
          this.#rememberResults(response);
          return { content: this.#formatter.format('reference', response, relative, state), isError: false };
        }
        case 'lsp_implementation': {
          if (!client.supports('implementation')) return errorResult(this.#unsupported(state, 'implementation', 'textDocument/implementation'));
          await this.#refreshKnown(client, canonical);
          const response = await client.requestImplementation(
            canonical, state.languageId, text, state.line, state.character, context.signal,
          );
          this.#rememberResults(response);
          return { content: this.#formatter.format('implementation', response, relative, state), isError: false };
        }
        case 'lsp_hover': {
          if (!client.supports('hover')) return errorResult(this.#unsupported(state, 'hover', 'textDocument/hover'));
          await this.#refreshKnown(client, canonical);
          const response = await client.requestHover(
            canonical, state.languageId, text, state.line, state.character, context.signal,
          );
          this.#rememberResults(response);
          return { content: this.#formatter.formatHover(response, relative, state, this.#maxHoverChars), isError: false };
        }
      }
    } catch (error) {
      if (context.signal.aborted || isAbort(error)) throw error;
      return errorResult('LSP ' + state.tool + ' failed: ' + (client?.failure ?? messageOf(error)));
    } finally {
      this.#prepared.delete(context.toolCallId);
    }
  }

  #unsupported(state: PreparedState, kind: string, method: string): string {
    return 'Language server ' + state.server.id + ' does not support ' + kind +
      ' lookup (' + method + ' is absent from its advertised capabilities).';
  }

  #assertPreparedInput(state: PreparedState, input: JsonValue): void {
    const value = input as Record<string, JsonValue>;
    if (value.path !== state.source || value.line !== state.line || value.character !== state.character) {
      throw new ToolInputError('Prepared input changed after schema validation.', ['path']);
    }
    if (state.tool === 'lsp_references' && value.includeDeclaration !== state.includeDeclaration) {
      throw new ToolInputError('Prepared input changed after schema validation.', ['includeDeclaration']);
    }
  }

  /** Start one or all servers explicitly; failures are reflected in the returned statuses. */
  async connect(input: LspConnectInput = {}): Promise<readonly LspServerStatus[]> {
    if (this.#closed) throw new Error('LSP tool registry is closed.');
    const targets: Target[] = [];
    let filePath: string | null = null;
    let rootOverride: string | null = null;
    if (input.path !== undefined) {
      const resolved = this.#guard.resolve(input.path);
      let info;
      try {
        info = statSync(resolved);
      } catch (error) {
        throw new ToolInputError('Connect path cannot be inspected: ' + messageOf(error), ['path']);
      }
      if (info.isDirectory()) rootOverride = resolved;
      else if (info.isFile()) filePath = resolved;
      else throw new ToolInputError('Connect path must be a file or directory.', ['path']);
    }
    if (input.language !== undefined) {
      const server = serverForLanguage(input.language, this.#servers);
      if (server === null) throw new ToolInputError('No LSP server is configured for language ' + input.language + '.', ['language']);
      const root = filePath !== null
        ? projectRootFor(filePath, this.#guard.workspace, server.rootMarkers)
        : rootOverride ?? this.#guard.workspace;
      targets.push({ server, root });
    } else if (filePath !== null) {
      const languageId = languageIdForPath(filePath);
      if (languageId === null) throw new ToolInputError('No LSP language is configured for this file.', ['path']);
      const server = serverForLanguage(languageId, this.#servers);
      if (server === null) throw new ToolInputError('No LSP server is configured for language ' + languageId + '.', ['path']);
      targets.push({ server, root: projectRootFor(filePath, this.#guard.workspace, server.rootMarkers) });
    } else {
      for (const server of this.#servers) targets.push({ server, root: rootOverride ?? this.#guard.workspace });
    }
    for (const target of targets) {
      try { await this.#manager.get(target.server, target.root); } catch { /* status carries the failure */ }
    }
    return this.status();
  }

  status(): readonly LspServerStatus[] { return this.#manager.statuses(); }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#prepared.clear();
    await this.#manager.close();
  }
}

export function createLspTools(options: LspToolRegistryOptions): LspToolRegistry {
  return new LspToolRegistry(options);
}
