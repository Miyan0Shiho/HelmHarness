/**
 * Authoritative wire contract for the HelmHarness in-app browser panel.
 *
 * This module is the single source of truth shared by the Web client, the
 * Host service and controlled fixtures. It is deliberately dependency-free:
 * no React, no Node built-ins and no Runtime import. The service may add its
 * own validation, but it must serve exactly these shapes.
 *
 * Transport
 * ---------
 * GET  /api/sessions/:id/browser
 *   -> 200 BrowserView
 *   -> 404 { error: BrowserError } when the Session does not exist
 *
 * POST /api/sessions/:id/browser/actions
 *   -> 200 BrowserActionResponse (accepted true or false)
 *   -> 400/409/503 BrowserActionResponse with accepted false; clients treat
 *      any non-200 as a settled rejection and never replay input automatically.
 *
 * GET  /api/sessions/:id/browser/stream  (text/event-stream)
 *   event: state  data: BrowserView
 *   event: frame  data: BrowserFrame
 *   Comment heartbeats are allowed. The stream sends one state event on open.
 *
 * Rendering rule: a frame is displayable only when it belongs to the current
 * Session, pageId and revision, and carries image/jpeg or image/png bytes.
 * The panel never renders page HTML.
 */

/** Contract revision, bumped only for incompatible wire changes. */
export const BROWSER_CONTRACT_VERSION = 'browser-panel/v1' as const

/** Lifecycle of the per-Session browser. */
export type BrowserStatus = 'stopped' | 'starting' | 'ready' | 'failed'

/** Who owns input at this instant. */
export type BrowserControl = 'agent' | 'human' | 'transitioning'

/** Stable error codes; the UI may show the message and decide whether to retry. */
export type BrowserErrorCode =
  | 'unknown_session'
  | 'not_started'
  | 'already_started'
  | 'not_ready'
  | 'failed'
  | 'human_control_required'
  | 'agent_control'
  | 'control_transition'
  | 'stale_revision'
  | 'stale_page'
  | 'tab_not_found'
  | 'invalid_action'
  | 'internal'

/** A machine-readable failure. `retryable` is advisory. */
export interface BrowserError {
  readonly code: BrowserErrorCode
  readonly message: string
  readonly retryable?: boolean
}

/** One browser page tab. The active tab's page is the one frames describe. */
export interface BrowserTab {
  readonly id: string
  readonly url: string
  readonly title: string
  readonly active: boolean
}

/** The controlled page viewport in CSS pixels. */
export interface BrowserViewport {
  readonly width: number
  readonly height: number
}

/**
 * Complete browser state for one Session. Consumers key every request, stream
 * callback and cached frame by Session id; a view from another Session is
 * never applied to the current one.
 */
export interface BrowserView {
  readonly sessionId: string
  readonly status: BrowserStatus
  readonly control: BrowserControl
  /** Monotonic state revision. Every accepted action that changes state bumps it. */
  readonly revision: number
  /** Identity of the active page. Frames carry the same id. Null while stopped. */
  readonly pageId: string | null
  readonly url: string
  readonly title: string
  readonly tabs: readonly BrowserTab[]
  readonly viewport: BrowserViewport
  readonly error: BrowserError | null
  /** Epoch milliseconds of this state. */
  readonly updatedAt: number
}

/** Allowed frame encodings. Anything else is refused before display. */
export type BrowserFrameMimeType = 'image/jpeg' | 'image/png'

/**
 * One captured page viewport. `data` is base64 of the encoded image; the
 * client decodes it into a Blob URL and never injects page markup.
 */
export interface BrowserFrame {
  readonly pageId: string
  readonly revision: number
  readonly width: number
  readonly height: number
  readonly mimeType: BrowserFrameMimeType
  readonly data: string
  /** Epoch milliseconds when the frame was captured. */
  readonly capturedAt: number
}

/** Mouse buttons accepted by the click bridge. */
export type BrowserPointerButton = 'left' | 'right' | 'middle'
/** Modifier names accepted by click and key actions. */
export type BrowserModifier = 'Alt' | 'Control' | 'Meta' | 'Shift'

interface BrowserActionBase {
  /** Client-minted idempotency/telemetry key. Echoed in the response. */
  readonly requestId: string
}

interface BrowserRevisionRef {
  /** State revision the caller acted on. Stale revisions are rejected. */
  readonly revision: number
}

interface BrowserPageRef extends BrowserRevisionRef {
  /** Active page identity the caller observed. Stale pages are rejected. */
  readonly pageId: string
}

/** Start the per-Session browser (idempotent while starting/ready). */
export interface BrowserStartAction extends BrowserActionBase {
  readonly kind: 'start'
  readonly viewport?: BrowserViewport
}

/** Resize the controlled browser viewport to match the host panel or a preset. */
export interface BrowserResizeAction extends BrowserActionBase {
  readonly kind: 'resize'
  readonly width: number
  readonly height: number
}

/** Stop the browser and release its pages. */
export interface BrowserCloseAction extends BrowserActionBase {
  readonly kind: 'close'
}

/** Hand input ownership from the Agent to the human. */
export interface BrowserTakeoverAction extends BrowserActionBase, BrowserRevisionRef {
  readonly kind: 'takeover'
}

/** Return input ownership to the Agent. */
export interface BrowserReleaseAction extends BrowserActionBase, BrowserRevisionRef {
  readonly kind: 'release'
}

/** Navigate the active tab. */
export interface BrowserNavigateAction extends BrowserActionBase, BrowserRevisionRef {
  readonly kind: 'navigate'
  readonly url: string
  readonly pageId?: string
}

/** History navigation for the active page. */
export interface BrowserHistoryAction extends BrowserActionBase, BrowserPageRef {
  readonly kind: 'back' | 'forward' | 'reload'
}

/** Open a tab, optionally at a URL. */
export interface BrowserNewTabAction extends BrowserActionBase, BrowserRevisionRef {
  readonly kind: 'new-tab'
  readonly url?: string
}

/** Close one tab. */
export interface BrowserCloseTabAction extends BrowserActionBase, BrowserRevisionRef {
  readonly kind: 'close-tab'
  readonly tabId: string
}

/** Focus one tab. */
export interface BrowserSelectTabAction extends BrowserActionBase, BrowserRevisionRef {
  readonly kind: 'select-tab'
  readonly tabId: string
}

/** Click at viewport CSS coordinates. */
export interface BrowserClickAction extends BrowserActionBase, BrowserPageRef {
  readonly kind: 'click'
  readonly x: number
  readonly y: number
  readonly button?: BrowserPointerButton
  readonly clickCount?: 1 | 2 | 3
  readonly modifiers?: readonly BrowserModifier[]
}

/** Commit literal text (including composed IME text) to the focused element. */
export interface BrowserTypeAction extends BrowserActionBase, BrowserPageRef {
  readonly kind: 'type'
  readonly text: string
}

/** Press one key, optionally with modifiers. */
export interface BrowserKeyAction extends BrowserActionBase, BrowserPageRef {
  readonly kind: 'key'
  readonly key: string
  readonly modifiers?: readonly BrowserModifier[]
}

/**
 * Scroll at viewport CSS coordinates, following the native wheel direction:
 * positive deltaY scrolls the page down (revealing content below), positive
 * deltaX scrolls right. The UI forwards native wheel deltas without inverting
 * them, scaled by the displayed frame so the page moves with the pointer.
 */
export interface BrowserScrollAction extends BrowserActionBase, BrowserPageRef {
  readonly kind: 'scroll'
  readonly x: number
  readonly y: number
  readonly deltaX: number
  readonly deltaY: number
}

/** Every action accepted by the panel transport. */
export type BrowserAction =
  | BrowserStartAction
  | BrowserCloseAction
  | BrowserResizeAction
  | BrowserTakeoverAction
  | BrowserReleaseAction
  | BrowserNavigateAction
  | BrowserHistoryAction
  | BrowserNewTabAction
  | BrowserCloseTabAction
  | BrowserSelectTabAction
  | BrowserClickAction
  | BrowserTypeAction
  | BrowserKeyAction
  | BrowserScrollAction

/** Union of every action discriminant. */
export type BrowserActionKind = BrowserAction['kind']

/** Runtime list of action discriminants, kept beside the union. */
export const BROWSER_ACTION_KINDS = [
  'start',
  'close',
  'resize',
  'takeover',
  'release',
  'navigate',
  'back',
  'forward',
  'reload',
  'new-tab',
  'close-tab',
  'select-tab',
  'click',
  'type',
  'key',
  'scroll',
] as const satisfies readonly BrowserAction['kind'][]

/** Response to a POSTed action. Accepted/rejected are both settled answers. */
export type BrowserActionResponse =
  | {
    readonly requestId: string
    readonly accepted: true
    readonly view: BrowserView
  }
  | {
    readonly requestId: string
    readonly accepted: false
    readonly error: BrowserError
    readonly view?: BrowserView
  }

/** Named SSE events. Unknown event names are ignored by clients. */
export type BrowserStreamEventName = 'state' | 'frame'

/** Payload of one SSE event after JSON parsing. */
export type BrowserStreamEvent =
  | { readonly event: 'state'; readonly data: BrowserView }
  | { readonly event: 'frame'; readonly data: BrowserFrame }

/** GET path for one Session's browser state. */
export function browserStatePath(sessionId: string): string {
  return '/api/sessions/' + encodeURIComponent(sessionId) + '/browser'
}

/** POST path for one Session's browser actions. */
export function browserActionsPath(sessionId: string): string {
  return browserStatePath(sessionId) + '/actions'
}

/** SSE path for one Session's browser stream. */
export function browserStreamPath(sessionId: string): string {
  return browserStatePath(sessionId) + '/stream'
}

const STATUSES: readonly string[] = ['stopped', 'starting', 'ready', 'failed']
const CONTROLS: readonly string[] = ['agent', 'human', 'transitioning']
const MIME_TYPES: readonly string[] = ['image/jpeg', 'image/png']
const MODIFIERS: readonly string[] = ['Alt', 'Control', 'Meta', 'Shift']
const POINTER_BUTTONS: readonly string[] = ['left', 'right', 'middle']
const MAX_FRAME_DATA = 12 * 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/** Structural check for a BrowserView; returns false rather than throwing. */
export function isBrowserView(value: unknown): value is BrowserView {
  if (!isRecord(value)) return false
  const tabs = value['tabs']
  const viewport = value['viewport']
  if (!isNonEmptyString(value['sessionId'])) return false
  if (!STATUSES.includes(String(value['status']))) return false
  if (!CONTROLS.includes(String(value['control']))) return false
  if (!isNonNegativeInteger(value['revision'])) return false
  if (value['pageId'] !== null && typeof value['pageId'] !== 'string') return false
  if (typeof value['url'] !== 'string' || typeof value['title'] !== 'string') return false
  if (!Array.isArray(tabs)) return false
  if (!tabs.every(tab => isRecord(tab)
    && isNonEmptyString(tab['id'])
    && typeof tab['url'] === 'string'
    && typeof tab['title'] === 'string'
    && typeof tab['active'] === 'boolean')) return false
  if (!isRecord(viewport) || !isPositiveInteger(viewport['width']) || !isPositiveInteger(viewport['height'])) return false
  if (value['error'] !== null && !isBrowserError(value['error'])) return false
  if (typeof value['updatedAt'] !== 'number' || !Number.isFinite(value['updatedAt'])) return false
  return true
}

/** Structural check for a BrowserError. */
export function isBrowserError(value: unknown): value is BrowserError {
  return isRecord(value)
    && typeof value['code'] === 'string'
    && typeof value['message'] === 'string'
    && (value['retryable'] === undefined || typeof value['retryable'] === 'boolean')
}

/** Structural check for a BrowserFrame, including the base64 and size limits. */
export function isBrowserFrame(value: unknown): value is BrowserFrame {
  if (!isRecord(value)) return false
  if (!isNonEmptyString(value['pageId'])) return false
  if (!isNonNegativeInteger(value['revision'])) return false
  if (!isPositiveInteger(value['width']) || !isPositiveInteger(value['height'])) return false
  if (!MIME_TYPES.includes(String(value['mimeType']))) return false
  if (typeof value['capturedAt'] !== 'number' || !Number.isFinite(value['capturedAt'])) return false
  const data = value['data']
  if (typeof data !== 'string' || data.length === 0 || data.length > MAX_FRAME_DATA) return false
  return data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/u.test(data)
}

/** Structural check for an action envelope; the service may still reject it. */
export function isBrowserAction(value: unknown): value is BrowserAction {
  if (!isRecord(value) || typeof value['kind'] !== 'string') return false
  if (!(BROWSER_ACTION_KINDS as readonly string[]).includes(value['kind'])) return false
  if (!isNonEmptyString(value['requestId'])) return false
  switch (value['kind']) {
    case 'start':
      return value['viewport'] === undefined
        || (isRecord(value['viewport'])
          && isPositiveInteger(value['viewport']['width'])
          && isPositiveInteger(value['viewport']['height']))
    case 'close':
      return true
    case 'resize':
      return isPositiveInteger(value['width']) && isPositiveInteger(value['height'])
    case 'takeover':
    case 'release':
      return isNonNegativeInteger(value['revision'])
    case 'navigate':
      return isNonNegativeInteger(value['revision'])
        && typeof value['url'] === 'string'
        && (value['pageId'] === undefined || typeof value['pageId'] === 'string')
    case 'back':
    case 'forward':
    case 'reload':
      return isNonNegativeInteger(value['revision']) && isNonEmptyString(value['pageId'])
    case 'new-tab':
      return isNonNegativeInteger(value['revision']) && (value['url'] === undefined || typeof value['url'] === 'string')
    case 'close-tab':
    case 'select-tab':
      return isNonNegativeInteger(value['revision']) && isNonEmptyString(value['tabId'])
    case 'click':
      return isNonNegativeInteger(value['revision'])
        && isNonEmptyString(value['pageId'])
        && typeof value['x'] === 'number' && Number.isFinite(value['x'])
        && typeof value['y'] === 'number' && Number.isFinite(value['y'])
        && (value['button'] === undefined || POINTER_BUTTONS.includes(String(value['button'])))
        && (value['clickCount'] === undefined || [1, 2, 3].includes(Number(value['clickCount'])))
        && (value['modifiers'] === undefined
          || (Array.isArray(value['modifiers']) && value['modifiers'].every(item => MODIFIERS.includes(String(item)))))
    case 'type':
      return isNonNegativeInteger(value['revision']) && isNonEmptyString(value['pageId']) && typeof value['text'] === 'string'
    case 'key':
      return isNonNegativeInteger(value['revision'])
        && isNonEmptyString(value['pageId'])
        && isNonEmptyString(value['key'])
        && (value['modifiers'] === undefined
          || (Array.isArray(value['modifiers']) && value['modifiers'].every(item => MODIFIERS.includes(String(item)))))
    case 'scroll':
      return isNonNegativeInteger(value['revision'])
        && isNonEmptyString(value['pageId'])
        && ['x', 'y', 'deltaX', 'deltaY'].every(key => typeof value[key] === 'number' && Number.isFinite(value[key]))
    default:
      return false
  }
}

/**
 * Whether a frame may be displayed for a view right now.
 * Rejects other Sessions, other pages, stale revisions, and non-image data.
 */
export function isFrameForView(frame: BrowserFrame, view: BrowserView): boolean {
  if (!isBrowserFrame(frame)) return false
  if (view.status !== 'ready' || view.pageId === null) return false
  return frame.pageId === view.pageId
    && frame.revision === view.revision
    && frame.width === view.viewport.width
    && frame.height === view.viewport.height
}

/**
 * Decode a validated frame's base64 payload.
 * @returns bytes, or null when the payload is not valid base64.
 */
export function decodeBrowserFrameData(frame: Pick<BrowserFrame, 'data'>): Uint8Array | null {
  try {
    const binary = atob(frame.data)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  } catch {
    return null
  }
}