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
import type { McpCallOutcome } from './render.ts';
import { canonicalizeMcpToolCall } from './rich-result.ts';

export interface McpRegistryOptions {
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly connectTimeoutMs?: number;
}

export interface McpServerStatus extends McpServerMetadata {
  readonly state: McpConnectionState;
  readonly serverName?: string;
  readonly serverVersion?: string;
  /** Published tool count; metadata reads must not advance the turn snapshot. */
  readonly toolCount: number;
  /** A discovery result is staged but has not been published at a turn boundary. */
  readonly pendingToolUpdate: boolean;
}

interface McpToolBinding {
  readonly definition: ToolDefinition;
  readonly serverId: string;
  readonly serverToolName: string;
}

interface PreparedMcpCall {
  readonly callName: string;
  readonly binding: McpToolBinding;
  readonly input: JsonObject;
}

const MAX_PREPARED_CALLS = 512;

/**
 * ToolRegistry adapter over one or more trusted MCP servers.
 *
 * There are two tool identities:
 * - published: what list() returned at the last explicit turn boundary. Only
 *   prepare() binds against this map, and execute() uses the binding captured
 *   by prepare().
 * - pending: discovery triggered by list_changed/reconnect. It is never
 *   published by list(), statuses(), prepare() or execute(); only beginTurn()
 *   (or refreshTools()) publishes it.
 *
 * Construction and prepare() are inert: no process starts and no HTTP request
 * is sent until the caller explicitly invokes connect(). Every MCP tool
 * requires approval. A prepared call is never rebound or replayed later.
 */
export class McpToolRegistry implements ToolRegistry {
  #options: McpRegistryOptions = {};
  readonly #configs = new Map<string, McpServerConfig>();
  readonly #connections = new Map<string, McpServerConnection>();
  #publishedToolsByServer = new Map<string, Tool[]>();
  #pendingToolsByServer = new Map<string, Tool[]>();
  readonly #prepared = new Map<string, PreparedMcpCall>();
  #snapshot: readonly ToolDefinition[] = [];
  #bindings = new Map<string, McpToolBinding>();
  #discoveryChain: Promise<void> = Promise.resolve();
  #stageTimer: NodeJS.Timeout | undefined;
  #pendingDirty = false;
  #pendingComplete = false;
  #discoveryInFlight = 0;
  #closed = false;

  constructor(configs: readonly McpServerConfig[], options: McpRegistryOptions = {}) {
    validateMcpServerConfigs(configs);
    this.#options = options;
    for (const config of configs) {
      this.#configs.set(config.id, config);
      this.#connections.set(config.id, this.#makeConnection(config));
    }
  }

  #makeConnection(config: McpServerConfig): McpServerConnection {
    const connection = new McpServerConnection(config, this.#options);
    connection.onDisconnected = () => this.#scheduleStage();
    connection.onReconnected = () => this.#scheduleStage();
    connection.setListChangedHandler(() => this.#scheduleStage());
    return connection;
  }

  /**
   * Explicitly starts each requested server. Configuration alone never starts
   * an external command. If any requested server is untrusted, nothing starts.
   * Initial discovery publishes immediately because connect() is itself an
   * explicit boundary.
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
    if (failures.length === 0) {
      await this.#discoverAndPublish().catch(error => {
        failures.push(messageOf(error));
      });
    }
    if (failures.length > 0) {
      throw new McpConnectionError('registry', 'one or more servers failed to connect: ' + failures.join('; '));
    }
  }

  /**
   * Add an inert configuration. No process starts and no request is sent; the
   * server only becomes usable after an explicit connect().
   */
  addServer(config: McpServerConfig): void {
    if (this.#closed) throw new McpConnectionError('registry', 'the registry is closed.');
    validateMcpServerConfigs([config]);
    if (this.#configs.has(config.id)) throw new McpConfigError('Duplicate MCP server "' + config.id + '".', 'id');
    this.#configs.set(config.id, config);
    this.#connections.set(config.id, this.#makeConnection(config));
    this.#pendingComplete = false;
    this.#rebuildSnapshot();
  }

  /**
   * Replace one saved configuration. Any live connection for it is closed
   * first; other servers keep their current connections and published tools.
   * The replacement starts as a fresh inert connection.
   */
  async replaceServer(config: McpServerConfig): Promise<void> {
    if (this.#closed) throw new McpConnectionError('registry', 'the registry is closed.');
    validateMcpServerConfigs([config]);
    const existing = this.#configs.get(config.id);
    if (existing === undefined) throw new McpConfigError('Unknown MCP server "' + config.id + '".', 'id');
    const connection = this.#connections.get(config.id);
    let failure: unknown;
    if (connection !== undefined) {
      try { await connection.close(); } catch (error) { failure = error; }
    }
    this.#configs.set(config.id, config);
    this.#connections.set(config.id, this.#makeConnection(config));
    this.#publishedToolsByServer.delete(config.id);
    this.#pendingToolsByServer.delete(config.id);
    this.#pendingComplete = false;
    this.#rebuildSnapshot();
    if (failure !== undefined) {
      throw new McpConnectionError(config.id, 'replacing the configuration could not close the old connection: ' + messageOf(failure));
    }
  }

  /** Remove one configuration and close its connection; other servers are untouched. */
  async removeServer(serverId: string): Promise<void> {
    if (this.#closed) throw new McpConnectionError('registry', 'the registry is closed.');
    const config = this.#configs.get(serverId);
    if (config === undefined) throw new McpConfigError('Unknown MCP server "' + serverId + '".', 'id');
    const connection = this.#connections.get(serverId);
    let failure: unknown;
    if (connection !== undefined) {
      try { await connection.close(); } catch (error) { failure = error; }
    }
    this.#configs.delete(serverId);
    this.#connections.delete(serverId);
    this.#publishedToolsByServer.delete(serverId);
    this.#pendingToolsByServer.delete(serverId);
    this.#pendingComplete = false;
    this.#rebuildSnapshot();
    if (failure !== undefined) {
      throw new McpConnectionError(serverId, 'removing the configuration could not close the connection: ' + messageOf(failure));
    }
  }

  /**
   * Update the explicit trust bit without changing the executable settings.
   * The old connection is closed and replaced by an inert one so a later
   * connect() sees the new trust decision.
   */
  async setTrusted(serverId: string, trusted: boolean): Promise<void> {
    if (this.#closed) throw new McpConnectionError('registry', 'the registry is closed.');
    const config = this.#configs.get(serverId);
    if (config === undefined) throw new McpConfigError('Unknown MCP server "' + serverId + '".', 'id');
    const next: McpServerConfig = { ...config, trusted };
    validateMcpServerConfigs([next]);
    const connection = this.#connections.get(serverId);
    if (connection !== undefined) {
      try { await connection.close(); } catch { /* The decision still takes effect. */ }
    }
    this.#configs.set(serverId, next);
    this.#connections.set(serverId, this.#makeConnection(next));
    this.#publishedToolsByServer.delete(serverId);
    this.#pendingToolsByServer.delete(serverId);
    this.#pendingComplete = false;
    this.#rebuildSnapshot();
  }

  /**
   * Explicitly disconnect one server (or all of them). Each closed connection
   * is replaced by a fresh inert one so a later connect() starts a new
   * session; no tool call is replayed. Published tools for the disconnected
   * server are removed immediately because disconnect is itself an explicit
   * boundary chosen by the user while the Session is idle.
   */
  async disconnect(serverId?: string): Promise<void> {
    if (this.#closed) throw new McpConnectionError('registry', 'the registry is closed.');
    const targets = this.#targets(serverId);
    const failures: string[] = [];
    for (const target of targets) {
      const connection = this.#connections.get(target.id);
      if (connection === undefined) continue;
      try {
        await connection.close();
      } catch (error) {
        failures.push(target.id + ': ' + messageOf(error));
      }
      this.#connections.set(target.id, this.#makeConnection(target));
      this.#publishedToolsByServer.delete(target.id);
      this.#pendingToolsByServer.delete(target.id);
      this.#pendingComplete = false;
    }
    this.#rebuildSnapshot();
    if (failures.length > 0) {
      throw new McpConnectionError('registry', 'one or more servers failed to disconnect: ' + failures.join('; '));
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#stageTimer !== undefined) {
      clearTimeout(this.#stageTimer);
      this.#stageTimer = undefined;
    }
    const errors: unknown[] = [];
    const results = await Promise.allSettled([...this.#connections.values()].map(connection => connection.close()));
    for (const result of results) {
      if (result.status === 'rejected') errors.push(result.reason);
    }
    this.#publishedToolsByServer = new Map();
    this.#pendingToolsByServer = new Map();
    this.#prepared.clear();
    this.#bindings.clear();
    this.#snapshot = [];
    this.#pendingDirty = false;
    this.#pendingComplete = false;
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
        toolCount: this.#publishedToolsByServer.get(config.id)?.length ?? 0,
        pendingToolUpdate: this.#hasPendingFor(config.id),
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

  hasServer(serverId: string): boolean {
    return this.#configs.has(serverId);
  }

  /**
   * True for a trusted server that was explicitly connected at least once and
   * is not closed. It never starts a process; a never-connected server is not
   * usable.
   */
  canUseServer(serverId: string): boolean {
    if (this.#closed) return false;
    const config = this.#configs.get(serverId);
    const connection = this.#connections.get(serverId);
    if (config === undefined || connection === undefined) return false;
    return config.trusted && connection.hasConnected && connection.state !== 'closed';
  }

  usableServerIds(): readonly string[] {
    return [...this.#configs.keys()].filter(serverId => this.canUseServer(serverId));
  }

  /**
   * Pure read of the snapshot published at the last turn boundary. It performs
   * no I/O and never publishes pending discovery results.
   */
  list(): readonly ToolDefinition[] {
    return this.#snapshot;
  }

  /**
   * Explicit turn boundary. Performs one discovery for every ready server and
   * publishes only when every ready server succeeded; on failure the previous
   * snapshot stays in force and the error is returned.
   */
  async beginTurn(): Promise<void> {
    if (this.#closed) throw new McpConnectionError('registry', 'the registry is closed.');
    this.#cancelStageTimer();
    await this.#discoverAndPublish();
  }

  /** Alias for an explicit turn boundary refresh. */
  async refreshTools(): Promise<void> {
    await this.beginTurn();
  }

  /**
   * Synchronously publish a fully staged discovery snapshot at a run boundary.
   * It starts no request or process and never waits for discovery. Returns
   * false while no complete snapshot is staged or while discovery is still in
   * flight; the previously published catalog stays in force and a later
   * boundary can adopt the staged result.
   */
  publishReadyTools(): boolean {
    if (this.#closed) throw new McpConnectionError('registry', 'the registry is closed.');
    if (!this.#pendingDirty || !this.#pendingComplete || this.#discoveryInFlight > 0) return false;
    this.#publishPending();
    return true;
  }

  /**
   * Performs discovery into the pending area without publishing. Useful for
   * diagnostics and for tests that need to observe the staging boundary.
   */
  async stageToolRefresh(): Promise<void> {
    if (this.#closed) throw new McpConnectionError('registry', 'the registry is closed.');
    this.#cancelStageTimer();
    await this.#enqueueDiscovery(true);
  }

  /** True when discovery produced a result that no turn boundary has published yet. */
  get hasPendingToolUpdate(): boolean {
    return this.#pendingDirty;
  }

  async listResources(serverId: string, options?: McpRequestOptions) {
    return this.#connection(serverId).listResources(options);
  }

  async listResourcesPage(serverId: string, cursor?: string, options?: McpRequestOptions) {
    return this.#connection(serverId).listResourcesPage(cursor, options);
  }

  async listResourceTemplates(serverId: string, options?: McpRequestOptions) {
    return this.#connection(serverId).listResourceTemplates(options);
  }

  async listResourceTemplatesPage(serverId: string, cursor?: string, options?: McpRequestOptions) {
    return this.#connection(serverId).listResourceTemplatesPage(cursor, options);
  }

  async readResource(serverId: string, uri: string, options?: McpRequestOptions) {
    return this.#connection(serverId).readResource(uri, options);
  }

  async listPrompts(serverId: string, options?: McpRequestOptions) {
    return this.#connection(serverId).listPrompts(options);
  }

  async listPromptsPage(serverId: string, cursor?: string, options?: McpRequestOptions) {
    return this.#connection(serverId).listPromptsPage(cursor, options);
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
      binding,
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
    const connection = this.#connections.get(state.binding.serverId);
    if (connection === undefined) {
      return { content: 'MCP server "' + state.binding.serverId + '" is no longer configured.', isError: true };
    }
    try {
      const outcome = await connection.callTool(state.binding.serverToolName, state.input, { signal: context.signal });
      return canonicalizeMcpToolCall(state.callName, outcome);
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

  #scheduleStage(): void {
    if (this.#closed || this.#stageTimer !== undefined) return;
    const timer = setTimeout(() => {
      this.#stageTimer = undefined;
      void this.#enqueueDiscovery(false).catch(() => undefined);
    }, 0);
    timer.unref();
    this.#stageTimer = timer;
  }

  #cancelStageTimer(): void {
    if (this.#stageTimer === undefined) return;
    clearTimeout(this.#stageTimer);
    this.#stageTimer = undefined;
  }

  #enqueueDiscovery(throwOnError: boolean): Promise<void> {
    this.#discoveryInFlight += 1;
    const run = this.#discoveryChain.then(async () => {
      try {
        await this.#discoverIntoPending(throwOnError);
      } finally {
        this.#discoveryInFlight -= 1;
      }
    });
    this.#discoveryChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async #discoverAndPublish(): Promise<void> {
    await this.#enqueueDiscovery(true);
    this.#publishPending();
  }

  /**
   * Discovery replaces pending entries only for servers that answered. A
   * failed server keeps its published tool list pending until a later
   * successful boundary.
   */
  async #discoverIntoPending(throwOnError: boolean): Promise<void> {
    const staged = new Map(this.#publishedToolsByServer);
    const failures: string[] = [];
    for (const [id, connection] of this.#connections) {
      if (connection.state !== 'ready') continue;
      try {
        staged.set(id, await connection.listTools());
      } catch (error) {
        failures.push(id + ': ' + messageOf(error));
      }
    }
    this.#pendingComplete = failures.length === 0;
    if (failures.length === 0) {
      this.#pendingToolsByServer = staged;
      this.#pendingDirty = true;
    } else if (!throwOnError) {
      this.#pendingToolsByServer = staged;
      this.#pendingDirty = true;
    }
    if (failures.length > 0 && throwOnError) {
      throw new McpConnectionError('registry', 'tool discovery failed: ' + failures.join('; '));
    }
  }

  #hasPendingFor(serverId: string): boolean {
    if (!this.#pendingDirty) return false;
    const published = this.#publishedToolsByServer.get(serverId);
    const pending = this.#pendingToolsByServer.get(serverId);
    return JSON.stringify(published) !== JSON.stringify(pending);
  }

  #publishPending(): void {
    if (!this.#pendingDirty) return;
    this.#publishedToolsByServer = this.#pendingToolsByServer;
    this.#pendingToolsByServer = new Map(this.#publishedToolsByServer);
    this.#pendingDirty = false;
    this.#pendingComplete = false;
    this.#rebuildSnapshot();
  }

  #rebuildSnapshot(): void {
    const entries: Array<{ serverId: string; tool: Tool }> = [];
    for (const [serverId, tools] of this.#publishedToolsByServer) {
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
