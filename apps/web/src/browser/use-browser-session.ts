/**
 * Per-Session browser state: HTTP snapshot, SSE state/frame stream, serialized
 * actions and the "wait for a fresh observation" gate.
 *
 * Every effect is generation-guarded. A late response or frame from a Session
 * that is no longer on screen is discarded before it can touch React state.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  browserStreamPath,
  decodeBrowserFrameData,
  isBrowserFrame,
  isBrowserView,
  type BrowserAction,
  type BrowserActionKind,
  type BrowserFrame,
  type BrowserModifier,
  type BrowserPointerButton,
  type BrowserView,
} from '../../shared/browser-contract.ts'
import { BrowserRequestError, postBrowserAction, readBrowserView } from './browser-api.ts'

export interface DisplayFrame {
  readonly url: string
  readonly pageId: string
  readonly revision: number
  /** Server-side capture time; used only to order frames from one stream. */
  readonly capturedAt: number
  /** Local monotonic receipt time; the freshness gate never trusts the server clock. */
  readonly receivedAt: number
  readonly width: number
  readonly height: number
}

export interface BrowserSessionSnapshot {
  readonly view: BrowserView | undefined
  readonly frame: DisplayFrame | undefined
  readonly phase: 'loading' | 'ready' | 'error'
  readonly loadError: string | undefined
  readonly stream: 'connecting' | 'live' | 'reconnecting'
  readonly pending: BrowserActionKind | undefined
  readonly actionError: string | undefined
  readonly observationFloor: number
}

const INITIAL: BrowserSessionSnapshot = {
  view: undefined,
  frame: undefined,
  phase: 'loading',
  loadError: undefined,
  stream: 'connecting',
  pending: undefined,
  actionError: undefined,
  observationFloor: 0,
}

export interface BrowserSessionActions {
  refresh(): void
  reconnect(): void
  start(): void
  close(): void
  takeover(): void
  release(): void
  navigate(url: string): void
  back(): void
  forward(): void
  reload(): void
  newTab(): void
  closeTab(tabId: string): void
  selectTab(tabId: string): void
  click(x: number, y: number, options?: {
    readonly button?: BrowserPointerButton
    readonly clickCount?: 1 | 2 | 3
    readonly modifiers?: readonly BrowserModifier[]
  }): void
  typeText(text: string): void
  pressKey(key: string, modifiers?: readonly BrowserModifier[]): void
  scroll(x: number, y: number, deltaX: number, deltaY: number): void
}

function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function newRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return 'req-' + String(Date.now()) + '-' + Math.random().toString(36).slice(2)
}

function messageOf(error: unknown): string {
  if (error instanceof BrowserRequestError) return error.message
  if (error instanceof DOMException && error.name === 'AbortError') return '请求已取消'
  return error instanceof Error ? error.message : String(error)
}

function isStaleError(error: BrowserRequestError): boolean {
  return error.browserError?.code === 'stale_revision'
    || error.browserError?.code === 'stale_page'
    || error.status === 409
}

/** The browser state for one Session, re-created whenever that Session changes. */
export function useBrowserSession(sessionId: string): { state: BrowserSessionSnapshot; actions: BrowserSessionActions } {
  const [state, setState] = useState<BrowserSessionSnapshot>(INITIAL)
  const viewRef = useRef<BrowserView | undefined>(undefined)
  const frameRef = useRef<DisplayFrame | undefined>(undefined)
  const frameUrlRef = useRef<string | undefined>(undefined)
  const lastCapturedAtRef = useRef(0)
  const generationRef = useRef(0)
  const streamAbortRef = useRef<AbortController | undefined>(undefined)
  const previousSessionRef = useRef<string | undefined>(undefined)
  const applyViewRef = useRef<(view: BrowserView) => void>(() => {})
  const refreshRef = useRef<() => void>(() => {})
  const pendingCountRef = useRef(0)
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const [streamEpoch, setStreamEpoch] = useState(0)

  const revokeFrameUrl = useCallback((): void => {
    if (frameUrlRef.current !== undefined) {
      URL.revokeObjectURL(frameUrlRef.current)
      frameUrlRef.current = undefined
    }
  }, [])

  const clearFrame = useCallback((updateState: boolean): void => {
    revokeFrameUrl()
    frameRef.current = undefined
    lastCapturedAtRef.current = 0
    if (updateState) setState(previous => ({ ...previous, frame: undefined }))
  }, [revokeFrameUrl])

  const reconnect = useCallback((): void => {
    setState(previous => ({ ...previous, stream: 'connecting' }))
    setStreamEpoch(epoch => epoch + 1)
  }, [])

  const refresh = useCallback((): void => {
    refreshRef.current()
  }, [])

  useEffect(() => {
    const sessionChanged = previousSessionRef.current !== sessionId
    previousSessionRef.current = sessionId
    if (sessionChanged) {
      generationRef.current += 1
      viewRef.current = undefined
      clearFrame(true)
      setState(INITIAL)
      pendingCountRef.current = 0
      queueRef.current = Promise.resolve()
    }
    const generation = generationRef.current
    const controller = new AbortController()
    streamAbortRef.current = controller
    let source: EventSource | undefined
    let alive = true
    let pendingFrame: BrowserFrame | undefined
    const current = (): boolean => alive && generation === generationRef.current && !controller.signal.aborted

    const applyView = (next: BrowserView): void => {
      if (!current() || next.sessionId !== sessionId) return
      const previousView = viewRef.current
      if (previousView !== undefined && next.revision < previousView.revision) return
      viewRef.current = next
      const pageChanged = previousView?.pageId !== next.pageId || next.status !== 'ready'
      if (pageChanged) clearFrame(true)
      const needsFreshObservation = previousView !== undefined
        && (previousView.revision !== next.revision
          || previousView.status !== next.status
          || previousView.control !== next.control
          || previousView.pageId !== next.pageId)
      setState(previous => ({
        ...previous,
        view: next,
        phase: 'ready',
        loadError: undefined,
        observationFloor: needsFreshObservation && next.status === 'ready'
          ? Math.max(previous.observationFloor, monotonicNow())
          : previous.observationFloor,
      }))
      if (pendingFrame !== undefined
        && pendingFrame.pageId === next.pageId
        && pendingFrame.revision === next.revision
        && next.status === 'ready') {
        const frame = pendingFrame
        pendingFrame = undefined
        applyFrame(frame)
      }
    }
    applyViewRef.current = applyView

    const applyFrame = (frame: BrowserFrame): void => {
      if (!current()) return
      const view = viewRef.current
      if (view === undefined || view.status !== 'ready' || view.pageId === null) {
        pendingFrame = frame
        return
      }
      if (frame.pageId !== view.pageId || frame.revision !== view.revision) {
        if (frame.revision >= view.revision) pendingFrame = frame
        return
      }
      if (frame.width !== view.viewport.width || frame.height !== view.viewport.height) return
      if (frame.capturedAt <= lastCapturedAtRef.current) return
      const bytes = decodeBrowserFrameData(frame)
      if (bytes === null) return
      const buffer = new ArrayBuffer(bytes.byteLength)
      new Uint8Array(buffer).set(bytes)
      const url = URL.createObjectURL(new Blob([buffer], { type: frame.mimeType }))
      const next: DisplayFrame = {
        url,
        pageId: frame.pageId,
        revision: frame.revision,
        capturedAt: frame.capturedAt,
        receivedAt: monotonicNow(),
        width: frame.width,
        height: frame.height,
      }
      const previousUrl = frameUrlRef.current
      frameUrlRef.current = url
      frameRef.current = next
      lastCapturedAtRef.current = frame.capturedAt
      setState(previous => ({ ...previous, frame: next, stream: 'live' }))
      // Let React commit the new src before the previous blob URL disappears.
      if (previousUrl !== undefined) setTimeout(() => { URL.revokeObjectURL(previousUrl) }, 0)
    }

    const readState = async (): Promise<void> => {
      try {
        const view = await readBrowserView(sessionId, controller.signal)
        if (current()) applyView(view)
      } catch (error) {
        if (!current()) return
        setState(previous => ({
          ...previous,
          phase: previous.view === undefined ? 'error' : previous.phase,
          loadError: previous.view === undefined ? messageOf(error) : previous.loadError,
        }))
      }
    }
    refreshRef.current = () => { void readState() }

    const connect = (): void => {
      if (!current()) return
      const nextSource = new EventSource(browserStreamPath(sessionId))
      source = nextSource
      nextSource.addEventListener('open', () => {
        if (current()) setState(previous => ({ ...previous, stream: 'live' }))
      })
      nextSource.addEventListener('error', () => {
        if (current()) setState(previous => ({ ...previous, stream: 'reconnecting' }))
      })
      nextSource.addEventListener('state', event => {
        if (!current()) return
        try {
          const parsed: unknown = JSON.parse((event as MessageEvent<string>).data)
          if (isBrowserView(parsed) && parsed.sessionId === sessionId) {
            applyView(parsed)
            setState(previous => ({ ...previous, stream: 'live' }))
          }
        } catch { /* Ignore malformed state; the next event or refresh wins. */ }
      })
      nextSource.addEventListener('frame', event => {
        if (!current()) return
        try {
          const parsed: unknown = JSON.parse((event as MessageEvent<string>).data)
          if (isBrowserFrame(parsed)) applyFrame(parsed)
        } catch { /* Ignore malformed frames. */ }
      })
    }

    void readState().then(() => { if (current()) connect() })
    return () => {
      alive = false
      pendingFrame = undefined
      controller.abort()
      source?.close()
      if (streamAbortRef.current === controller) streamAbortRef.current = undefined
    }
  }, [sessionId, streamEpoch, clearFrame])

  useEffect(() => () => {
    frameRef.current = undefined
    revokeFrameUrl()
  }, [revokeFrameUrl])

  const enqueue = useCallback((
    kind: BrowserActionKind,
    make: (view: BrowserView) => BrowserAction | undefined,
    options: { readonly pending: boolean; readonly observation?: boolean },
  ): void => {
    const capturedSession = sessionId
    if (options.pending) {
      pendingCountRef.current += 1
      setState(previous => ({ ...previous, pending: kind, actionError: undefined }))
    } else {
      setState(previous => ({ ...previous, actionError: undefined }))
    }
    if (options.observation === true) {
      setState(previous => ({ ...previous, observationFloor: Math.max(previous.observationFloor, Date.now()) }))
    }
    const run = async (): Promise<void> => {
      if (previousSessionRef.current !== capturedSession) return
      const view = viewRef.current
      if (view === undefined) return
      let action: BrowserAction | undefined
      try {
        action = make(view)
      } catch {
        action = undefined
      }
      if (action === undefined) return
      const signal = streamAbortRef.current?.signal
      if (signal === undefined || signal.aborted) return
      try {
        const response = await postBrowserAction(capturedSession, action, signal)
        if (previousSessionRef.current !== capturedSession) return
        if (response.accepted) {
          applyViewRef.current(response.view)
        } else {
          if (response.view !== undefined) applyViewRef.current(response.view)
          setState(previous => ({ ...previous, actionError: response.error.message }))
          if (response.error.code === 'stale_revision' || response.error.code === 'stale_page') {
            queueMicrotask(() => { if (previousSessionRef.current === capturedSession) refreshRef.current() })
          }
        }
      } catch (error) {
        if (previousSessionRef.current !== capturedSession) return
        if (error instanceof DOMException && error.name === 'AbortError') return
        setState(previous => ({ ...previous, actionError: messageOf(error) }))
        if (error instanceof BrowserRequestError && isStaleError(error)) {
          queueMicrotask(() => { if (previousSessionRef.current === capturedSession) refreshRef.current() })
        }
      } finally {
        if (options.pending) {
          pendingCountRef.current = Math.max(0, pendingCountRef.current - 1)
          if (pendingCountRef.current === 0 && previousSessionRef.current === capturedSession) {
            setState(previous => ({ ...previous, pending: undefined }))
          }
        }
      }
    }
    queueRef.current = queueRef.current.then(run, run)
  }, [sessionId])

  const actions = useMemo<BrowserSessionActions>(() => ({
    refresh,
    reconnect,
    start: () => { enqueue('start', () => ({ kind: 'start', requestId: newRequestId() }), { pending: true }) },
    close: () => { enqueue('close', () => ({ kind: 'close', requestId: newRequestId() }), { pending: true }) },
    takeover: () => {
      enqueue('takeover', view => view.status === 'ready'
        ? { kind: 'takeover', requestId: newRequestId(), revision: view.revision }
        : undefined, { pending: true })
    },
    release: () => {
      enqueue('release', view => view.status === 'ready'
        ? { kind: 'release', requestId: newRequestId(), revision: view.revision }
        : undefined, { pending: true })
    },
    navigate: url => {
      enqueue('navigate', view => view.status === 'ready' && view.control === 'human'
        ? {
          kind: 'navigate',
          requestId: newRequestId(),
          revision: view.revision,
          url,
          ...(view.pageId === null ? {} : { pageId: view.pageId }),
        }
        : undefined, { pending: true })
    },
    back: () => {
      enqueue('back', view => view.status === 'ready' && view.control === 'human' && view.pageId !== null
        ? { kind: 'back', requestId: newRequestId(), revision: view.revision, pageId: view.pageId }
        : undefined, { pending: true })
    },
    forward: () => {
      enqueue('forward', view => view.status === 'ready' && view.control === 'human' && view.pageId !== null
        ? { kind: 'forward', requestId: newRequestId(), revision: view.revision, pageId: view.pageId }
        : undefined, { pending: true })
    },
    reload: () => {
      enqueue('reload', view => view.status === 'ready' && view.control === 'human' && view.pageId !== null
        ? { kind: 'reload', requestId: newRequestId(), revision: view.revision, pageId: view.pageId }
        : undefined, { pending: true })
    },
    newTab: () => {
      enqueue('new-tab', view => view.status === 'ready' && view.control === 'human'
        ? { kind: 'new-tab', requestId: newRequestId(), revision: view.revision }
        : undefined, { pending: true })
    },
    closeTab: tabId => {
      enqueue('close-tab', view => view.status === 'ready' && view.control === 'human'
        ? { kind: 'close-tab', requestId: newRequestId(), revision: view.revision, tabId }
        : undefined, { pending: true })
    },
    selectTab: tabId => {
      enqueue('select-tab', view => view.status === 'ready' && view.control === 'human'
        ? { kind: 'select-tab', requestId: newRequestId(), revision: view.revision, tabId }
        : undefined, { pending: true })
    },
    click: (x, y, options) => {
      enqueue('click', view => view.status === 'ready' && view.control === 'human' && view.pageId !== null
        ? {
          kind: 'click',
          requestId: newRequestId(),
          revision: view.revision,
          pageId: view.pageId,
          x,
          y,
          ...(options?.button === undefined ? {} : { button: options.button }),
          ...(options?.clickCount === undefined ? {} : { clickCount: options.clickCount }),
          ...(options?.modifiers === undefined ? {} : { modifiers: options.modifiers }),
        }
        : undefined, { pending: false })
    },
    typeText: text => {
      if (text === '') return
      enqueue('type', view => view.status === 'ready' && view.control === 'human' && view.pageId !== null
        ? { kind: 'type', requestId: newRequestId(), revision: view.revision, pageId: view.pageId, text }
        : undefined, { pending: false })
    },
    pressKey: (key, modifiers) => {
      enqueue('key', view => view.status === 'ready' && view.control === 'human' && view.pageId !== null
        ? {
          kind: 'key',
          requestId: newRequestId(),
          revision: view.revision,
          pageId: view.pageId,
          key,
          ...(modifiers === undefined || modifiers.length === 0 ? {} : { modifiers }),
        }
        : undefined, { pending: false })
    },
    scroll: (x, y, deltaX, deltaY) => {
      if (deltaX === 0 && deltaY === 0) return
      enqueue('scroll', view => view.status === 'ready' && view.control === 'human' && view.pageId !== null
        ? { kind: 'scroll', requestId: newRequestId(), revision: view.revision, pageId: view.pageId, x, y, deltaX, deltaY }
        : undefined, { pending: false })
    },
  }), [enqueue, reconnect, refresh])

  return { state, actions }
}