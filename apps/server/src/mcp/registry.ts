import type {
  JsonObject,
  PreparedToolCall,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
  ToolRegistry,
  ToolResult,
} from '@helmharness/runtime';
import { ToolInputError } from '@helmharness/runtime';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  McpConfigError,
  McpTrustError,
  mcpServerMetadata,
  validateMcpServerConfigs,
  cloneJsonObject,
  type McpServerConfig,
  type McpServerMetadata,
} from './config.ts';
import { McpConnectionError } from './errors.ts';
import { allocateMcpToolNames, mcpToolKey } from './naming.ts';
import { McpServerConnection, type McpConnectionState, type McpRequestOptions } from './connection.ts';
import { renderMcpToolResult, type McpCallOutcome } from './render.ts';

export interface McpRegistryOptions {
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly connectTimeoutMs?: number;
}

export interface McpServerStatus extends McpServerMetadata {
  readonly state: McpConnectionState;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly toolCount: number;
}

interface McpToolBinding {
  readonly definition: ToolDefinition;
  readonly serverId: string;
  readonly serverToolName: string;
}

interface PreparedMcpCall {
  readonly callName: string;
  readonly serverId: string;
  readonly serverToolName: string;
  readonly input: JsonObject;
}

const MAX_PREPARED_CALLS = 512;

/**
 * ToolRegistry adapter over one or more trusted MCP servers.
 *
 * Construction and prepare() are inert: no process starts and no HTTP request
 * is sent until the caller explicitly invokes connect(). Tool definitions are
 * only published after a successful discovery; every MCP tool requires
 * approval. Remote list-changed notifications schedule a refresh, and a
 * prepared call keeps the binding it was prepared with.
 */
export class McpToolRegistry implements ToolRegistry {
  readonly #configs = new Map<string, McpServerConfig>();
  readonly #connections = new Map<string, McpServerConnection>();
  readonly #toolsByServer = new Map<string, Tool[]>();
  readonly #prepared = new Map<string, PreparedMcpCall>();
  #snapshot: readonly ToolDefinition[] = [];
  #bindings = new Map<string, McpToolBinding>();
  #refreshChain: Promise<void> = Promise.resolve();
  #refreshTimer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(configs: readonly McpServerConfig[], options: McpRegistryOptions = {}) {
    validateMcpServerConfigs(configs);
    for (const config of configs) {
      this.#configs.set(config.id, config);
      const connection = new McpServerConnection(config, options);
      connection.onDisconnected = () => this.#scheduleRefresh();
      connection.onReconnected = () => this.#scheduleRefresh();
      connection.setListChangedHandler(() => this.#scheduleRefresh());
      this.#connections.set(config.id, connection);
    }
  }

  /**
   * Explicitly starts each requested server. Configuration alone never starts
   * an external command. If any requested server is untrusted, nothing starts.
   */
  async connect(serverId?: string): Promise<void> {
    if (this.#closed) throw new McpConnectionError('registry', 'the registry is closed.');
    const targets = this.#targets(serverId);
    for (const target of targets) {
      if (!target.trusted) throw new McpTrustError(target.id);
    }
    const failures: string[] = [];
    const results = await Promise.allSettled(
      targets.map(async target => {
        const connection = this.#connections.get(target.id);
        if (connection === undefined) throw new McpConfigError('Unknown MCP server "' + target.id + '".', 'id');
        await connection.connect();
      }),
    );
    results.forEach((result, index) => {
      const target = targets[index];
      if (result.status === 'rejected' && target !== undefined) {
        failures.push(target.id + ': ' + messageOf(result.reason));
      }
    });
    await this.refreshTools().catch(error => {
      if (failures.length === 0) failures.push(messageOf(error));
    });
    if (failures.length > 0) {
      throw new McpConnectionError('registry', 'one or more servers failed to connect: ' + failures.join('; '));
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#refreshTimer !== undefined) {
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = undefined;
    }
    const errors: unknown[] = [];
    const results = await Promise.allSettled([...this.#connections.values()].map(connection => connection.close()));
    for (const result of results) {
      if (result.status === 'rejected') errors.push(result.reason);
    }
    this.#toolsByServer.clear();
    this.#prepared.clear();
    this.#bindings.clear();
    this.#snapshot = [];
    if (errors.length > 0) {
      throw new McpConnectionError('registry', 'close failed for one or more servers: ' + errors.map(messageOf).join('; '));
    }
  }

  /** Metadata for UI/diagnostics. Never includes env, headers, command arguments or credentials. */
  statuses(): readonly McpServerStatus[] {
    return [...this.#configs.values()].map(config => {
      const connection = this.#connections.get(config.id);
      const metadata = mcpServerMetadata(config);
      const base = {
        ...metadata,
        state: connection?.state ?? 'idle',
        toolCount: this.#toolsByServer.get(config.id)?.length ?? 0,
      };
      const serverName = connection?.serverName;
      const serverVersion = connection?.serverVersion;
      if (serverName === undefined && serverVersion === undefined) return base;
      return {
        ...base,
        ...(serverName === undefined ? {} : { serverName }),
        ...(serverVersion === undefined ? {} : { serverVersion }),
      };
    });
  }

  status(serverId: string): McpServerStatus {
    const status = this.statuses().find(item => item.id === serverId);
    if (status === undefined) throw new McpConfigError('Unknown MCP server "' + serverId + '".', 'id');
    return status;
  }

  list(): readonly ToolDefinition[] {
    return this.#snapshot;
  }

  /** Refreshes the published tool snapshot now; callers control the turn boundary. */
  async refreshTools(): Promise<void> {
    if (this.#closed) throw new McpConnectionError('registry', 'the registry is closed.');
    if (this.#refreshTimer !== undefined) {
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = undefined;
    }
    await this.#enqueueRefresh(true);
  }

  /**
   * Turn-boundary hook: applies any notification-triggered refresh before the
   * next run snapshots list(). list() itself never performs I/O.
   */
  async beginTurn(): Promise<void> {
    await this.flushToolRefresh();
  }

  /** Waits for any notification-triggered refresh, then performs one refresh. */
  async flushToolRefresh(): Promise<void> {
    if (this.#refreshTimer !== undefined) {
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = undefined;
    }
    await this.#enqueueRefresh(false);
  }

  async listResources(serverId: string, options?: McpRequestOptions) {
    return this.#connection(serverId).listResources(options);
  }

  async listResourceTemplates(serverId: string, options?: McpRequestOptions) {
    return this.#connection(serverId).listResourceTemplates(options);
  }

  async readResource(serverId: string, uri: string, options?: McpRequestOptions) {
    return this.#connection(serverId).readResource(uri, options);
  }

  async listPrompts(serverId: string, options?: McpRequestOptions) {
    return this.#connection(serverId).listPrompts(options);
  }

  async getPrompt(serverId: string, name: string, args?: Readonly<Record<string, string>>, options?: McpRequestOptions) {
    return this.#connection(serverId).getPrompt(name, args, options);
  }

  /**
   * Direct call for the richer-result integration path. It performs no
   * approval; callers should normally use prepare/execute through Runtime.
   */
  async callTool(serverId: string, toolName: string, args: JsonObject, options?: McpRequestOptions): Promise<McpCallOutcome> {
    return this.#connection(serverId).callTool(toolName, args, options);
  }

  async prepare(call: ToolCall, input: JsonObject): Promise<PreparedToolCall> {
    const binding = this.#bindings.get(call.name);
    if (binding === undefined) {
      throw new ToolInputError('Unknown MCP tool: ' + call.name + '.', ['name']);
    }
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new ToolInputError('MCP tool input must be a JSON object.', []);
    }
    if (this.#prepared.size >= MAX_PREPARED_CALLS) {
      const oldest = this.#prepared.keys().next();
      if (!oldest.done) this.#prepared.delete(oldest.value);
    }
    const snapshot = JSON.parse(JSON.stringify(input)) as JsonObject;
    this.#prepared.set(call.id, {
      callName: call.name,
      serverId: binding.serverId,
      serverToolName: binding.serverToolName,
      input: snapshot,
    });
    return { call, input: snapshot };
  }

  async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    const state = this.#prepared.get(context.toolCallId);
    if (state === undefined) {
      throw new ToolInputError('Tool call was not prepared by this registry.', []);
    }
    if (prepared.call.id !== context.toolCallId || prepared.call.name !== state.callName) {
      throw new ToolInputError('Prepared tool call does not match its execution context.', []);
    }
    this.#prepared.delete(context.toolCallId);
    if (context.signal.aborted) {
      return {
        content: 'MCP tool call was cancelled before execution; the server was not called.',
        isError: true,
      };
    }
    const connection = this.#connections.get(state.serverId);
    if (connection === undefined) {
      return { content: 'MCP server "' + state.serverId + '" is no longer configured.', isError: true };
    }
    try {
      const outcome = await connection.callTool(state.serverToolName, state.input, { signal: context.signal });
      return { content: renderMcpToolResult(outcome), isError: outcome.isError };
    } catch (error) {
      if (context.signal.aborted) {
        return {
          content: 'MCP tool call was cancelled; the server may still have applied it and the result is unknown.',
          isError: true,
        };
      }
      return { content: 'MCP tool call failed: ' + messageOf(error), isError: true };
    }
  }

  #targets(serverId: string | undefined): readonly McpServerConfig[] {
    if (serverId !== undefined) {
      const config = this.#configs.get(serverId);
      if (config === undefined) throw new McpConfigError('Unknown MCP server "' + serverId + '".', 'id');
      return [config];
    }
    return [...this.#configs.values()];
  }

  #connection(serverId: string): McpServerConnection {
    if (this.#closed) throw new McpConnectionError('registry', 'the registry is closed.');
    const connection = this.#connections.get(serverId);
    if (connection === undefined) throw new McpConfigError('Unknown MCP server "' + serverId + '".', 'id');
    return connection;
  }

  #scheduleRefresh(): void {
    if (this.#closed || this.#refreshTimer !== undefined) return;
    const timer = setTimeout(() => {
      this.#refreshTimer = undefined;
      void this.#enqueueRefresh(false).catch(() => undefined);
    }, 0);
    timer.unref();
    this.#refreshTimer = timer;
  }

  #enqueueRefresh(throwOnError: boolean): Promise<void> {
    const run = this.#refreshChain.then(() => this.#refreshInternal(throwOnError));
    this.#refreshChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async #refreshInternal(throwOnError: boolean): Promise<void> {
    const failures: string[] = [];
    for (const [id, connection] of this.#connections) {
      if (connection.state !== 'ready') continue;
      try {
        this.#toolsByServer.set(id, await connection.listTools());
      } catch (error) {
        failures.push(id + ': ' + messageOf(error));
      }
    }
    this.#rebuildSnapshot();
    if (failures.length > 0 && throwOnError) {
      throw new McpConnectionError('registry', 'tool discovery failed: ' + failures.join('; '));
    }
  }

  #rebuildSnapshot(): void {
    const entries: Array<{ serverId: string; tool: Tool }> = [];
    for (const [serverId, tools] of this.#toolsByServer) {
      for (const tool of tools) entries.push({ serverId, tool });
    }
    const names = allocateMcpToolNames(entries.map(entry => ({
      serverId: entry.serverId,
      serverToolName: entry.tool.name,
    })));
    const definitions: ToolDefinition[] = [];
    const bindings = new Map<string, McpToolBinding>();
    for (const entry of entries) {
      const displayName = names.get(mcpToolKey(entry.serverId, entry.tool.name));
      if (displayName === undefined) continue;
      const rawDescription = (entry.tool.description ?? entry.tool.title ?? '').trim();
      const description = '[MCP ' + entry.serverId + '] '
        + (rawDescription === '' ? 'Tool "' + entry.tool.name + '".' : rawDescription);
      const definition: ToolDefinition = {
        name: displayName,
        description,
        inputSchema: cloneJsonObject(entry.tool.inputSchema, { type: 'object', properties: {} }),
        requiresApproval: true,
      };
      definitions.push(definition);
      bindings.set(displayName, {
        definition,
        serverId: entry.serverId,
        serverToolName: entry.tool.name,
      });
    }
    this.#snapshot = Object.freeze(definitions);
    this.#bindings = bindings;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}