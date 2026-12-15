import type { JsonObject } from '@helmharness/runtime';

/** Transport-specific settings. Both variants are inert until connect() is called. */
export interface McpStdioTransportConfig {
  readonly type: 'stdio';
  /** Executable to start. It is never run through a shell. */
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  /**
   * Only these variables are passed to the child process; PATH is added
   * automatically. The parent process environment is never inherited.
   */
  readonly env?: Readonly<Record<string, string>>;
}

export interface McpHttpTransportConfig {
  readonly type: 'http';
  /** Streamable HTTP endpoint. Must be an http(s) URL without embedded credentials. */
  readonly url: string;
  /** Headers (including credentials) sent only to the configured URL origin. */
  readonly headers?: Readonly<Record<string, string>>;
}

interface McpServerConfigBase {
  /** Stable identifier used in tool names: mcp__<id>__<tool>. */
  readonly id: string;
  /**
   * Explicit user trust decision. A config read from a project file is not
   * trusted by itself; someone must set this to true after reviewing it.
   * connect() refuses every untrusted config, and no process is spawned.
   */
  readonly trusted: boolean;
  /** Timeout for initialize/list/read/prompt requests. Default 30s. */
  readonly requestTimeoutMs?: number;
  /** Timeout for a tool call. Default 60s. */
  readonly toolTimeoutMs?: number;
  /** Reconnect lazily before a later operation after an unexpected disconnect. Default true. */
  readonly reconnect?: boolean;
}

export interface McpStdioServerConfig extends McpServerConfigBase {
  readonly transport: McpStdioTransportConfig;
}

export interface McpHttpServerConfig extends McpServerConfigBase {
  readonly transport: McpHttpTransportConfig;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export const MCP_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const MCP_DEFAULT_TOOL_TIMEOUT_MS = 60_000;
export const MCP_MAX_TIMEOUT_MS = 600_000;
export const MCP_MAX_SERVERS = 32;
const SERVER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class McpConfigError extends Error {
  readonly field: string;

  constructor(message: string, field = 'config') {
    super(message);
    this.name = 'McpConfigError';
    this.field = field;
  }
}

export class McpTrustError extends Error {
  readonly serverId: string;

  constructor(serverId: string) {
    super(`MCP server "${serverId}" is not explicitly trusted; no process or request was started.`);
    this.name = 'McpTrustError';
    this.serverId = serverId;
  }
}

function fail(message: string, field: string): never {
  throw new McpConfigError(message, field);
}

function validateString(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0) fail(field + ' must be a non-empty string.', field);
  if (value.length > max) fail(field + ' exceeds ' + max + ' characters.', field);
  if (value.includes('\0')) fail(field + ' must not contain NUL.', field);
  return value;
}

function validateTimeout(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 100 || value > MCP_MAX_TIMEOUT_MS) {
    fail(field + ' must be an integer between 100 and ' + MCP_MAX_TIMEOUT_MS + '.', field);
  }
  return value;
}

function validateHeaderRecord(value: unknown, field: string): Readonly<Record<string, string>> {
  if (value === undefined) return Object.freeze({});
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(field + ' must be an object.', field);
  const result: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value as Record<string, unknown>)) {
    if (!HEADER_NAME.test(name)) fail(field + ' contains an invalid header name.', field);
    if (typeof headerValue !== 'string') fail(field + '.' + name + ' must be a string.', field);
    if (/[\r\n\0]/.test(headerValue)) fail(field + '.' + name + ' contains an invalid character.', field);
    if (headerValue.length > 8192) fail(field + '.' + name + ' is too long.', field);
    result[name] = headerValue;
  }
  return Object.freeze(result);
}

function validateEnvRecord(value: unknown, field: string): Readonly<Record<string, string>> {
  if (value === undefined) return Object.freeze({});
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(field + ' must be an object.', field);
  const result: Record<string, string> = {};
  for (const [name, envValue] of Object.entries(value as Record<string, unknown>)) {
    if (!ENV_NAME.test(name)) fail(field + ' contains an invalid variable name.', field);
    if (typeof envValue !== 'string') fail(field + '.' + name + ' must be a string.', field);
    if (envValue.includes('\0')) fail(field + '.' + name + ' contains NUL.', field);
    result[name] = envValue;
  }
  return Object.freeze(result);
}

export function validateMcpServerConfigs(configs: readonly McpServerConfig[]): void {
  if (!Array.isArray(configs)) fail('MCP server configs must be an array.', 'configs');
  if (configs.length > MCP_MAX_SERVERS) fail('At most ' + MCP_MAX_SERVERS + ' MCP servers may be configured.', 'configs');
  const seen = new Set<string>();
  configs.forEach((config, index) => {
    const prefix = 'configs[' + index + ']';
    if (typeof config !== 'object' || config === null) fail(prefix + ' must be an object.', prefix);
    if (typeof config.id !== 'string' || !SERVER_ID.test(config.id)) {
      fail(prefix + '.id must match ' + SERVER_ID.source + '.', prefix + '.id');
    }
    if (seen.has(config.id)) fail('Duplicate MCP server id "' + config.id + '".', prefix + '.id');
    seen.add(config.id);
    if (typeof config.trusted !== 'boolean') fail(prefix + '.trusted must be an explicit boolean.', prefix + '.trusted');
    validateTimeout(config.requestTimeoutMs, prefix + '.requestTimeoutMs', MCP_DEFAULT_REQUEST_TIMEOUT_MS);
    validateTimeout(config.toolTimeoutMs, prefix + '.toolTimeoutMs', MCP_DEFAULT_TOOL_TIMEOUT_MS);
    if (config.reconnect !== undefined && typeof config.reconnect !== 'boolean') {
      fail(prefix + '.reconnect must be a boolean.', prefix + '.reconnect');
    }
    const transport = config.transport as unknown;
    if (typeof transport !== 'object' || transport === null) fail(prefix + '.transport must be an object.', prefix + '.transport');
    const type = (transport as { type?: unknown }).type;
    if (type === 'stdio') {
      const stdio = transport as McpStdioTransportConfig;
      validateString(stdio.command, prefix + '.transport.command', 4096);
      if (stdio.args !== undefined) {
        if (!Array.isArray(stdio.args)) fail(prefix + '.transport.args must be an array.', prefix + '.transport.args');
        if (stdio.args.length > 256) fail(prefix + '.transport.args has too many entries.', prefix + '.transport.args');
        stdio.args.forEach((arg, argIndex) => {
          if (typeof arg !== 'string' || arg.length > 32768 || arg.includes('\0')) {
            fail(prefix + '.transport.args[' + argIndex + '] is invalid.', prefix + '.transport.args');
          }
        });
      }
      if (stdio.cwd !== undefined) validateString(stdio.cwd, prefix + '.transport.cwd', 4096);
      validateEnvRecord(stdio.env, prefix + '.transport.env');
    } else if (type === 'http') {
      const http = transport as McpHttpTransportConfig;
      let url: URL;
      try {
        url = new URL(String(http.url));
      } catch {
        fail(prefix + '.transport.url must be an absolute URL.', prefix + '.transport.url');
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        fail(prefix + '.transport.url must use http or https.', prefix + '.transport.url');
      }
      if (url.username !== '' || url.password !== '') {
        fail(prefix + '.transport.url must not embed credentials.', prefix + '.transport.url');
      }
      validateHeaderRecord(http.headers, prefix + '.transport.headers');
    } else {
      fail(prefix + '.transport.type must be "stdio" or "http".', prefix + '.transport.type');
    }
  });
}

const SAFE_STDIO_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
] as const;

/** Safe runtime variables (PATH/HOME/TMPDIR/LANG/TLS/XDG) are preserved; secrets and provider keys are never inherited. */
export function stdioEnvironment(explicit: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const key of SAFE_STDIO_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined && value !== '') environment[key] = value;
  }
  if (explicit !== undefined) Object.assign(environment, explicit);
  return environment;
}

export interface McpServerMetadata {
  readonly id: string;
  readonly transport: 'stdio' | 'http';
  readonly trusted: boolean;
  readonly toolPrefix: string;
  /** HTTP origin only. Path, query, userinfo, headers and env are never exposed. */
  readonly endpointOrigin?: string;
}

export function mcpServerMetadata(config: McpServerConfig): McpServerMetadata {
  const base = {
    id: config.id,
    transport: config.transport.type,
    trusted: config.trusted,
    toolPrefix: 'mcp__' + config.id + '__',
  } as const;
  if (config.transport.type === 'http') {
    return { ...base, endpointOrigin: new URL(config.transport.url).origin };
  }
  return base;
}

/** Structural copy used when surfacing JSON Schema to the runtime. */
export function cloneJsonObject(value: unknown, fallback: JsonObject): JsonObject {
  if (value === undefined) return fallback;
  try {
    const parsed: unknown = JSON.parse(JSON.stringify(value));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return fallback;
    return parsed as JsonObject;
  } catch {
    return fallback;
  }
}