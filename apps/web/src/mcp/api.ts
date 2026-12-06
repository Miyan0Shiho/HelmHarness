/**
 * REST client for the frozen MCP settings contract. Responses are checked by
 * the dependency-free structural validators in shared/mcp-contract.ts.
 */
import {
  isMcpError,
  isMcpServersView,
  isMcpSessionView,
  mcpConnectPath,
  mcpDisconnectPath,
  mcpServerPath,
  mcpServersPath,
  mcpSessionPath,
  mcpTrustPath,
  type McpServerCreateInput,
  type McpServerUpdateInput,
  type McpServersView,
  type McpSessionView,
  type McpTrustInput,
} from '../../shared/mcp-contract.ts'

export class McpApiError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'McpApiError'
    this.code = code
    this.status = status
  }
}

export interface SessionSummary {
  readonly sessionId: string
  readonly cwd: string
  readonly title: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sessionSummary(value: unknown): SessionSummary | undefined {
  if (!isRecord(value) || typeof value['sessionId'] !== 'string') return undefined
  return {
    sessionId: value['sessionId'],
    cwd: typeof value['cwd'] === 'string' ? value['cwd'] : '',
    title: typeof value['title'] === 'string' ? value['title'] : null,
  }
}

async function request<T>(
  path: string,
  validate: (value: unknown) => value is T,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init?.headers,
    },
    credentials: 'same-origin',
  })
  const text = await response.text()
  let body: unknown
  try {
    body = text === '' ? null : JSON.parse(text)
  } catch {
    throw new McpApiError('invalid-json', '服务返回了无法解析的响应', response.status)
  }
  if (!response.ok) {
    if (isRecord(body) && isMcpError(body['error'])) {
      throw new McpApiError(body['error'].code, body['error'].message, response.status)
    }
    throw new McpApiError('http-' + String(response.status), 'MCP 设置请求失败', response.status)
  }
  if (!validate(body)) throw new McpApiError('invalid-response', '服务返回的 MCP 数据不符合契约', response.status)
  return body
}

export function getMcpServers(signal?: AbortSignal): Promise<McpServersView> {
  return request(mcpServersPath(), isMcpServersView, { signal })
}

export function createMcpServer(input: McpServerCreateInput): Promise<McpServersView> {
  return request(mcpServersPath(), isMcpServersView, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function updateMcpServer(serverId: string, input: McpServerUpdateInput): Promise<McpServersView> {
  return request(mcpServerPath(serverId), isMcpServersView, {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export function deleteMcpServer(serverId: string): Promise<McpServersView> {
  return request(mcpServerPath(serverId), isMcpServersView, { method: 'DELETE' })
}

export function trustMcpServer(serverId: string, input: McpTrustInput): Promise<McpServersView> {
  return request(mcpTrustPath(serverId), isMcpServersView, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function getSessionMcp(sessionId: string, signal?: AbortSignal): Promise<McpSessionView> {
  return request(mcpSessionPath(sessionId), isMcpSessionView, { signal })
}

export function connectMcpServer(sessionId: string, serverId: string): Promise<McpSessionView> {
  return request(mcpConnectPath(sessionId, serverId), isMcpSessionView, {
    method: 'POST',
    body: '{}',
  })
}

export function disconnectMcpServer(sessionId: string, serverId: string): Promise<McpSessionView> {
  return request(mcpDisconnectPath(sessionId, serverId), isMcpSessionView, {
    method: 'POST',
    body: '{}',
  })
}

export async function listSessions(signal?: AbortSignal): Promise<SessionSummary[]> {
  const response = await fetch('/api/sessions', { signal, credentials: 'same-origin' })
  if (!response.ok) throw new McpApiError('sessions-unavailable', '无法读取会话列表', response.status)
  const body: unknown = await response.json()
  if (!Array.isArray(body)) throw new McpApiError('invalid-response', '会话列表格式不正确', response.status)
  const result: SessionSummary[] = []
  for (const item of body) {
    const summary = sessionSummary(item)
    if (summary !== undefined) result.push(summary)
  }
  return result
}

export function describeMcpError(error: unknown): string {
  if (error instanceof McpApiError) return error.message + '（' + error.code + '）'
  return error instanceof Error ? error.message : String(error)
}
