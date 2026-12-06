/**
 * Typed HTTP client for the browser panel contract.
 *
 * The module holds no React state and never retries: callers decide when a
 * failed action should be attempted again.
 */
import {
  browserActionsPath,
  browserStatePath,
  isBrowserError,
  isBrowserView,
  type BrowserAction,
  type BrowserActionResponse,
  type BrowserError,
  type BrowserView,
} from '../../shared/browser-contract.ts'

/** A settled transport or contract failure. */
export class BrowserRequestError extends Error {
  readonly status: number
  readonly browserError: BrowserError | undefined

  constructor(message: string, status: number, browserError?: BrowserError) {
    super(message)
    this.name = 'BrowserRequestError'
    this.status = status
    this.browserError = browserError
  }
}

function errorFromBody(body: unknown, status: number): BrowserRequestError {
  if (isBrowserError(body)) return new BrowserRequestError(body.message, status, body)
  if (typeof body === 'object' && body !== null) {
    const error: unknown = Reflect.get(body, 'error')
    if (isBrowserError(error)) return new BrowserRequestError(error.message, status, error)
  }
  return new BrowserRequestError('浏览器服务返回了无法识别的响应（HTTP ' + String(status) + '）', status)
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return undefined
  }
}

/** GET the authoritative state for one Session. */
export async function readBrowserView(sessionId: string, signal: AbortSignal): Promise<BrowserView> {
  const response = await fetch(browserStatePath(sessionId), {
    method: 'GET',
    headers: { accept: 'application/json' },
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  })
  const body = await readJson(response)
  if (!response.ok) throw errorFromBody(body, response.status)
  if (!isBrowserView(body) || body.sessionId !== sessionId) {
    throw new BrowserRequestError('浏览器状态响应不符合契约', response.status)
  }
  return body
}

/** POST one action. A rejection is returned, not thrown, so callers can show its view. */
export async function postBrowserAction(
  sessionId: string,
  action: BrowserAction,
  signal: AbortSignal,
): Promise<BrowserActionResponse> {
  const response = await fetch(browserActionsPath(sessionId), {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(action),
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  })
  const body = await readJson(response)
  if (isActionResponse(body, action.requestId)) return body
  if (!response.ok) throw errorFromBody(body, response.status)
  throw new BrowserRequestError('浏览器动作响应不符合契约', response.status)
}

function isActionResponse(value: unknown, requestId: string): value is BrowserActionResponse {
  if (typeof value !== 'object' || value === null) return false
  if (Reflect.get(value, 'requestId') !== requestId) return false
  const accepted: unknown = Reflect.get(value, 'accepted')
  if (accepted === true) return isBrowserView(Reflect.get(value, 'view'))
  if (accepted !== false) return false
  if (!isBrowserError(Reflect.get(value, 'error'))) return false
  const view: unknown = Reflect.get(value, 'view')
  return view === undefined || isBrowserView(view)
}
