import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, type StdioServerParameters } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type {
  CallToolResult,
  GetPromptResult,
  ListPromptsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  ListToolsResult,
  ReadResourceResult,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { JsonObject } from '@helmharness/runtime';
import {
  MCP_DEFAULT_REQUEST_TIMEOUT_MS,
  MCP_DEFAULT_TOOL_TIMEOUT_MS,
  stdioEnvironment,
  validateMcpServerConfigs,
  McpTrustError,
  type McpServerConfig,
} from './config.ts';
import { McpConnectionError, McpOriginError } from './errors.ts';
import type { McpCallOutcome } from './render.ts';

export type McpConnectionState = 'idle' | 'connecting' | 'ready' | 'disconnected' | 'closing' | 'closed' | 'failed';

export interface McpServerConnectionOptions {
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly connectTimeoutMs?: number;
}

export interface McpRequestOptions {
  readonly signal?: AbortSignal;
}

const MAX_PAGES = 100;
const MAX_STDERR_CHARS = 8_192;

function pageCursor(cursor: string | undefined): { cursor?: string } | undefined {
  return cursor === undefined ? undefined : { cursor };
}

function abortedRequestOptions(options: McpRequestOptions | undefined, timeout: number): RequestOptions {
  const request: RequestOptions = { timeout };
  if (options?.signal !== undefined) request.signal = options.signal;
  return request;
}

/**
 * The transport's fetch is pinned to the configured origin. Credentials in
 * requestInit.headers are therefore never attached to another origin, and a
 * redirect that would leave the origin is rejected before it is followed.
 */
export function createOriginBoundFetch(serverId: string, origin: string): FetchLike {
  return async (input, init) => {
    const requestUrl = input instanceof URL ? input : new URL(input);
    if (requestUrl.origin !== origin) {
      throw new McpOriginError(serverId, 'refused a request outside the configured origin ' + origin + '.');
    }
    const response = await fetch(input, init);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location !== null) {
        const target = new URL(location, requestUrl);
        if (target.origin !== origin) {
          try {
            await response.body?.cancel();
          } catch {
            // The body is irrelevant once the redirect is rejected.
          }
          throw new McpOriginError(serverId, 'refused a credentialed redirect to ' + target.origin + '.');
        }
      }
    }
    return response;
  };
}

/**
 * One MCP server connection with an explicit lifecycle. Construction has no
 * side effects; connect() starts a subprocess or opens HTTP. It never retries
 * an operation that may already have reached the server.
 */
export class McpServerConnection {
  readonly #config: McpServerConfig;
  readonly #clientName: string;
  readonly #clientVersion: string;
  readonly #connectTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #toolTimeoutMs: number;
  #state: McpConnectionState = 'idle';
  #client: Client | undefined;
  #transport: Transport | undefined;
  #connectPromise: Promise<void> | undefined;
  #generation = 0;
  #everReady = false;
  #closing = false;
  #stderr = '';
  #serverName: string | undefined;
  #serverVersion: string | undefined;

  constructor(config: McpServerConfig, options: McpServerConnectionOptions = {}) {
    validateMcpServerConfigs([config]);
    this.#config = config;
    this.#clientName = options.clientName ?? 'helmharness';
    this.#clientVersion = options.clientVersion ?? '0.5.0';
    this.#connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.#requestTimeoutMs = config.requestTimeoutMs ?? MCP_DEFAULT_REQUEST_TIMEOUT_MS;
    this.#toolTimeoutMs = config.toolTimeoutMs ?? MCP_DEFAULT_TOOL_TIMEOUT_MS;
  }

  get id(): string {
    return this.#config.id;
  }

  get state(): McpConnectionState {
    return this.#state;
  }

  /** True after an explicit connect() succeeded at least once. */
  get hasConnected(): boolean {
    return this.#everReady;
  }

  get serverName(): string | undefined {
    return this.#serverName;
  }

  get serverVersion(): string | undefined {
    return this.#serverVersion;
  }

  /** Bounded stderr tail; diagnostics only, never included in tool metadata. */
  get stderrTail(): string {
    return this.#stderr;
  }

  /** Called when an already-ready connection is lost (not on explicit close()). */
  onDisconnected: (() => void) | undefined;

  /** Called after a lazy reconnect re-established an existing server session. */
  onReconnected: (() => void) | undefined;

  async connect(): Promise<void> {
    if (!this.#config.trusted) throw new McpTrustError(this.#config.id);
    if (this.#state === 'ready') return;
    if (this.#state === 'connecting') {
      if (this.#connectPromise !== undefined) return this.#connectPromise;
    }
    if (this.#state === 'closing' || this.#state === 'closed') {
      throw new McpConnectionError(this.#config.id, 'the connection is closed; create a new registry to connect again.');
    }
    return this.#doConnect();
  }

  async close(): Promise<void> {
    if (this.#state === 'closed' || this.#state === 'closing') return;
    this.#closing = true;
    this.#state = 'closing';
    this.#generation += 1;
    const client = this.#client;
    this.#client = undefined;
    this.#transport = undefined;
    try {
      if (client !== undefined) await client.close();
    } catch (error) {
      // The process/HTTP session may already be gone; close remains terminal.
      this.#state = 'closed';
      throw new McpConnectionError(this.#config.id, 'close failed: ' + messageOf(error), { cause: error });
    } finally {
      this.#closing = false;
      this.#state = 'closed';
      this.#connectPromise = undefined;
    }
  }

  async listTools(options?: McpRequestOptions): Promise<Tool[]> {
    return this.#withClient(async client => {
      const tools: Tool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result: ListToolsResult = await client.listTools(pageCursor(cursor), this.#requestOptions(options));
        tools.push(...result.tools);
        cursor = result.nextCursor;
        if (cursor === undefined || cursor === '') return tools;
      }
      throw new McpConnectionError(this.#config.id, 'tool pagination exceeded ' + MAX_PAGES + ' pages.');
    }, options);
  }

  async listResources(options?: McpRequestOptions): Promise<ListResourcesResult['resources']> {
    return this.#withClient(async client => {
      const resources: ListResourcesResult['resources'] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result: ListResourcesResult = await client.listResources(pageCursor(cursor), this.#requestOptions(options));
        resources.push(...result.resources);
        cursor = result.nextCursor;
        if (cursor === undefined || cursor === '') return resources;
      }
      throw new McpConnectionError(this.#config.id, 'resource pagination exceeded ' + MAX_PAGES + ' pages.');
    }, options);
  }

  async listResourcesPage(cursor: string | undefined, options?: McpRequestOptions): Promise<ListResourcesResult> {
    return this.#withClient(
      client => client.listResources(pageCursor(cursor), this.#requestOptions(options)),
      options,
    );
  }

  async listResourceTemplates(options?: McpRequestOptions): Promise<ListResourceTemplatesResult['resourceTemplates']> {
    return this.#withClient(async client => {
      const templates: ListResourceTemplatesResult['resourceTemplates'] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result: ListResourceTemplatesResult = await client.listResourceTemplates(pageCursor(cursor), this.#requestOptions(options));
        templates.push(...result.resourceTemplates);
        cursor = result.nextCursor;
        if (cursor === undefined || cursor === '') return templates;
      }
      throw new McpConnectionError(this.#config.id, 'resource template pagination exceeded ' + MAX_PAGES + ' pages.');
    }, options);
  }

  async listResourceTemplatesPage(cursor: string | undefined, options?: McpRequestOptions): Promise<ListResourceTemplatesResult> {
    return this.#withClient(
      client => client.listResourceTemplates(pageCursor(cursor), this.#requestOptions(options)),
      options,
    );
  }

  async readResource(uri: string, options?: McpRequestOptions): Promise<ReadResourceResult> {
    if (typeof uri !== 'string' || uri.length === 0) {
      throw new McpConnectionError(this.#config.id, 'resource URI must be a non-empty string.');
    }
    return this.#withClient(client => client.readResource({ uri }, this.#requestOptions(options)), options);
  }

  async listPrompts(options?: McpRequestOptions): Promise<ListPromptsResult['prompts']> {
    return this.#withClient(async client => {
      const prompts: ListPromptsResult['prompts'] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result: ListPromptsResult = await client.listPrompts(pageCursor(cursor), this.#requestOptions(options));
        prompts.push(...result.prompts);
        cursor = result.nextCursor;
        if (cursor === undefined || cursor === '') return prompts;
      }
      throw new McpConnectionError(this.#config.id, 'prompt pagination exceeded ' + MAX_PAGES + ' pages.');
    }, options);
  }

  async listPromptsPage(cursor: string | undefined, options?: McpRequestOptions): Promise<ListPromptsResult> {
    return this.#withClient(
      client => client.listPrompts(pageCursor(cursor), this.#requestOptions(options)),
      options,
    );
  }

  async getPrompt(name: string, args?: Readonly<Record<string, string>>, options?: McpRequestOptions): Promise<GetPromptResult> {
    const params: { name: string; arguments?: Record<string, string> } = { name };
    if (args !== undefined) params.arguments = { ...args };
    return this.#withClient(client => client.getPrompt(params, this.#requestOptions(options)), options);
  }

  /**
   * Performs exactly one callTool request. A transport failure rejects; it is
   * never replayed here, so a non-idempotent server tool cannot run twice.
   */
  async callTool(name: string, args: JsonObject, options?: McpRequestOptions): Promise<McpCallOutcome> {
    return this.#withClient(async client => {
      const request: RequestOptions = { timeout: this.#toolTimeoutMs };
      if (options?.signal !== undefined) request.signal = options.signal;
      const raw = await client.callTool({ name, arguments: args }, undefined, request);
      const content = (raw as { content?: CallToolResult['content'] }).content;
      if (!Array.isArray(content)) {
        return {
          content: [{ type: 'text', text: JSON.stringify((raw as { toolResult?: unknown }).toolResult ?? null) }],
          isError: false,
        };
      }
      const structuredContent = (raw as { structuredContent?: CallToolResult['structuredContent'] }).structuredContent;
      if (structuredContent === undefined) {
        return { content, isError: (raw as { isError?: boolean }).isError === true };
      }
      return { content, structuredContent, isError: (raw as { isError?: boolean }).isError === true };
    }, options);
  }

  #requestOptions(options: McpRequestOptions | undefined): RequestOptions {
    return abortedRequestOptions(options, this.#requestTimeoutMs);
  }

  async #withClient<T>(operation: (client: Client) => Promise<T>, options?: McpRequestOptions): Promise<T> {
    const client = await this.#ensureReady();
    try {
      return await operation(client);
    } catch (error) {
      if (options?.signal?.aborted !== true && isDisconnectError(error)) this.#markDisconnected(client);
      throw this.#mapError(error, options);
    }
  }

  async #ensureReady(): Promise<Client> {
    if (this.#state === 'ready' && this.#client !== undefined) return this.#client;
    if (this.#state === 'connecting' && this.#connectPromise !== undefined) {
      await this.#connectPromise;
      return this.#ensureReady();
    }
    if (this.#state === 'closing' || this.#state === 'closed') {
      throw new McpConnectionError(this.#config.id, 'the connection is closed.');
    }
    if (!this.#everReady) {
      throw new McpConnectionError(this.#config.id, 'not connected; call connect() explicitly before use.');
    }
    if (this.#config.reconnect === false) {
      throw new McpConnectionError(this.#config.id, 'disconnected; reconnect is disabled for this server.');
    }
    await this.connect();
    if (this.#state !== 'ready' || this.#client === undefined) {
      throw new McpConnectionError(this.#config.id, 'reconnect did not produce a ready connection.');
    }
    return this.#client;
  }

  async #doConnect(): Promise<void> {
    const generation = ++this.#generation;
    this.#state = 'connecting';
    const run = (async () => {
      const client = this.#createClient();
      const transport = this.#createTransport();
      this.#client = client;
      this.#transport = transport;
      client.onclose = () => {
        if (this.#client !== client || this.#closing) return;
        this.#client = undefined;
        this.#transport = undefined;
        this.#state = this.#everReady ? 'disconnected' : 'failed';
        this.onDisconnected?.();
      };
      try {
        await client.connect(transport, { timeout: this.#connectTimeoutMs });
        if (generation !== this.#generation) {
          await client.close().catch(() => undefined);
          throw new McpConnectionError(this.#config.id, 'connection start was superseded by close().');
        }
        const version = client.getServerVersion();
        this.#serverName = version?.name;
        this.#serverVersion = version?.version;
        this.#state = 'ready';
        const reconnected = this.#everReady;
        this.#everReady = true;
        if (reconnected) this.onReconnected?.();
      } catch (error) {
        if (this.#client === client) {
          this.#client = undefined;
          this.#transport = undefined;
        }
        this.#state = this.#everReady ? 'disconnected' : 'failed';
        await client.close().catch(() => undefined);
        if (error instanceof McpConnectionError) throw error;
        throw new McpConnectionError(this.#config.id, 'connect failed: ' + messageOf(error), { cause: error });
      }
    })();
    const tracked = run.finally(() => {
      if (this.#connectPromise === tracked) this.#connectPromise = undefined;
    });
    this.#connectPromise = tracked;
    return tracked;
  }

  #createClient(): Client {
    const client = new Client(
      { name: this.#clientName, version: this.#clientVersion },
      {
        capabilities: {},
        listChanged: {
          tools: { autoRefresh: false, debounceMs: 0, onChanged: () => this.#changed?.('tools') },
          resources: { autoRefresh: false, debounceMs: 0, onChanged: () => this.#changed?.('resources') },
          prompts: { autoRefresh: false, debounceMs: 0, onChanged: () => this.#changed?.('prompts') },
        },
      },
    );
    return client;
  }

  #changed?: (kind: 'tools' | 'resources' | 'prompts') => void;

  /** Set by the registry; notifications only mark state, they do not fetch here. */
  setListChangedHandler(handler: (kind: 'tools' | 'resources' | 'prompts') => void): void {
    this.#changed = handler;
  }

  #createTransport(): Transport {
    const config = this.#config;
    if (config.transport.type === 'stdio') {
      const params: StdioServerParameters = {
        command: config.transport.command,
        args: [...(config.transport.args ?? [])],
        env: stdioEnvironment(config.transport.env),
        stderr: 'pipe',
      };
      if (config.transport.cwd !== undefined) params.cwd = config.transport.cwd;
      const transport = new StdioClientTransport(params);
      const stderr = transport.stderr;
      stderr?.on('data', (chunk: Buffer | string) => {
        this.#stderr = (this.#stderr + chunk.toString()).slice(-MAX_STDERR_CHARS);
      });
      return transport;
    }
    const url = new URL(config.transport.url);
    const headers: Record<string, string> = { ...(config.transport.headers ?? {}) };
    return new StreamableHTTPClientTransport(url, {
      requestInit: { headers },
      redirectPolicy: 'same-origin',
      fetch: createOriginBoundFetch(config.id, url.origin),
    });
  }

  #markDisconnected(client: Client): void {
    if (this.#client !== client || this.#state !== 'ready') return;
    this.#client = undefined;
    this.#transport = undefined;
    this.#state = 'disconnected';
    void client.close().catch(() => undefined);
    this.onDisconnected?.();
  }

  #mapError(error: unknown, options: McpRequestOptions | undefined): Error {
    if (error instanceof McpConnectionError) return error;
    if (options?.signal?.aborted === true) {
      return new McpConnectionError(this.#config.id, 'request cancelled.', { cause: error });
    }
    if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
      return new McpConnectionError(this.#config.id, 'request timed out.', { cause: error });
    }
    return new McpConnectionError(this.#config.id, messageOf(error), { cause: error });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function isDisconnectError(error: unknown): boolean {
  if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed) return true;
  const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE') return true;
  if (error instanceof TypeError) return /fetch failed|network|socket/i.test(error.message);
  return false;
}