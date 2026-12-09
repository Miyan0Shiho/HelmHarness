import {
  desktopControlPath, desktopPermissionsPath, desktopRecoverPath, desktopSessionPath, desktopStatePath,
  isDesktopActionResponse, isDesktopManagerView, isDesktopPermissionsResponse, isDesktopSessionView,
  type DesktopActionResponse, type DesktopControlActionKind, type DesktopPermissionsView,
  type DesktopManagerView, type DesktopSessionView,
} from '../../shared/desktop-contract.ts'

export interface DesktopSnapshot {
  readonly manager: DesktopManagerView
  readonly session: DesktopSessionView
}

export class DesktopApiError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'DesktopApiError'
  }
}

async function request<T>(path: string, valid: (value: unknown) => value is T, init: RequestInit = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(path, { ...init, signal: init.signal ?? AbortSignal.timeout(35_000), credentials: 'same-origin',
      headers: { ...(init.body === undefined ? {} : { 'content-type': 'application/json' }) } })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new DesktopApiError('network', '无法连接本地服务。请求结果尚未确认，请重新读取状态。')
  }
  let value: unknown
  try { value = await response.json() }
  catch { throw new DesktopApiError('invalid_response', '桌面服务返回了无法解析的响应。') }
  if (isDesktopActionResponse(value) && !value.accepted) {
    throw new DesktopApiError(value.error.code, value.error.message)
  }
  if (!response.ok) throw new DesktopApiError('http_' + String(response.status), '桌面请求失败，请重新读取状态。')
  if (!valid(value)) throw new DesktopApiError('invalid_response', '桌面服务的响应不符合接口约定。')
  return value
}

export async function readDesktop(sessionId: string, signal: AbortSignal): Promise<DesktopSnapshot> {
  // Resolve the lazy session before the global snapshot so it is included in
  // the returned manager view. Neither endpoint connects the native helper.
  const session = await request(desktopSessionPath(sessionId), isDesktopSessionView, { signal })
  const manager = await request(desktopStatePath(), isDesktopManagerView, { signal })
  if (session.sessionId !== sessionId) throw new DesktopApiError('session_mismatch', '桌面状态来自其他会话。')
  return { manager, session }
}

export async function controlDesktop(sessionId: string, action: DesktopControlActionKind | 'recover'): Promise<DesktopSnapshot> {
  const requestId = crypto.randomUUID()
  const path = action === 'recover' ? desktopRecoverPath(sessionId) : desktopControlPath(sessionId)
  const response = await request(path, isDesktopActionResponse, { method: 'POST', body: JSON.stringify({ requestId,
    ...(action === 'recover' ? {} : { action }) }) })
  return acceptedSnapshot(response, requestId, sessionId)
}

function acceptedSnapshot(response: DesktopActionResponse, requestId: string, sessionId: string): DesktopSnapshot {
  if (!response.accepted) throw new DesktopApiError(response.error.code, response.error.message)
  if (response.requestId !== requestId || response.session.sessionId !== sessionId) {
    throw new DesktopApiError('request_mismatch', '桌面操作响应与当前请求不匹配，请重新读取状态。')
  }
  return { manager: response.view, session: response.session }
}

export async function probeDesktopPermissions(sessionId: string): Promise<DesktopPermissionsView> {
  const requestId = crypto.randomUUID()
  const response = await request(desktopPermissionsPath(sessionId), isDesktopPermissionsResponse,
    { method: 'POST', body: JSON.stringify({ requestId }) })
  if (!response.accepted) throw new DesktopApiError(response.error.code, response.error.message)
  if (response.requestId !== requestId) throw new DesktopApiError('request_mismatch', '权限响应与当前请求不匹配。')
  return response.permissions
}
