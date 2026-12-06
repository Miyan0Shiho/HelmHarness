/**
 * Test-only in-memory MCP settings service used by the DSH UI acceptance.
 * It implements the frozen shared/mcp-contract.ts shapes and mirrors the
 * production semantics (trust bound to a fingerprint, secrets write-only,
 * status reads inert) without spawning processes. It is never imported by the
 * production plugin or by the server runtime.
 */
import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  MCP_CONTRACT_VERSION,
  type McpServerConfigView,
  type McpServerSessionStatus,
  type McpServersView,
  type McpSessionView,
  type McpTrustState,
} from '../shared/mcp-contract.ts'

interface FixtureStdio {
  type: 'stdio'
  command: string
  args: string[]
  cwd: string | null
  env: Record<string, string>
}
interface FixtureHttp {
  type: 'http'
  url: string
  headers: Record<string, string>
}
type FixtureTransport = FixtureStdio | FixtureHttp

interface FixtureServer {
  id: string
  label: string | null
  transport: FixtureTransport
  requestTimeoutMs: number
  toolTimeoutMs: number
  reconnect: boolean
  trusted: boolean
  trustedFingerprint: string | null
  createdAt: number
  updatedAt: number
  revision: number
}

interface FixtureStatus {
  state: McpServerSessionStatus['state']
  toolCount: number
  pendingToolUpdate: boolean
  serverName?: string
  serverVersion?: string
  error?: { code: 'MCP_CONNECT_FAILED'; message: string; retryable: true }
}

const MAX_BODY = 256 * 1024

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } })
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) { rejectBody(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text === '') { resolveBody({}); return }
      try { resolveBody(JSON.parse(text)) } catch { rejectBody(new Error('invalid JSON')) }
    })
    req.on('error', rejectBody)
  })
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return '{' + Object.keys(object).sort().map(key => JSON.stringify(key) + ':' + stable(object[key])).join(',') + '}'
  }
  return JSON.stringify(value) ?? 'null'
}

function fingerprint(server: Omit<FixtureServer, 'id' | 'label' | 'trusted' | 'trustedFingerprint' | 'createdAt' | 'updatedAt' | 'revision'>): string {
  return 'sha256:' + createHash('sha256').update(stable({
    transport: server.transport, requestTimeoutMs: server.requestTimeoutMs,
    toolTimeoutMs: server.toolTimeoutMs, reconnect: server.reconnect,
  })).digest('hex')
}

function trustOf(server: FixtureServer): McpTrustState {
  const current = fingerprint(server)
  if (server.trusted && server.trustedFingerprint === current) return 'trusted'
  if (server.trustedFingerprint !== null && server.trustedFingerprint !== current) return 'stale'
  return 'untrusted'
}

function configView(server: FixtureServer): McpServerConfigView {
  const transport = server.transport.type === 'stdio'
    ? {
      type: 'stdio' as const,
      command: server.transport.command,
      args: [...server.transport.args],
      cwd: server.transport.cwd,
      envKeys: Object.keys(server.transport.env).sort(),
    }
    : {
      type: 'http' as const,
      url: server.transport.url,
      headerKeys: Object.keys(server.transport.headers).sort(),
    }
  return {
    id: server.id,
    label: server.label,
    transport,
    trust: trustOf(server),
    fingerprint: fingerprint(server),
    revision: server.revision,
    requestTimeoutMs: server.requestTimeoutMs,
    toolTimeoutMs: server.toolTimeoutMs,
    reconnect: server.reconnect,
    createdAt: server.createdAt,
    updatedAt: server.updatedAt,
  }
}

function buildTransport(input: unknown, existing?: FixtureTransport): FixtureTransport | undefined {
  const object = record(input)
  if (object === undefined) return undefined
  if (object['type'] === 'stdio') {
    const command = string(object['command'])
    if (command === undefined || command === '') return undefined
    const args = Array.isArray(object['args']) ? object['args'].filter((item): item is string => typeof item === 'string') : []
    const cwd = typeof object['cwd'] === 'string' && object['cwd'] !== '' ? object['cwd'] : null
    const env = existing?.type === 'stdio' ? { ...existing.env } : {}
    const clear = Array.isArray(object['clearEnv']) ? object['clearEnv'].filter((item): item is string => typeof item === 'string') : []
    for (const key of clear) delete env[key]
    const supplied = record(object['env'])
    if (supplied !== undefined) for (const [key, value] of Object.entries(supplied)) if (typeof value === 'string') env[key] = value
    return { type: 'stdio', command, args, cwd, env }
  }
  if (object['type'] === 'http') {
    const url = string(object['url'])
    if (url === undefined || url === '') return undefined
    const headers = existing?.type === 'http' ? { ...existing.headers } : {}
    const clear = Array.isArray(object['clearHeaders']) ? object['clearHeaders'].filter((item): item is string => typeof item === 'string') : []
    for (const key of clear) delete headers[key]
    const supplied = record(object['headers'])
    if (supplied !== undefined) for (const [key, value] of Object.entries(supplied)) if (typeof value === 'string') headers[key] = value
    return { type: 'http', url, headers }
  }
  return undefined
}

export interface McpRestFixture {
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>
  close(): void
}

export function createMcpRestFixture(): McpRestFixture {
  const servers = new Map<string, FixtureServer>()
  const statuses = new Map<string, Map<string, FixtureStatus>>()
  let clock = Date.now()

  const touch = (): number => { clock += 1; return clock }

  function statusMap(sessionId: string): Map<string, FixtureStatus> {
    let map = statuses.get(sessionId)
    if (map === undefined) { map = new Map(); statuses.set(sessionId, map) }
    return map
  }

  function serversView(): McpServersView {
    return {
      contractVersion: MCP_CONTRACT_VERSION,
      revision: [...servers.values()].reduce((total, server) => total + server.revision, 0),
      servers: [...servers.values()].map(configView),
      updatedAt: touch(),
    }
  }

  function sessionView(sessionId: string): McpSessionView {
    const map = statusMap(sessionId)
    return {
      contractVersion: MCP_CONTRACT_VERSION,
      sessionId,
      servers: [...servers.values()].map(server => {
        const status = map.get(server.id) ?? { state: 'idle', toolCount: 0, pendingToolUpdate: false }
        return {
          config: configView(server),
          status: {
            state: status.state,
            toolCount: status.toolCount,
            pendingToolUpdate: status.pendingToolUpdate,
            ...(status.serverName === undefined ? {} : { serverName: status.serverName }),
            ...(status.serverVersion === undefined ? {} : { serverVersion: status.serverVersion }),
            ...(status.error === undefined ? {} : { error: status.error }),
          },
        }
      }),
      updatedAt: touch(),
    }
  }

  function create(body: Record<string, unknown>, res: ServerResponse): void {
    const id = string(body['id']) ?? ''
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(id) || servers.has(id)) {
      sendError(res, 400, 'MCP_INPUT_INVALID', 'id is invalid or already in use'); return
    }
    const transport = buildTransport(body['transport'])
    if (transport === undefined) { sendError(res, 400, 'MCP_INPUT_INVALID', 'transport is invalid'); return }
    const now = touch()
    const server: FixtureServer = {
      id,
      label: typeof body['label'] === 'string' ? body['label'] : null,
      transport,
      requestTimeoutMs: number(body['requestTimeoutMs']) ?? 30_000,
      toolTimeoutMs: number(body['toolTimeoutMs']) ?? 60_000,
      reconnect: body['reconnect'] !== false,
      trusted: false,
      trustedFingerprint: null,
      createdAt: now,
      updatedAt: now,
      revision: 1,
    }
    servers.set(id, server)
    sendJson(res, 201, serversView())
  }

  function update(id: string, body: Record<string, unknown>, res: ServerResponse): void {
    const server = servers.get(id)
    if (server === undefined) { sendError(res, 404, 'MCP_SERVER_NOT_FOUND', 'unknown server'); return }
    if (number(body['expectedRevision']) !== undefined && number(body['expectedRevision']) !== server.revision) {
      sendError(res, 409, 'MCP_CONFIG_CHANGED', 'revision changed'); return
    }
    const transport = buildTransport(body['transport'], server.transport)
    if (transport === undefined) { sendError(res, 400, 'MCP_INPUT_INVALID', 'transport is invalid'); return }
    const previous = fingerprint(server)
    const next = {
      ...server,
      label: typeof body['label'] === 'string' ? body['label'] : body['label'] === null ? null : server.label,
      transport,
      requestTimeoutMs: number(body['requestTimeoutMs']) ?? server.requestTimeoutMs,
      toolTimeoutMs: number(body['toolTimeoutMs']) ?? server.toolTimeoutMs,
      reconnect: typeof body['reconnect'] === 'boolean' ? body['reconnect'] : server.reconnect,
      updatedAt: touch(),
      revision: server.revision + 1,
    }
    const current = fingerprint(next)
    servers.set(id, current === previous ? next : {
      ...next, trusted: false, trustedFingerprint: previous,
    })
    sendJson(res, 200, serversView())
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const method = req.method ?? 'GET'

    if (path === '/api/mcp/servers') {
      if (method === 'GET') { sendJson(res, 200, serversView()); return true }
      if (method !== 'POST') { sendError(res, 405, 'method-not-allowed', 'GET or POST required'); return true }
      let body: unknown
      try { body = await readBody(req) } catch { sendError(res, 400, 'MCP_INPUT_INVALID', 'invalid JSON'); return true }
      create(record(body) ?? {}, res)
      return true
    }

    const serverMatch = /^\/api\/mcp\/servers\/([^/]+)(?:\/(trust))?$/u.exec(path)
    if (serverMatch !== null) {
      const id = decodeURIComponent(serverMatch[1] ?? '')
      const action = serverMatch[2]
      if (action === 'trust' && method === 'POST') {
        let body: unknown
        try { body = await readBody(req) } catch { sendError(res, 400, 'MCP_INPUT_INVALID', 'invalid JSON'); return true }
        const server = servers.get(id)
        if (server === undefined) { sendError(res, 404, 'MCP_SERVER_NOT_FOUND', 'unknown server'); return true }
        const trusted = record(body)?.['trusted'] === true
        const expected = string(record(body)?.['expectedFingerprint'])
        if (expected !== fingerprint(server)) { sendError(res, 409, 'MCP_CONFIG_CHANGED', 'fingerprint changed'); return true }
        servers.set(id, { ...server, trusted, trustedFingerprint: trusted ? expected : null, updatedAt: touch(), revision: server.revision + 1 })
        sendJson(res, 200, serversView())
        return true
      }
      if (method === 'PUT') {
        let body: unknown
        try { body = await readBody(req) } catch { sendError(res, 400, 'MCP_INPUT_INVALID', 'invalid JSON'); return true }
        update(id, record(body) ?? {}, res)
        return true
      }
      if (method === 'DELETE') {
        if (!servers.delete(id)) { sendError(res, 404, 'MCP_SERVER_NOT_FOUND', 'unknown server'); return true }
        for (const map of statuses.values()) map.delete(id)
        sendJson(res, 200, serversView())
        return true
      }
      sendError(res, 405, 'method-not-allowed', 'unsupported server method')
      return true
    }

    const sessionMatch = /^\/api\/sessions\/([^/]+)\/mcp(?:\/(?:(connect)|([^/]+)\/(connect|disconnect)))?$/u.exec(path)
    if (sessionMatch !== null) {
      const sessionId = decodeURIComponent(sessionMatch[1] ?? '')
      const connectAll = sessionMatch[2] === 'connect'
      const serverId = sessionMatch[3] === undefined ? undefined : decodeURIComponent(sessionMatch[3])
      const action = sessionMatch[4]
      if (method === 'GET') { sendJson(res, 200, sessionView(sessionId)); return true }
      if (method === 'POST' && (connectAll || action === 'connect')) {
        const targets = connectAll ? [...servers.keys()] : serverId === undefined ? [] : [serverId]
        for (const target of targets) {
          const server = servers.get(target)
          if (server === undefined) { sendError(res, 404, 'MCP_SERVER_NOT_FOUND', 'unknown server'); return true }
          if (trustOf(server) !== 'trusted') { sendError(res, 409, 'MCP_TRUST_REQUIRED', 'review and trust the current configuration first'); return true }
        }
        for (const target of targets) {
          const server = servers.get(target)!
          if (server.transport.type === 'stdio' && server.transport.command.includes('fail-connect')) {
            statusMap(sessionId).set(target, {
              state: 'failed', toolCount: 0, pendingToolUpdate: false,
              error: { code: 'MCP_CONNECT_FAILED', message: 'connect failed: fixture refusal', retryable: true },
            })
            sendError(res, 502, 'MCP_CONNECT_FAILED', 'connect failed: fixture refusal')
            return true
          }
          statusMap(sessionId).set(target, { state: 'ready', toolCount: 7, pendingToolUpdate: false, serverName: target, serverVersion: '1.0.0' })
        }
        sendJson(res, 200, sessionView(sessionId))
        return true
      }
      if (method === 'POST' && action === 'disconnect' && serverId !== undefined) {
        const map = statusMap(sessionId)
        if (!map.has(serverId)) { sendError(res, 409, 'MCP_NOT_CONNECTED', 'server is not connected'); return true }
        map.delete(serverId)
        sendJson(res, 200, sessionView(sessionId))
        return true
      }
      sendError(res, 405, 'method-not-allowed', 'unsupported session MCP method')
      return true
    }

    return false
  }

  return { handle, close(): void { servers.clear(); statuses.clear() } }
}
