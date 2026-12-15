/**
 * Authoritative wire contract for HelmHarness MCP server settings.
 *
 * This module is dependency-free: no React, no Node built-ins, no Runtime
 * import. The service and the Web client both consume exactly these shapes;
 * fixtures may clone them but must not invent fields.
 *
 * Trust model
 * -----------
 * A saved configuration is not trusted by itself. `trust` becomes `trusted`
 * only after the user reviews that exact configuration fingerprint and calls
 * the trust endpoint. Any substantive change to the transport, environment,
 * headers or execution limits changes the fingerprint and turns the state into
 * `stale` until the user reviews it again. A `connect` request is refused
 * unless the current fingerprint is explicitly trusted.
 *
 * Secret model
 * ------------
 * Environment values and header values are write-only. Public views expose only
 * their names. An update that omits a key keeps the stored value; an explicit
 * `clearEnv` / `clearHeaders` entry removes it. There is no masked placeholder
 * that could overwrite a real value.
 *
 * Transport
 * ---------
 * GET    /api/mcp/servers                    -> McpServersView
 * POST   /api/mcp/servers                    -> McpServersView (201)
 * PUT    /api/mcp/servers/:id                -> McpServersView
 * DELETE /api/mcp/servers/:id                -> McpServersView
 * POST   /api/mcp/servers/:id/trust          -> McpServersView
 * GET    /api/sessions/:id/mcp               -> McpSessionView
 * POST   /api/sessions/:id/mcp/connect       -> McpSessionView (all trusted)
 * POST   /api/sessions/:id/mcp/:serverId/connect    -> McpSessionView
 * POST   /api/sessions/:id/mcp/:serverId/disconnect -> McpSessionView
 *
 * Reads never discover tools, spawn a process or open a network connection.
 * Only an explicit connect does. A new tool catalog is published to the model
 * at an explicit turn boundary, never by a status read.
 */

export const MCP_CONTRACT_VERSION = 'mcp-settings/v1' as const

export type McpTransportType = 'stdio' | 'http'

/** `stale` means the stored trust was granted for an older fingerprint. */
export type McpTrustState = 'untrusted' | 'trusted' | 'stale'

export type McpConnectionState =
  | 'idle'
  | 'connecting'
  | 'ready'
  | 'disconnected'
  | 'closing'
  | 'closed'
  | 'failed'

/** Stable error codes; messages are user-facing but never contain secrets. */
export type McpErrorCode =
  | 'MCP_INPUT_INVALID'
  | 'MCP_SESSION_NOT_FOUND'
  | 'MCP_SERVER_NOT_FOUND'
  | 'MCP_SESSION_BUSY'
  | 'MCP_TRUST_REQUIRED'
  | 'MCP_CONFIG_CHANGED'
  | 'MCP_NOT_CONNECTED'
  | 'MCP_CONNECT_FAILED'
  | 'MCP_DISCONNECT_FAILED'
  | 'MCP_CLOSED'
  | 'MCP_STORE_FAILED'
  | 'MCP_INTERNAL'

export interface McpError {
  readonly code: McpErrorCode
  readonly message: string
  readonly retryable?: boolean
}

export interface McpErrorBody {
  readonly error: McpError
}

/** Public stdio details. `envKeys` lists names; values are never returned. */
export interface McpStdioDetails {
  readonly type: 'stdio'
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string | null
  readonly envKeys: readonly string[]
}

/** Public HTTP details. `headerKeys` lists names; values are never returned. */
export interface McpHttpDetails {
  readonly type: 'http'
  readonly url: string
  readonly headerKeys: readonly string[]
}

export type McpTransportDetails = McpStdioDetails | McpHttpDetails

/** One saved server configuration without connection state. */
export interface McpServerConfigView {
  readonly id: string
  /** Display label; never part of the security fingerprint. */
  readonly label: string | null
  readonly transport: McpTransportDetails
  readonly trust: McpTrustState
  /** Exact configuration version the model/user must review. */
  readonly fingerprint: string
  /** Monotonic per-server revision, bumped by every saved change. */
  readonly revision: number
  readonly requestTimeoutMs: number
  readonly toolTimeoutMs: number
  readonly reconnect: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

/** Connection state for one server inside one Session. */
export interface McpServerSessionStatus {
  readonly state: McpConnectionState
  /** Published tool count at the last explicit turn boundary. */
  readonly toolCount: number
  /** A discovery result exists but no turn boundary has published it yet. */
  readonly pendingToolUpdate: boolean
  readonly serverName?: string
  readonly serverVersion?: string
  readonly error?: McpError
}

/** One configured server plus its state in the selected Session. */
export interface McpServerView {
  readonly config: McpServerConfigView
  readonly status: McpServerSessionStatus
}

/** Global configuration snapshot. */
export interface McpServersView {
  readonly contractVersion: typeof MCP_CONTRACT_VERSION
  /** Global store revision, bumped by any saved configuration change. */
  readonly revision: number
  readonly servers: readonly McpServerConfigView[]
  readonly updatedAt: number
}

/** One Session's view of all configured servers. */
export interface McpSessionView {
  readonly contractVersion: typeof MCP_CONTRACT_VERSION
  readonly sessionId: string
  readonly servers: readonly McpServerView[]
  readonly updatedAt: number
}

/** Values supplied by the user. Secrets are plain strings only on write. */
export interface McpStdioWriteTransport {
  readonly type: 'stdio'
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string | null
  /** New or replacement values. Omitted keys keep their stored value. */
  readonly env?: Readonly<Record<string, string>>
  /** Explicitly remove these stored variables. Never inferred from omissions. */
  readonly clearEnv?: readonly string[]
}

export interface McpHttpWriteTransport {
  readonly type: 'http'
  readonly url: string
  /** New or replacement values. Omitted keys keep their stored value. */
  readonly headers?: Readonly<Record<string, string>>
  /** Explicitly remove these stored headers. Never inferred from omissions. */
  readonly clearHeaders?: readonly string[]
}

export type McpWriteTransport = McpStdioWriteTransport | McpHttpWriteTransport

export interface McpServerWriteInput {
  readonly label?: string | null
  readonly transport: McpWriteTransport
  readonly requestTimeoutMs?: number
  readonly toolTimeoutMs?: number
  readonly reconnect?: boolean
}

export interface McpServerCreateInput extends McpServerWriteInput {
  readonly id: string
}

export interface McpServerUpdateInput extends McpServerWriteInput {
  /** Reject the write when the stored revision differs. Optional. */
  readonly expectedRevision?: number
}

/** Bind trust to one exact configuration fingerprint. */
export interface McpTrustInput {
  readonly trusted: boolean
  readonly expectedFingerprint: string
}

/** Global servers path. */
export function mcpServersPath(): string {
  return '/api/mcp/servers'
}

/** One saved configuration path. */
export function mcpServerPath(serverId: string): string {
  return mcpServersPath() + '/' + encodeURIComponent(serverId)
}

/** Trust endpoint path. */
export function mcpTrustPath(serverId: string): string {
  return mcpServerPath(serverId) + '/trust'
}

/** One Session's MCP state path. */
export function mcpSessionPath(sessionId: string): string {
  return '/api/sessions/' + encodeURIComponent(sessionId) + '/mcp'
}

/** Connect all trusted servers to one Session. */
export function mcpConnectAllPath(sessionId: string): string {
  return mcpSessionPath(sessionId) + '/connect'
}

/** Connect one server to one Session. */
export function mcpConnectPath(sessionId: string, serverId: string): string {
  return mcpSessionPath(sessionId) + '/' + encodeURIComponent(serverId) + '/connect'
}

/** Disconnect one server from one Session. */
export function mcpDisconnectPath(sessionId: string, serverId: string): string {
  return mcpSessionPath(sessionId) + '/' + encodeURIComponent(serverId) + '/disconnect'
}

const TRUST_STATES: readonly string[] = ['untrusted', 'trusted', 'stale']
const CONNECTION_STATES: readonly string[] = ['idle', 'connecting', 'ready', 'disconnected', 'closing', 'closed', 'failed']
const ERROR_CODES: readonly string[] = [
  'MCP_INPUT_INVALID', 'MCP_SESSION_NOT_FOUND', 'MCP_SERVER_NOT_FOUND', 'MCP_SESSION_BUSY',
  'MCP_TRUST_REQUIRED', 'MCP_CONFIG_CHANGED', 'MCP_NOT_CONNECTED', 'MCP_CONNECT_FAILED',
  'MCP_DISCONNECT_FAILED', 'MCP_CLOSED', 'MCP_STORE_FAILED', 'MCP_INTERNAL',
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/** Structural check for a stable error payload. */
export function isMcpError(value: unknown): value is McpError {
  return isRecord(value)
    && typeof value['code'] === 'string'
    && ERROR_CODES.includes(value['code'])
    && typeof value['message'] === 'string'
    && (value['retryable'] === undefined || typeof value['retryable'] === 'boolean')
}

/** Structural check for one saved configuration view. */
export function isMcpServerConfigView(value: unknown): value is McpServerConfigView {
  if (!isRecord(value)) return false
  if (typeof value['id'] !== 'string' || value['id'] === '') return false
  if (value['label'] !== null && typeof value['label'] !== 'string') return false
  if (!TRUST_STATES.includes(String(value['trust']))) return false
  if (typeof value['fingerprint'] !== 'string' || value['fingerprint'] === '') return false
  if (!isPositiveInteger(value['revision'])) return false
  if (!isPositiveInteger(value['requestTimeoutMs']) || !isPositiveInteger(value['toolTimeoutMs'])) return false
  if (typeof value['reconnect'] !== 'boolean') return false
  if (typeof value['createdAt'] !== 'number' || !Number.isFinite(value['createdAt'])) return false
  if (typeof value['updatedAt'] !== 'number' || !Number.isFinite(value['updatedAt'])) return false
  const transport = value['transport']
  if (!isRecord(transport)) return false
  if (transport['type'] === 'stdio') {
    return typeof transport['command'] === 'string'
      && isStringArray(transport['args'])
      && (transport['cwd'] === null || typeof transport['cwd'] === 'string')
      && isStringArray(transport['envKeys'])
  }
  if (transport['type'] === 'http') {
    return typeof transport['url'] === 'string'
      && isStringArray(transport['headerKeys'])
  }
  return false
}

/** Structural check for the global servers snapshot. */
export function isMcpServersView(value: unknown): value is McpServersView {
  return isRecord(value)
    && value['contractVersion'] === MCP_CONTRACT_VERSION
    && isNonNegativeInteger(value['revision'])
    && Array.isArray(value['servers'])
    && value['servers'].every(isMcpServerConfigView)
    && typeof value['updatedAt'] === 'number'
    && Number.isFinite(value['updatedAt'])
}

/** Structural check for one Session snapshot, including every connection status. */
export function isMcpSessionView(value: unknown): value is McpSessionView {
  if (!isRecord(value) || value['contractVersion'] !== MCP_CONTRACT_VERSION) return false
  if (typeof value['sessionId'] !== 'string' || value['sessionId'] === '') return false
  if (typeof value['updatedAt'] !== 'number' || !Number.isFinite(value['updatedAt'])) return false
  if (!Array.isArray(value['servers'])) return false
  return value['servers'].every(server => {
    if (!isRecord(server) || !isMcpServerConfigView(server['config'])) return false
    const status = server['status']
    if (!isRecord(status)) return false
    if (!CONNECTION_STATES.includes(String(status['state']))) return false
    if (!isNonNegativeInteger(status['toolCount'])) return false
    if (typeof status['pendingToolUpdate'] !== 'boolean') return false
    if (status['serverName'] !== undefined && typeof status['serverName'] !== 'string') return false
    if (status['serverVersion'] !== undefined && typeof status['serverVersion'] !== 'string') return false
    if (status['error'] !== undefined && !isMcpError(status['error'])) return false
    return true
  })
}
