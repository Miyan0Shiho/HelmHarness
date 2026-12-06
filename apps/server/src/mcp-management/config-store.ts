import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type {
  McpHttpWriteTransport, McpServerConfigView, McpServerCreateInput, McpServerUpdateInput,
  McpStdioWriteTransport, McpTransportDetails, McpTrustState,
} from '../../../web/shared/mcp-contract.ts';
import {
  MCP_DEFAULT_REQUEST_TIMEOUT_MS, MCP_DEFAULT_TOOL_TIMEOUT_MS,
  validateMcpServerConfigs, type McpServerConfig,
} from '../mcp/index.ts';
import { McpManagementError } from './errors.ts';

/** Persisted transport keeps values; public views never expose them. */
export interface StoredStdioTransport {
  readonly type: 'stdio';
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string | null;
  readonly env: Readonly<Record<string, string>>;
}

export interface StoredHttpTransport {
  readonly type: 'http';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export type StoredTransport = StoredStdioTransport | StoredHttpTransport;

export interface StoredMcpServer {
  readonly id: string;
  readonly label: string | null;
  readonly transport: StoredTransport;
  readonly requestTimeoutMs: number;
  readonly toolTimeoutMs: number;
  readonly reconnect: boolean;
  readonly trusted: boolean;
  /** Fingerprint the last explicit trust decision reviewed, or null. */
  readonly trustedFingerprint: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revision: number;
}

interface StoreFile {
  readonly version: 1;
  readonly revision: number;
  readonly servers: readonly StoredMcpServer[];
}

const EnvRecord = z.record(z.string(), z.string());
const TransportSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('stdio'),
    command: z.string(),
    args: z.array(z.string()),
    cwd: z.string().nullable(),
    env: EnvRecord,
  }).strict(),
  z.object({
    type: z.literal('http'),
    url: z.string(),
    headers: EnvRecord,
  }).strict(),
]);
const StoredServerSchema = z.object({
  id: z.string(),
  label: z.string().nullable(),
  transport: TransportSchema,
  requestTimeoutMs: z.number().int(),
  toolTimeoutMs: z.number().int(),
  reconnect: z.boolean(),
  trusted: z.boolean(),
  trustedFingerprint: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  revision: z.number().int().positive(),
}).strict();
const StoreFileSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  servers: z.array(StoredServerSchema),
}).strict();

/** Deterministic JSON so a fingerprint never depends on key insertion order. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).sort().map(key =>
      JSON.stringify(key) + ':' + stableStringify(record[key]),
    ).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Fingerprint the exact security-relevant configuration: transport, secret
 * values and execution limits. A label or display-only change does not alter
 * it. Trust is bound to this value.
 */
export function mcpConfigFingerprint(server: Pick<StoredMcpServer,
  'transport' | 'requestTimeoutMs' | 'toolTimeoutMs' | 'reconnect'>): string {
  const payload = {
    transport: server.transport.type === 'stdio'
      ? {
        type: 'stdio', command: server.transport.command, args: server.transport.args,
        cwd: server.transport.cwd, env: server.transport.env,
      }
      : { type: 'http', url: server.transport.url, headers: server.transport.headers },
    requestTimeoutMs: server.requestTimeoutMs,
    toolTimeoutMs: server.toolTimeoutMs,
    reconnect: server.reconnect,
  };
  return 'sha256:' + createHash('sha256').update(stableStringify(payload)).digest('hex');
}

/** `stale` means the user trusted an older version of this exact config. */
export function trustStateOf(server: StoredMcpServer): McpTrustState {
  if (server.trusted && server.trustedFingerprint === mcpConfigFingerprint(server)) return 'trusted';
  if (server.trustedFingerprint !== null && server.trustedFingerprint !== mcpConfigFingerprint(server)) return 'stale';
  return 'untrusted';
}

/** Canonical config passed to the existing MCP runtime registry. */
export function toMcpServerConfig(server: StoredMcpServer): McpServerConfig {
  const base = {
    id: server.id,
    trusted: trustStateOf(server) === 'trusted',
    requestTimeoutMs: server.requestTimeoutMs,
    toolTimeoutMs: server.toolTimeoutMs,
    reconnect: server.reconnect,
  };
  if (server.transport.type === 'stdio') {
    return {
      ...base,
      transport: {
        type: 'stdio',
        command: server.transport.command,
        args: [...server.transport.args],
        ...(server.transport.cwd === null ? {} : { cwd: server.transport.cwd }),
        env: { ...server.transport.env },
      },
    };
  }
  return {
    ...base,
    transport: { type: 'http', url: server.transport.url, headers: { ...server.transport.headers } },
  };
}

/** Canonical transport value; exported for tests that build a config by hand. */
export function toMcpTransport(transport: StoredTransport): McpServerConfig['transport'] {
  if (transport.type === 'stdio') {
    return {
      type: 'stdio',
      command: transport.command,
      args: [...transport.args],
      ...(transport.cwd === null ? {} : { cwd: transport.cwd }),
      env: { ...transport.env },
    };
  }
  return { type: 'http', url: transport.url, headers: { ...transport.headers } };
}

const SERVER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

function normalizeLabel(value: string | null | undefined, fallback: string | null): string | null {
  if (value === undefined) return fallback;
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length > 100) throw new McpManagementError('MCP_INPUT_INVALID', 'label exceeds 100 characters.');
  return trimmed === '' ? null : trimmed;
}

function sorted(record: Readonly<Record<string, string>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of Object.keys(record).sort()) result[key] = record[key]!;
  return result;
}

/** Merge secret values: omitted keys are preserved, explicit clears win. */
function mergeSecrets(
  existing: Readonly<Record<string, string>>,
  supplied: Readonly<Record<string, string>> | undefined,
  cleared: readonly string[] | undefined,
  kind: 'env' | 'headers',
): Readonly<Record<string, string>> {
  const result: Record<string, string> = { ...existing };
  if (supplied !== undefined) {
    for (const [key, value] of Object.entries(supplied)) result[key] = value;
  }
  // An explicit clear always wins over an omitted or supplied value.
  if (cleared !== undefined) {
    for (const key of cleared) delete result[key];
  }
  const names = kind === 'env' ? /^[A-Za-z_][A-Za-z0-9_]*$/ : /^[!#$%&'*+.^`|~0-9A-Za-z-]+$/;
  for (const key of Object.keys(result)) {
    if (!names.test(key)) throw new McpManagementError('MCP_INPUT_INVALID', kind + ' contains an invalid name.');
  }
  return Object.freeze(sorted(result));
}

function buildStdio(
  input: McpStdioWriteTransport, existing: StoredStdioTransport | undefined,
): StoredStdioTransport {
  const args = input.args === undefined ? [...(existing?.args ?? [])] : [...input.args];
  const cwd = input.cwd === undefined ? existing?.cwd ?? null : input.cwd;
  return {
    type: 'stdio',
    command: input.command,
    args,
    cwd,
    env: mergeSecrets(existing?.env ?? {}, input.env, input.clearEnv, 'env'),
  };
}

function buildHttp(
  input: McpHttpWriteTransport, existing: StoredHttpTransport | undefined,
): StoredHttpTransport {
  return {
    type: 'http',
    url: input.url,
    headers: mergeSecrets(existing?.headers ?? {}, input.headers, input.clearHeaders, 'headers'),
  };
}

function buildTransport(
  input: McpServerCreateInput['transport'], existing: StoredTransport | undefined,
): StoredTransport {
  if (input.type === 'stdio') {
    return buildStdio(input, existing?.type === 'stdio' ? existing : undefined);
  }
  return buildHttp(input, existing?.type === 'http' ? existing : undefined);
}

function validate(server: Omit<StoredMcpServer, 'trusted' | 'trustedFingerprint' | 'createdAt' | 'updatedAt' | 'revision' | 'label'> & {
  readonly trusted?: boolean; readonly label?: string | null;
}): void {
  const base = {
    id: server.id,
    trusted: server.trusted ?? false,
    requestTimeoutMs: server.requestTimeoutMs,
    toolTimeoutMs: server.toolTimeoutMs,
    reconnect: server.reconnect,
  };
  const candidate: McpServerConfig = server.transport.type === 'stdio'
    ? {
      ...base,
      transport: {
        type: 'stdio',
        command: server.transport.command,
        args: [...server.transport.args],
        ...(server.transport.cwd === null ? {} : { cwd: server.transport.cwd }),
        env: { ...server.transport.env },
      },
    }
    : {
      ...base,
      transport: { type: 'http', url: server.transport.url, headers: { ...server.transport.headers } },
    };
  validateMcpServerConfigs([candidate]);
}

function defaultPath(dataDir: string): string {
  return join(dataDir, 'mcp-servers-v1.json');
}

/**
 * Local 0600 configuration store. Construction only reads a local file; it
 * never starts a process or opens a network connection. Writes are atomic and
 * always re-tightened to 0600.
 */
export class McpConfigStore {
  readonly #path: string;
  readonly #now: () => number;
  #state: StoreFile = { version: 1, revision: 0, servers: [] };

  constructor(options: { readonly dataDir: string; readonly path?: string; readonly now?: () => number }) {
    this.#path = options.path ?? defaultPath(options.dataDir);
    this.#now = options.now ?? (() => Date.now());
    this.#load();
  }

  get path(): string {
    return this.#path;
  }

  get revision(): number {
    return this.#state.revision;
  }

  list(): readonly StoredMcpServer[] {
    return this.#state.servers;
  }

  get(id: string): StoredMcpServer | undefined {
    return this.#state.servers.find(server => server.id === id);
  }

  /** Content signature used to decide whether a live registry must be rebuilt. */
  signature(): string {
    return stableStringify(this.#state.servers.map(server => [
      server.id, mcpConfigFingerprint(server), trustStateOf(server),
    ]).sort((left, right) => String(left[0]).localeCompare(String(right[0]))));
  }

  create(input: McpServerCreateInput): StoredMcpServer {
    if (typeof input.id !== 'string' || !SERVER_ID.test(input.id)) {
      throw new McpManagementError('MCP_INPUT_INVALID', 'id must match ' + SERVER_ID.source + '.');
    }
    if (this.get(input.id) !== undefined) {
      throw new McpManagementError('MCP_INPUT_INVALID', 'MCP server "' + input.id + '" already exists.');
    }
    const transport = buildTransport(input.transport, undefined);
    const now = this.#now();
    const draft = {
      id: input.id,
      label: normalizeLabel(input.label, null),
      transport,
      requestTimeoutMs: input.requestTimeoutMs ?? MCP_DEFAULT_REQUEST_TIMEOUT_MS,
      toolTimeoutMs: input.toolTimeoutMs ?? MCP_DEFAULT_TOOL_TIMEOUT_MS,
      reconnect: input.reconnect ?? true,
      trusted: false,
      trustedFingerprint: null,
      createdAt: now,
      updatedAt: now,
      revision: 1,
    } as const;
    validate(draft);
    const server: StoredMcpServer = draft;
    this.#persist({ ...this.#state, revision: this.#state.revision + 1, servers: [...this.#state.servers, server] });
    return server;
  }

  update(id: string, input: McpServerUpdateInput): { readonly server: StoredMcpServer; readonly substantive: boolean } {
    const existing = this.get(id);
    if (existing === undefined) {
      throw new McpManagementError('MCP_SERVER_NOT_FOUND', 'MCP server "' + id + '" is not configured.');
    }
    if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
      throw new McpManagementError('MCP_CONFIG_CHANGED', 'The configuration changed elsewhere; reload before saving.');
    }
    const transport = buildTransport(input.transport, existing.transport);
    const previousFingerprint = mcpConfigFingerprint(existing);
    const draft = {
      id: existing.id,
      label: normalizeLabel(input.label, existing.label),
      transport,
      requestTimeoutMs: input.requestTimeoutMs ?? existing.requestTimeoutMs,
      toolTimeoutMs: input.toolTimeoutMs ?? existing.toolTimeoutMs,
      reconnect: input.reconnect ?? existing.reconnect,
      trusted: existing.trustedFingerprint === previousFingerprint ? existing.trusted : false,
      trustedFingerprint: existing.trustedFingerprint,
      createdAt: existing.createdAt,
      updatedAt: this.#now(),
      revision: existing.revision + 1,
    } as const;
    validate(draft);
    const nextFingerprint = mcpConfigFingerprint(draft);
    const substantive = nextFingerprint !== previousFingerprint;
    const server: StoredMcpServer = {
      ...draft,
      trusted: substantive ? false : draft.trusted,
      trustedFingerprint: substantive ? previousFingerprint : draft.trustedFingerprint,
    };
    this.#persist({
      ...this.#state,
      revision: this.#state.revision + 1,
      servers: this.#state.servers.map(item => item.id === id ? server : item),
    });
    return { server, substantive };
  }

  remove(id: string): StoredMcpServer {
    const existing = this.get(id);
    if (existing === undefined) {
      throw new McpManagementError('MCP_SERVER_NOT_FOUND', 'MCP server "' + id + '" is not configured.');
    }
    this.#persist({
      ...this.#state,
      revision: this.#state.revision + 1,
      servers: this.#state.servers.filter(server => server.id !== id),
    });
    return existing;
  }

  setTrust(id: string, trusted: boolean, expectedFingerprint: string): StoredMcpServer {
    const existing = this.get(id);
    if (existing === undefined) {
      throw new McpManagementError('MCP_SERVER_NOT_FOUND', 'MCP server "' + id + '" is not configured.');
    }
    const current = mcpConfigFingerprint(existing);
    if (expectedFingerprint !== current) {
      throw new McpManagementError('MCP_CONFIG_CHANGED', 'The configuration changed since it was reviewed; reload and review it again.');
    }
    const server: StoredMcpServer = {
      ...existing,
      trusted,
      trustedFingerprint: trusted ? current : null,
      updatedAt: this.#now(),
      revision: existing.revision + 1,
    };
    this.#persist({
      ...this.#state,
      revision: this.#state.revision + 1,
      servers: this.#state.servers.map(item => item.id === id ? server : item),
    });
    return server;
  }

  /** Public view: secret values are replaced by their names. */
  publicView(server: StoredMcpServer): McpServerConfigView {
    const fingerprint = mcpConfigFingerprint(server);
    const transport: McpTransportDetails = server.transport.type === 'stdio'
      ? {
        type: 'stdio',
        command: server.transport.command,
        args: [...server.transport.args],
        cwd: server.transport.cwd,
        envKeys: Object.keys(server.transport.env).sort(),
      }
      : {
        type: 'http',
        url: server.transport.url,
        headerKeys: Object.keys(server.transport.headers).sort(),
      };
    return {
      id: server.id,
      label: server.label,
      transport,
      trust: trustStateOf(server),
      fingerprint,
      revision: server.revision,
      requestTimeoutMs: server.requestTimeoutMs,
      toolTimeoutMs: server.toolTimeoutMs,
      reconnect: server.reconnect,
      createdAt: server.createdAt,
      updatedAt: server.updatedAt,
    };
  }

  #load(): void {
    if (!existsSync(this.#path)) return;
    try {
      const stat = statSync(this.#path);
      if ((stat.mode & 0o077) !== 0) chmodSync(this.#path, 0o600);
      const parsed = StoreFileSchema.parse(JSON.parse(readFileSync(this.#path, 'utf8')));
      for (const server of parsed.servers) validate(server);
      this.#state = parsed;
    } catch (error) {
      if (error instanceof McpManagementError) throw error;
      throw new McpManagementError('MCP_STORE_FAILED', 'Saved MCP configuration cannot be loaded.');
    }
  }

  #persist(next: StoreFile): void {
    const parsed = StoreFileSchema.parse(next);
    const directory = dirname(this.#path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, '.mcp-servers-' + randomUUID() + '.tmp');
    try {
      writeFileSync(temporary, JSON.stringify(parsed) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.#path);
      chmodSync(this.#path, 0o600);
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* The atomic rename may already have consumed it. */ }
      throw new McpManagementError('MCP_STORE_FAILED', 'MCP configuration could not be saved.');
    }
    this.#state = parsed;
  }
}
