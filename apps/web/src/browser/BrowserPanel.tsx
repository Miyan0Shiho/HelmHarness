/**
 * The browser panel body rendered inside the native right Sidebar.
 *
 * Page pixels are the only remote content: the panel draws a validated JPEG/PNG
 * frame from the wire contract and bridges pointer/keyboard input back as
 * actions. It never injects page HTML and never retries an input on its own.
 */
import { Component, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ComponentType,
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react'
import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  IconBrowseOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconGlobeOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconWarningTriangleOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { BrowserModifier, BrowserView } from '../../shared/browser-contract.ts'
import { canHumanAct, controlCopy, failureMessage, fitViewport, mapPointerToViewport, normalizeAddress, statusCopy, tabLabel } from './browser-ui.ts'
import { useBrowserSession } from './use-browser-session.ts'
import type { BrowserSessionActions, BrowserSessionSnapshot } from './use-browser-session.ts'

export interface BrowserPanelProps {
  readonly sessionId: string
  readonly useTabInfo: UseSidebarRightTabInfo
}

const MODIFIER_KEYS: ReadonlyArray<[keyof Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>, BrowserModifier]> = [
  ['altKey', 'Alt'],
  ['ctrlKey', 'Control'],
  ['metaKey', 'Meta'],
  ['shiftKey', 'Shift'],
]

function modifiersOf(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): BrowserModifier[] {
  const modifiers: BrowserModifier[] = []
  for (const [property, name] of MODIFIER_KEYS) {
    if (event[property]) modifiers.push(name)
  }
  return modifiers
}

function Icon({ glyph: Glyph, size = 16 }: { readonly glyph: ComponentType<IconProps>; readonly size?: number }): ReactNode {
  return <span aria-hidden="true" style={{ display: 'grid', placeItems: 'center' }}><Glyph size={size} /></span>
}

function viewportLabel(view: BrowserView | undefined): string {
  if (view === undefined || view.status !== 'ready') return '—'
  return String(view.viewport.width) + ' × ' + String(view.viewport.height)
}

interface ControlAction {
  readonly label: string
  readonly variant: 'primary' | 'release' | 'quiet'
  readonly kind: 'start' | 'takeover' | 'release' | 'none'
  readonly disabled: boolean
}

function controlActionOf(state: BrowserSessionSnapshot): ControlAction {
  const view = state.view
  if (view === undefined) return { label: '启动浏览器', variant: 'primary', kind: 'start', disabled: state.phase === 'loading' }
  if (view.status === 'stopped') return { label: '启动浏览器', variant: 'primary', kind: 'start', disabled: false }
  if (view.status === 'failed') return { label: '重新启动', variant: 'primary', kind: 'start', disabled: false }
  if (view.status === 'starting') return { label: '启动中…', variant: 'primary', kind: 'none', disabled: true }
  if (state.pending !== undefined) return { label: '处理中…', variant: 'quiet', kind: 'none', disabled: true }
  if (view.control === 'transitioning') return { label: '切换中…', variant: 'quiet', kind: 'none', disabled: true }
  if (view.control === 'human') return { label: '交还 Agent', variant: 'release', kind: 'release', disabled: false }
  return { label: '接管', variant: 'primary', kind: 'takeover', disabled: false }
}

/** Main panel body. */
export function BrowserPanel({ sessionId }: BrowserPanelProps): ReactNode {
  const { state, actions } = useBrowserSession(sessionId)
  const view = state.view
  const frame = state.frame
  const stageBodyRef = useRef<HTMLDivElement | null>(null)
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const sinkRef = useRef<HTMLTextAreaElement | null>(null)
  const addressRef = useRef<HTMLInputElement | null>(null)
  const scrollTimerRef = useRef<number | undefined>(undefined)
  const scrollAccumRef = useRef({ dx: 0, dy: 0, x: 0, y: 0 })
  const composingRef = useRef(false)
  const panRef = useRef<{ pointerId: number; x: number; y: number; left: number; top: number } | null>(null)
  const [box, setBox] = useState({ width: 0, height: 0 })
  const [address, setAddress] = useState('')
  const [addressFocused, setAddressFocused] = useState(false)
  const [inputFocused, setInputFocused] = useState(false)
  const [viewScale, setViewScale] = useState<'fit' | 'actual'>('fit')
  const [movingView, setMovingView] = useState(false)

  useEffect(() => {
    const element = stageBodyRef.current
    if (element === null) return
    const measure = (): void => {
      setBox({ width: element.clientWidth, height: element.clientHeight })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [])

  useEffect(() => {
    if (!addressFocused) setAddress(view?.url ?? '')
  }, [view?.url, addressFocused])

  const frameMatches = view !== undefined
    && frame !== undefined
    && view.status === 'ready'
    && frame.pageId === view.pageId
    && frame.revision === view.revision
  const observationReady = frameMatches && frame !== undefined && frame.receivedAt >= state.observationFloor
  const humanInput = canHumanAct(view, observationReady, state.pending !== undefined)
  const canEditAddress = view?.status === 'ready' && view.control === 'human' && state.pending === undefined
  const fit = view !== undefined && view.status === 'ready'
    ? viewScale === 'actual'
      ? { ...view.viewport, scale: 1 }
      : fitViewport(view.viewport, box.width, box.height)
    : undefined
  const panning = view?.status === 'ready' && viewScale === 'actual' && movingView
  const pageInput = humanInput && !panning
  const controlAction = controlActionOf(state)
  const status = view?.status ?? (state.phase === 'error' ? 'failed' : 'starting')
  const statusText = statusCopy(status)
  const controlText = controlCopy(view?.control ?? 'agent')
  const disconnected = state.stream === 'reconnecting'
  const actionError = state.actionError ?? (state.phase === 'error' ? state.loadError : undefined)

  const tone = status === 'failed'
    ? 'error'
    : view?.control === 'human'
      ? 'human'
      : view?.status === 'ready' && view.control === 'agent'
        ? 'agent'
        : 'muted'

  const flushScroll = useCallback((): void => {
    scrollTimerRef.current = undefined
    const accumulated = scrollAccumRef.current
    scrollAccumRef.current = { dx: 0, dy: 0, x: 0, y: 0 }
    if (view === undefined || view.status !== 'ready') return
    if (accumulated.dx === 0 && accumulated.dy === 0) return
    actions.scroll(accumulated.x, accumulated.y, accumulated.dx, accumulated.dy)
  }, [actions, view])

  useEffect(() => {
    const overlay = overlayRef.current
    if (overlay === null || !pageInput || view === undefined) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const rect = overlay.getBoundingClientRect()
      const scale = rect.width > 0 ? rect.width / view.viewport.width : 1
      const point = mapPointerToViewport(event, rect, view.viewport)
      if (point === undefined) return
      const accumulated = scrollAccumRef.current
      accumulated.dx = Math.max(-2000, Math.min(2000, accumulated.dx + event.deltaX / scale))
      accumulated.dy = Math.max(-2000, Math.min(2000, accumulated.dy + event.deltaY / scale))
      accumulated.x = point.x
      accumulated.y = point.y
      if (scrollTimerRef.current === undefined) {
        scrollTimerRef.current = window.setTimeout(flushScroll, 60)
      }
    }
    overlay.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      overlay.removeEventListener('wheel', onWheel)
      if (scrollTimerRef.current !== undefined) {
        window.clearTimeout(scrollTimerRef.current)
        scrollTimerRef.current = undefined
      }
      scrollAccumRef.current = { dx: 0, dy: 0, x: 0, y: 0 }
    }
  }, [flushScroll, pageInput, view])

  useEffect(() => {
    if (!pageInput) {
      setInputFocused(false)
      if (document.activeElement === sinkRef.current) sinkRef.current?.blur()
      return
    }
    const active = document.activeElement
    if (active === null || active === document.body || active === overlayRef.current || active === sinkRef.current) {
      sinkRef.current?.focus({ preventScroll: true })
    }
  }, [pageInput])

  const focusSink = useCallback((): void => {
    if (!pageInput) return
    sinkRef.current?.focus({ preventScroll: true })
  }, [pageInput])

  const changeViewScale = (scale: 'fit' | 'actual'): void => {
    setViewScale(scale)
    setMovingView(scale === 'actual')
    panRef.current = null
    stageBodyRef.current?.scrollTo({ left: 0, top: 0 })
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const stage = stageBodyRef.current
    if (panning && stage !== null) {
      event.preventDefault()
      panRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: stage.scrollLeft, top: stage.scrollTop }
      event.currentTarget.setPointerCapture(event.pointerId)
      event.currentTarget.focus({ preventScroll: true })
      return
    }
    if (!pageInput || view === undefined) return
    event.preventDefault()
    const point = mapPointerToViewport(event, event.currentTarget.getBoundingClientRect(), view.viewport)
    if (point === undefined) return
    focusSink()
    const button = event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left'
    const clickCount = Math.min(3, Math.max(1, event.detail)) as 1 | 2 | 3
    const modifiers = modifiersOf(event)
    actions.click(point.x, point.y, {
      button,
      clickCount,
      ...(modifiers.length === 0 ? {} : { modifiers }),
    })
  }

  const onSinkKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (!pageInput) return
    if (composingRef.current || event.nativeEvent.isComposing) return
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return
    const command = event.metaKey || event.ctrlKey || event.altKey
    if (event.key.length === 1 && !command) return
    event.preventDefault()
    const modifiers = modifiersOf(event)
    actions.pressKey(event.key, modifiers.length === 0 ? undefined : modifiers)
  }

  const onSinkInput = (event: FormEvent<HTMLTextAreaElement>): void => {
    if (!pageInput) return
    const composing = (event.nativeEvent as InputEvent).isComposing === true
    if (composingRef.current || composing) return
    const value = event.currentTarget.value
    if (value === '') return
    event.currentTarget.value = ''
    actions.typeText(value)
  }

  const onRootKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (panning && document.activeElement === overlayRef.current) {
      const distance = event.shiftKey ? 240 : 80
      const movements: Readonly<Record<string, readonly [number, number]>> = {
        ArrowLeft: [-distance, 0], ArrowRight: [distance, 0], ArrowUp: [0, -distance], ArrowDown: [0, distance],
      }
      const movement = movements[event.key]
      if (movement !== undefined) {
        event.preventDefault()
        event.stopPropagation()
        stageBodyRef.current?.scrollBy({ left: movement[0], top: movement[1] })
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setMovingView(false)
        return
      }
    }
    const command = event.metaKey || event.ctrlKey
    if (command && event.key.toLowerCase() === 'l') {
      event.preventDefault()
      event.stopPropagation()
      addressRef.current?.focus()
      addressRef.current?.select()
      return
    }
    if (command && event.key.toLowerCase() === 'r') {
      event.preventDefault()
      event.stopPropagation()
      if (humanInput) actions.reload()
      return
    }
    if (event.altKey && event.key === 'ArrowLeft') {
      event.preventDefault()
      event.stopPropagation()
      if (humanInput) actions.back()
      return
    }
    if (event.altKey && event.key === 'ArrowRight') {
      event.preventDefault()
      event.stopPropagation()
      if (humanInput) actions.forward()
      return
    }
    if (event.key === 'Escape' && document.activeElement === sinkRef.current) {
      event.preventDefault()
      event.stopPropagation()
      sinkRef.current?.blur()
    }
  }

  const submitAddress = (): void => {
    if (!canEditAddress) return
    const url = normalizeAddress(address)
    if (url === undefined) return
    actions.navigate(url)
    addressRef.current?.blur()
  }

  const startOrControl = (): void => {
    if (controlAction.kind === 'start') { actions.start(); return }
    if (controlAction.kind === 'takeover') { actions.takeover(); return }
    if (controlAction.kind === 'release') { actions.release() }
  }

  const stageEmpty = (): ReactNode => {
    if (view === undefined && state.phase === 'loading') {
      return (
        <div className="hhb-stageState" role="status" aria-busy="true">
          <h3 className="hhb-emptyTitle">正在读取浏览器状态…</h3>
          <p className="hhb-emptyBody">连接建立后，这里会显示启动入口或页面画面。</p>
        </div>
      )
    }
    if (view === undefined) {
      return (
        <div className="hhb-stageState" role="alert" data-browser-failed>
          <span className="hhb-emptyMark" data-tone="error"><Icon glyph={IconWarningTriangleOutlineRegular} size={24} /></span>
          <h3 className="hhb-emptyTitle">无法读取浏览器状态</h3>
          <p className="hhb-emptyBody">{failureMessage(view, state.loadError)}</p>
          <button type="button" className="hhb-primaryButton" onClick={() => { actions.refresh() }}>重新连接</button>
        </div>
      )
    }
    if (status === 'stopped') {
      return (
        <div className="hhb-stageState" data-browser-stopped>
          <span className="hhb-emptyMark"><Icon glyph={IconBrowseOutlineRegular} size={26} /></span>
          <h3 className="hhb-emptyTitle">在右侧查看浏览器</h3>
          <p className="hhb-emptyBody">启动后，你与 Agent 共用同一个受控页面。接管后可以自己点击、输入和滚动。</p>
          <button type="button" className="hhb-primaryButton" data-browser-start onClick={() => { actions.start() }}>启动浏览器</button>
        </div>
      )
    }
    if (status === 'failed') {
      return (
        <div className="hhb-stageState" role="alert" data-browser-failed>
          <span className="hhb-emptyMark" data-tone="error"><Icon glyph={IconWarningTriangleOutlineRegular} size={24} /></span>
          <h3 className="hhb-emptyTitle">浏览器启动失败</h3>
          <p className="hhb-emptyBody">{failureMessage(view, state.loadError)}</p>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="hhb-primaryButton" data-browser-start onClick={() => { actions.start() }}>重新启动</button>
            <button type="button" className="hhb-controlButton" data-variant="quiet" onClick={() => { actions.refresh() }}>刷新状态</button>
          </div>
        </div>
      )
    }
    if (status === 'starting') {
      return (
        <div className="hhb-stageState" role="status" aria-busy="true" data-browser-starting>
          <span className="hhb-emptyMark"><Icon glyph={IconBrowseOutlineRegular} size={26} /></span>
          <h3 className="hhb-emptyTitle">正在启动浏览器…</h3>
          <p className="hhb-emptyBody">正在准备受控页面。启动完成后，画面会显示在这里。</p>
          <div className="hhb-progress" style={{ position: 'relative', width: 180, borderRadius: 2 }}><div className="hhb-progressBar" /></div>
        </div>
      )
    }
    return (
      <div className="hhb-stageState" role="status" aria-busy="true">
        <h3 className="hhb-emptyTitle">正在获取画面…</h3>
        <p className="hhb-emptyBody">连接已建立，等待第一帧页面画面。</p>
      </div>
    )
  }

  return (
    <div
      className="hhb-root"
      data-browser-panel=""
      data-session-id={sessionId}
      data-status={status}
      data-control={view?.control ?? 'agent'}
      data-stream={state.stream}
      data-observation-ready={observationReady ? 'true' : 'false'}
      data-pending={state.pending ?? ''}
      data-view-scale={viewScale}
      data-moving-view={panning ? 'true' : 'false'}
      onKeyDownCapture={onRootKeyDown}
    >
      {disconnected && (
        <div className="hhb-banner" role="status" data-browser-reconnecting>
          <span className="hhb-bannerText">实时画面连接中断，正在重试；当前画面可能已过期。</span>
          <button type="button" className="hhb-bannerAction" data-browser-reconnect onClick={() => { actions.reconnect() }}>重新连接</button>
        </div>
      )}

      {view !== undefined && view.tabs.length > 0 && (
        <div className="hhb-tabs" role="tablist" aria-label="浏览器标签页">
          {view.tabs.map(tabItem => (
            <div
              key={tabItem.id}
              role="tab"
              aria-selected={tabItem.active}
              className="hhb-tab"
              data-browser-tab={tabItem.id}
              data-active={tabItem.active ? 'true' : 'false'}
              title={tabItem.title}
            >
              <button
                type="button"
                className="hhb-tabSelect"
                disabled={!humanInput}
                title={humanInput ? tabItem.title : '接管后可切换标签页'}
                onClick={() => { if (humanInput && !tabItem.active) actions.selectTab(tabItem.id) }}
              >
                <span className="hhb-tabTitle">{tabLabel(tabItem.title, tabItem.url)}</span>
              </button>
              <button
                type="button"
                className="hhb-tabClose"
                aria-label="关闭标签页"
                data-browser-tab-close={tabItem.id}
                disabled={!humanInput}
                onClick={() => { if (humanInput) actions.closeTab(tabItem.id) }}
              >
                <Icon glyph={IconCloseOutlineRegular} size={12} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="hhb-tabAdd"
            aria-label="新建标签页"
            title="新建标签页"
            data-browser-new-tab
            disabled={!humanInput}
            onClick={() => { actions.newTab() }}
          >
            <Icon glyph={IconPlusOutlineRegular} size={15} />
          </button>
        </div>
      )}

      <div className="hhb-toolbar">
        <button type="button" className="hhb-iconButton" aria-label="后退" title="后退" data-browser-back disabled={!humanInput} onClick={() => { actions.back() }}>
          <Icon glyph={IconChevronLeftOutlineRegular} />
        </button>
        <button type="button" className="hhb-iconButton" aria-label="前进" title="前进" data-browser-forward disabled={!humanInput} onClick={() => { actions.forward() }}>
          <Icon glyph={IconChevronRightOutlineRegular} />
        </button>
        <button type="button" className="hhb-iconButton" aria-label="刷新" title="刷新" data-browser-reload disabled={!humanInput} onClick={() => { actions.reload() }}>
          <Icon glyph={IconRefreshOutlineRegular} />
        </button>
        <div className="hhb-addressWrap">
          <span className="hhb-addressIcon"><Icon glyph={IconGlobeOutlineRegular} size={14} /></span>
          <input
            ref={addressRef}
            className="hhb-address"
            data-browser-address
            data-editable={canEditAddress ? 'true' : 'false'}
            aria-label="页面地址"
            placeholder={view === undefined || view.status === 'stopped'
              ? '浏览器未启动'
              : view.status === 'failed' ? '浏览器启动失败' : '输入地址并回车'}
            value={address}
            readOnly={!canEditAddress}
            spellCheck={false}
            onFocus={event => { setAddressFocused(true); event.currentTarget.select() }}
            onBlur={() => { setAddressFocused(false) }}
            onChange={event => { setAddress(event.target.value) }}
            onKeyDown={event => {
              if (event.key === 'Enter') { event.preventDefault(); submitAddress() }
              else if (event.key === 'Escape') { event.preventDefault(); addressRef.current?.blur() }
            }}
          />
        </div>
      </div>

      <div className="hhb-stage" data-browser-stage>
        <div className="hhb-viewTools">
          <div className="hhb-scaleOptions" role="group" aria-label="画面显示比例">
            <button type="button" aria-pressed={viewScale === 'fit'} data-browser-scale="fit" onClick={() => { changeViewScale('fit') }}>适应</button>
            <button type="button" aria-pressed={viewScale === 'actual'} data-browser-scale="actual" disabled={view?.status !== 'ready'} onClick={() => { changeViewScale('actual') }}>100%</button>
          </div>
          {viewScale === 'actual' && (
            <button type="button" className="hhb-panToggle" data-browser-move-view aria-pressed={panning} disabled={view?.status !== 'ready'} onClick={() => { setMovingView(!movingView); panRef.current = null }}>移动画面</button>
          )}
          <span className="hhb-readout" aria-hidden="true"><span className="hhb-readoutDot" />{viewportLabel(view)}</span>
        </div>
        <div ref={stageBodyRef} className="hhb-stageBody" data-browser-view-scroll>
          {view === undefined || view.status !== 'ready' || fit === undefined || fit.width === 0
            ? <div className="hhb-frameCanvas">{stageEmpty()}</div>
            : (
              <div className="hhb-frameCanvas">
                <div
                  className="hhb-frame"
                  data-frame-tone={tone}
                  data-input-focused={inputFocused ? 'true' : 'false'}
                  style={{ width: fit.width, height: fit.height }}
                >
                  {frameMatches && frame !== undefined
                    ? (
                      <>
                        <img
                          className="hhb-frameImage"
                          data-browser-frame
                          data-frame-revision={frame.revision}
                          data-frame-captured-at={frame.capturedAt}
                          src={frame.url}
                          alt="浏览器页面画面"
                          draggable={false}
                        />
                        <div
                          ref={overlayRef}
                          className="hhb-overlay"
                          data-browser-overlay
                          data-moving={panning ? 'true' : 'false'}
                          aria-hidden={panning ? undefined : true}
                          aria-label={panning ? '移动浏览器画面' : undefined}
                          role={panning ? 'region' : undefined}
                          tabIndex={panning ? 0 : -1}
                          onPointerDown={onPointerDown}
                          onPointerMove={event => {
                            const pan = panRef.current
                            if (!panning || pan === null || pan.pointerId !== event.pointerId) return
                            stageBodyRef.current?.scrollTo({ left: pan.left + pan.x - event.clientX, top: pan.top + pan.y - event.clientY })
                          }}
                          onPointerUp={event => {
                            if (panRef.current?.pointerId !== event.pointerId) return
                            panRef.current = null
                            event.currentTarget.releasePointerCapture(event.pointerId)
                          }}
                          onPointerCancel={() => { panRef.current = null }}
                          onLostPointerCapture={() => { panRef.current = null }}
                          onFocus={() => { if (pageInput) sinkRef.current?.focus({ preventScroll: true }) }}
                          onContextMenu={event => { event.preventDefault() }}
                        />
                      </>
                    )
                    : (
                      <div className="hhb-framePlaceholder" role="status" aria-busy="true">
                        <div className="hhb-progress"><div className="hhb-progressBar" /></div>
                        <span>正在获取页面画面…</span>
                      </div>
                    )}
                </div>
              </div>
            )}
        </div>
      </div>

      <div className="hhb-status" data-tone={tone}>
        <span className="hhb-statusRail" aria-hidden="true" />
        <div className="hhb-statusText">
          <span className="hhb-statusLabel" role="status" aria-live="polite" data-browser-status-label>
            {status === 'ready' ? controlText.label : statusText.label}
          </span>
          <span
            className="hhb-statusHint"
            data-error={actionError !== undefined ? 'true' : 'false'}
            role={actionError !== undefined ? 'alert' : undefined}
            data-browser-status-hint
          >
            {actionError !== undefined ? '操作失败：' + actionError : (view?.control === 'human' && view.status === 'ready' && !observationReady
              ? '等待新的画面，输入暂时禁用'
              : panning ? view?.control === 'human' ? '拖动或滚轮移动画面；关闭“移动画面”后可操作网页' : '拖动或滚轮移动画面；接管后可操作网页'
                : status === 'ready' ? controlText.hint : statusText.hint)}
          </span>
        </div>
        <div className="hhb-statusRight">
          <span
            className="hhb-liveDot"
            data-stream={status === 'failed' ? 'failed' : status === 'ready' ? state.stream : 'idle'}
            aria-hidden="true"
          />
          <span className="hhb-viewportText" data-browser-viewport>{viewportLabel(view)}</span>
          {view !== undefined && view.status === 'ready' && (
            <button
              type="button"
              className="hhb-controlButton"
              data-variant={controlAction.variant}
              data-browser-control-action={controlAction.kind}
              disabled={controlAction.disabled}
              onClick={startOrControl}
            >
              {controlAction.label}
            </button>
          )}
        </div>
      </div>

      <textarea
        ref={sinkRef}
        className="hhb-inputSink"
        data-browser-input-sink
        aria-label="页面键盘输入"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        tabIndex={-1}
        onKeyDown={onSinkKeyDown}
        onInput={event => { onSinkInput(event) }}
        onCompositionStart={() => { composingRef.current = true }}
        onCompositionEnd={event => {
          composingRef.current = false
          const value = event.currentTarget.value
          event.currentTarget.value = ''
          if (value !== '' && pageInput) actions.typeText(value)
        }}
        onFocus={() => { setInputFocused(true) }}
        onBlur={() => { setInputFocused(false) }}
      />
    </div>
  )
}

/** Chip title for the browser tab. */
export function BrowserTabTitle({ useTabInfo }: { readonly useTabInfo: UseSidebarRightTabInfo }): ReactNode {
  const { tab } = useTabInfo()
  return (
    <>
      <span aria-hidden="true" style={{ display: 'grid', placeItems: 'center' }}><IconBrowseOutlineRegular size={14} /></span>
      <span>{tab.title}</span>
    </>
  )
}

interface BoundaryState {
  readonly failure: string | undefined
}

/** Keep a panel rendering failure inside the panel instead of taking down the shell. */
export class BrowserPanelBoundary extends Component<{ readonly children: ReactNode }, BoundaryState> {
  state: BoundaryState = { failure: undefined }

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { failure: error instanceof Error ? error.message : String(error) }
  }

  render(): ReactNode {
    if (this.state.failure === undefined) return this.props.children
    return (
      <div className="hhb-root" data-browser-panel-error>
        <div className="hhb-stageState" role="alert">
          <span className="hhb-emptyMark" data-tone="error"><IconWarningTriangleOutlineRegular size={24} /></span>
          <h3 className="hhb-emptyTitle">浏览器面板无法显示</h3>
          <p className="hhb-emptyBody">{this.state.failure}</p>
        </div>
      </div>
    )
  }
}
