import type {
  JsonObject, PreparedToolCall, ToolCall, ToolDefinition, ToolExecutionContext, ToolRegistry, ToolResult,
} from '@helmharness/runtime';
import type {
  McpError, McpServerCreateInput, McpServerSessionStatus, McpServerUpdateInput,
  McpServerView, McpServersView, McpSessionView,
} from '@helmharness/contracts';
import { MCP_CONTRACT_VERSION } from '@helmharness/contracts';
import {
  McpToolRegistry, createMcpModelToolRegistry,
  type McpRegistryOptions,
} from '../mcp/index.ts';
import {
  McpConfigStore, mcpConfigFingerprint, toMcpServerConfig, trustStateOf,
} from './config-store.ts';
import { McpManagementError, asManagementError } from './errors.ts';

export interface McpManagementOptions {
  readonly store: McpConfigStore;
  /**
   * Host adapter proving the Session has no active run, compaction or pending
   * prepare. Main must pass this so a settings/connect/disconnect operation can
   * never replace an in-flight schema or prepared binding. Omitted means "idle"
   * and is intended only for isolated tests and fixtures.
   */
  readonly isSessionIdle?: (sessionId: string) => boolean | Promise<boolean>;
  /** Optional Session existence check used by the HTTP adapter. */
  readonly sessionExists?: (sessionId: string) => boolean | Promise<boolean>;
  readonly registryOptions?: McpRegistryOptions;
  readonly now?: () => number;
  /** Notified after any state-changing management operation. */
  readonly onChange?: (event: { readonly kind: 'servers' | 'session'; readonly sessionId?: string }) => void;
}

/** Stable wrapper handed to Runtime; the inner canonical registry may change at idle boundaries. */
class SessionTools implements ToolRegistry {
  readonly #slot: { current: ToolRegistry };

  constructor(slot: { current: ToolRegistry }) {
    this.#slot = slot;
  }

  list(): readonly ToolDefinition[] {
    return this.#slot.current.list();
  }

  async prepare(call: ToolCall, input: JsonObject): Promise<PreparedToolCall> {
    return this.#slot.current.prepare(call, input);
  }

  async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    return this.#slot.current.execute(prepared, context);
  }
}

interface SessionState {
  readonly sessionId: string;
  registry: McpToolRegistry;
  tools: ToolRegistry;
  readonly slot: { current: ToolRegistry };
  signature: string;
  readonly errors: Map<string, McpError>;
  updatedAt: number;
}

// Redact every non-empty secret, even a short one; a diagnostic must not leak it.
const SECRET_MIN_REDACT = 1;

/**
 * Per-Session MCP lifecycle owner.
 *
 * Construction, toolsForSession(), sessionView(), serversView() and the tool
 * wrapper's list()/prepare() are inert: they never spawn a process or send a
 * request. Only connect() starts a server. beginTurn() explicitly discovers a
 * catalog; publishReadyTurn() synchronously adopts an already complete staged
 * catalog at the accepted run boundary. Status reads do neither.
 */
export class McpManagement {
  readonly #store: McpConfigStore;
  readonly #isSessionIdle: ((sessionId: string) => boolean | Promise<boolean>) | undefined;
  readonly #sessionExists: ((sessionId: string) => boolean | Promise<boolean>) | undefined;
  readonly #registryOptions: McpRegistryOptions;
  readonly #now: () => number;
  readonly #onChange: McpManagementOptions['onChange'];
  readonly #sessions = new Map<string, SessionState>();
  #closed = false;

  constructor(options: McpManagementOptions) {
    this.#store = options.store;
    this.#isSessionIdle = options.isSessionIdle;
    this.#sessionExists = options.sessionExists;
    this.#registryOptions = options.registryOptions ?? {};
    this.#now = options.now ?? (() => Date.now());
    this.#onChange = options.onChange;
  }

  get store(): McpConfigStore {
    return this.#store;
  }

  /** Stable ToolRegistry for one Session. Construction is inert. */
  toolsForSession(sessionId: string): ToolRegistry {
    this.#assertOpen();
    return this.#state(sessionId).tools;
  }

  /** Global configuration snapshot. Performs no connection or discovery work. */
  serversView(): McpServersView {
    this.#assertOpen();
    return {
      contractVersion: MCP_CONTRACT_VERSION,
      revision: this.#store.revision,
      servers: this.#store.list().map(server => this.#store.publicView(server)),
      updatedAt: this.#now(),
    };
  }

  /** One Session's configuration + connection status. Read-only. */
  async sessionView(sessionId: string): Promise<McpSessionView> {
    this.#assertOpen();
    await this.#assertSession(sessionId);
    const state = this.#state(sessionId);
    return this.#view(sessionId, state);
  }

  async createServer(input: McpServerCreateInput): Promise<McpServersView> {
    this.#assertOpen();
    await this.#assertAllAttachedIdle();
    const server = this.#store.create(input);
    for (const state of this.#sessions.values()) {
      state.registry.addServer(toMcpServerConfig(server));
      state.signature = this.#store.signature();
      state.updatedAt = this.#now();
    }
    this.#notify('servers');
    return this.serversView();
  }

  async updateServer(serverId: string, input: McpServerUpdateInput): Promise<McpServersView> {
    this.#assertOpen();
    await this.#assertAllAttachedIdle();
    const { server, substantive } = this.#store.update(serverId, input);
    if (substantive) {
      for (const state of this.#sessions.values()) {
        try {
          await state.registry.replaceServer(toMcpServerConfig(server));
          state.errors.delete(serverId);
        } catch (error) {
          const mapped = asManagementError(error, 'MCP_DISCONNECT_FAILED');
          state.errors.set(serverId, mapped.toWire());
          this.#notify('session', state.sessionId);
          throw mapped;
        }
        state.signature = this.#store.signature();
        state.updatedAt = this.#now();
      }
    } else {
      for (const state of this.#sessions.values()) state.signature = this.#store.signature();
    }
    this.#notify('servers');
    return this.serversView();
  }

  async removeServer(serverId: string): Promise<McpServersView> {
    this.#assertOpen();
    await this.#assertAllAttachedIdle();
    this.#store.remove(serverId);
    for (const state of this.#sessions.values()) {
      try {
        await state.registry.removeServer(serverId);
        state.errors.delete(serverId);
        state.signature = this.#store.signature();
      } catch (error) {
        const mapped = asManagementError(error, 'MCP_DISCONNECT_FAILED');
        state.errors.set(serverId, mapped.toWire());
        this.#notify('session', state.sessionId);
        throw mapped;
      }
      state.updatedAt = this.#now();
    }
    this.#notify('servers');
    return this.serversView();
  }

  async setTrust(serverId: string, trusted: boolean, expectedFingerprint: string): Promise<McpServersView> {
    this.#assertOpen();
    await this.#assertAllAttachedIdle();
    this.#store.setTrust(serverId, trusted, expectedFingerprint);
    for (const state of this.#sessions.values()) {
      try {
        await state.registry.setTrusted(serverId, trusted);
        state.errors.delete(serverId);
        state.signature = this.#store.signature();
      } catch (error) {
        const mapped = asManagementError(error, 'MCP_INTERNAL');
        state.errors.set(serverId, mapped.toWire());
        this.#notify('session', state.sessionId);
        throw mapped;
      }
      state.updatedAt = this.#now();
    }
    this.#notify('servers');
    return this.serversView();
  }

  /**
   * Explicitly connect one server, or every configured server when omitted.
   * Requires the exact reviewed fingerprint to be trusted. Never retries or
   * replays a tool call.
   */
  async connect(sessionId: string, serverId?: string): Promise<McpSessionView> {
    this.#assertOpen();
    await this.#assertSession(sessionId);
    const state = this.#state(sessionId);
    await this.#sync(state);
    await this.#assertIdle(sessionId);
    const targets = serverId === undefined
      ? this.#store.list().filter(server => trustStateOf(server) === 'trusted').map(server => server.id)
      : [serverId];
    if (targets.length === 0) {
      if (serverId === undefined && this.#store.list().length > 0) {
        throw new McpManagementError(
          'MCP_TRUST_REQUIRED',
          'No trusted MCP servers are configured. Review and trust at least one server before connecting.',
        );
      }
      return this.#view(sessionId, state);
    }
    const failures: string[] = [];
    for (const id of targets) {
      const server = this.#store.get(id);
      if (server === undefined) {
        throw new McpManagementError('MCP_SERVER_NOT_FOUND', 'MCP server "' + id + '" is not configured.');
      }
      const trust = trustStateOf(server);
      if (trust !== 'trusted') {
        throw new McpManagementError(
          'MCP_TRUST_REQUIRED',
          'Review and trust configuration ' + mcpConfigFingerprint(server) + ' before connecting "' + id + '".',
        );
      }
      try {
        await state.registry.connect(id);
        state.errors.delete(id);
      } catch (error) {
        const mapped = asManagementError(error, 'MCP_CONNECT_FAILED');
        const wire: McpError = {
          code: mapped.code,
          message: this.#redact(mapped.message),
          ...(mapped.retryable ? { retryable: true } : {}),
        };
        state.errors.set(id, wire);
        failures.push('"' + id + '": ' + wire.message);
      }
    }
    state.updatedAt = this.#now();
    this.#notify('session', sessionId);
    if (failures.length > 0) {
      throw new McpManagementError('MCP_CONNECT_FAILED', 'One or more MCP servers failed to connect: ' + failures.join('; '), { retryable: true });
    }
    return this.#view(sessionId, state);
  }

  /** Explicitly disconnect one server. Idle-gated; never replays anything. */
  async disconnect(sessionId: string, serverId: string): Promise<McpSessionView> {
    this.#assertOpen();
    await this.#assertSession(sessionId);
    const state = this.#state(sessionId);
    await this.#sync(state);
    await this.#assertIdle(sessionId);
    if (this.#store.get(serverId) === undefined) {
      throw new McpManagementError('MCP_SERVER_NOT_FOUND', 'MCP server "' + serverId + '" is not configured.');
    }
    const status = state.registry.status(serverId);
    if (!state.registry.canUseServer(serverId) && (status.state === 'idle' || status.state === 'closed')) {
      throw new McpManagementError('MCP_NOT_CONNECTED', 'MCP server "' + serverId + '" is not connected.');
    }
    try {
      await state.registry.disconnect(serverId);
      state.errors.delete(serverId);
    } catch (error) {
      const mapped = asManagementError(error, 'MCP_DISCONNECT_FAILED');
      state.errors.set(serverId, mapped.toWire());
      throw mapped;
    }
    state.updatedAt = this.#now();
    this.#notify('session', sessionId);
    return this.#view(sessionId, state);
  }

  /**
   * Explicit turn boundary. Starts one discovery pass for ready servers and
   * publishes a new model catalog only if it succeeds. Status reads never call
   * this.
   */
  async beginTurn(sessionId: string): Promise<void> {
    this.#assertOpen();
    await this.#assertSession(sessionId);
    const state = this.#state(sessionId);
    await this.#sync(state);
    await state.registry.beginTurn();
    state.errors.clear();
    state.updatedAt = this.#now();
    this.#notify('session', sessionId);
  }

  /**
   * Synchronous run-boundary publication for an already staged, complete
   * discovery snapshot. It performs no network request, starts no process and
   * never waits for discovery. Returns false when nothing complete is staged
   * or when discovery is in flight; the previous published catalog stays in
   * force and a later boundary can adopt the newer snapshot. Main calls this
   * inside the session lock after admitting a real new run.
   */
  publishReadyTurn(sessionId: string): boolean {
    this.#assertOpen();
    const state = this.#state(sessionId);
    const published = state.registry.publishReadyTools();
    if (published) {
      state.updatedAt = this.#now();
      this.#notify('session', sessionId);
    }
    return published;
  }

  /** Release one Session's connections and forget its wrapper state. */
  async closeSession(sessionId: string): Promise<void> {
    const state = this.#sessions.get(sessionId);
    if (state === undefined) return;
    this.#sessions.delete(sessionId);
    await state.registry.close();
  }

  /** Release every live connection. Read-only views fail afterwards. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const states = [...this.#sessions.values()];
    this.#sessions.clear();
    const results = await Promise.allSettled(states.map(state => state.registry.close()));
    if (results.some(result => result.status === 'rejected')) {
      throw new McpManagementError('MCP_INTERNAL', 'One or more MCP connections could not all be closed.');
    }
  }

  #state(sessionId: string): SessionState {
    const existing = this.#sessions.get(sessionId);
    if (existing !== undefined) return existing;
    const registry = this.#createRegistry();
    const tools = createMcpModelToolRegistry(registry);
    const state: SessionState = {
      sessionId,
      registry,
      tools,
      slot: { current: tools },
      signature: this.#store.signature(),
      errors: new Map(),
      updatedAt: this.#now(),
    };
    // The stable wrapper must follow replacements of the inner canonical registry.
    state.tools = new SessionTools(state.slot);
    this.#sessions.set(sessionId, state);
    return state;
  }

  #createRegistry(): McpToolRegistry {
    const configs = this.#store.list().map(server => toMcpServerConfig(server));
    return new McpToolRegistry(configs, this.#registryOptions);
  }

  async #sync(state: SessionState): Promise<void> {
    const signature = this.#store.signature();
    if (signature === state.signature) return;
    const next = this.#createRegistry();
    const nextTools = createMcpModelToolRegistry(next);
    const previous = state.registry;
    state.registry = next;
    state.slot.current = nextTools;
    state.signature = signature;
    state.errors.clear();
    state.updatedAt = this.#now();
    try {
      await previous.close();
    } catch (error) {
      throw asManagementError(error, 'MCP_DISCONNECT_FAILED');
    }
  }

  #view(sessionId: string, state: SessionState): McpSessionView {
    const statuses = new Map(state.registry.statuses().map(status => [status.id, status]));
    const servers: McpServerView[] = this.#store.list().map(server => {
      const status = statuses.get(server.id);
      const error = state.errors.get(server.id);
      const view: McpServerSessionStatus = {
        state: status?.state ?? 'idle',
        toolCount: status?.toolCount ?? 0,
        pendingToolUpdate: status?.pendingToolUpdate ?? false,
        ...(status?.serverName === undefined ? {} : { serverName: status.serverName }),
        ...(status?.serverVersion === undefined ? {} : { serverVersion: status.serverVersion }),
        ...(error === undefined ? {} : { error }),
      };
      return { config: this.#store.publicView(server), status: view };
    });
    return {
      contractVersion: MCP_CONTRACT_VERSION,
      sessionId,
      servers,
      updatedAt: state.updatedAt,
    };
  }

  async #assertSession(sessionId: string): Promise<void> {
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new McpManagementError('MCP_SESSION_NOT_FOUND', 'Session does not exist.');
    }
    if (this.#sessionExists === undefined) return;
    if (!(await this.#sessionExists(sessionId))) {
      throw new McpManagementError('MCP_SESSION_NOT_FOUND', 'Session does not exist.');
    }
  }

  async #assertIdle(sessionId: string): Promise<void> {
    if (this.#isSessionIdle === undefined) return;
    if (!(await this.#isSessionIdle(sessionId))) {
      throw new McpManagementError(
        'MCP_SESSION_BUSY',
        'The Session is running. Change MCP servers or connection state after it becomes idle.',
      );
    }
  }

  async #assertAllAttachedIdle(): Promise<void> {
    for (const sessionId of this.#sessions.keys()) await this.#assertIdle(sessionId);
  }

  #assertOpen(): void {
    if (!this.#closed) return;
    throw new McpManagementError('MCP_CLOSED', 'MCP management is closed.');
  }

  /** Remove every stored secret value from a diagnostic message. */
  #redact(message: string): string {
    if (message === '') return message;
    let output = message;
    for (const server of this.#store.list()) {
      const values = server.transport.type === 'stdio'
        ? Object.values(server.transport.env)
        : Object.values(server.transport.headers);
      for (const value of values) {
        if (value.length < SECRET_MIN_REDACT) continue;
        output = output.split(value).join('[redacted]');
      }
    }
    return output;
  }

  #notify(kind: 'servers' | 'session', sessionId?: string): void {
    try {
      this.#onChange?.(sessionId === undefined ? { kind } : { kind, sessionId });
    } catch { /* A disconnected view cannot fail a lifecycle operation. */ }
  }
}
