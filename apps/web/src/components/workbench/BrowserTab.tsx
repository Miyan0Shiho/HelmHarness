import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Globe,
  Play,
  Square,
  ArrowLeft,
  ArrowRight,
  RotateCw,
  Hand,
  Bot,
  Expand,
  Plus,
  X,
  Monitor,
  Smartphone,
  Maximize,
} from 'lucide-react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { clsx } from 'clsx';
import { browserStreamUrl, fetchBrowser, sendBrowserAction } from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import { decodeBrowserFrameData, isBrowserView, isFrameForView, type BrowserFrame, type BrowserView } from '@helmharness/contracts';
import {
  acceptsBrowserView, acknowledgedGesture, mayDispatch, sameBrowserPage, sameBrowserTarget,
  type Continuation, type Gesture,
} from '../../lib/browser-input.ts';
import { isImeComposing } from '../../lib/format.ts';
import { Button, HelmMark, ModalDialog } from '../ui/primitives.tsx';

type ViewportMode = 'auto' | 'desktop' | 'mobile';

const VIEWPORT_PRESETS: Readonly<Record<Exclude<ViewportMode, 'auto'>, { width: number; height: number; label: string }>> = {
  desktop: { width: 1280, height: 800, label: '桌面 1280×800' },
  mobile: { width: 390, height: 844, label: '移动 390×844' },
};

function normalizeUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function tabDisplayTitle(tab: { title: string; url: string }): string {
  if (tab.title?.trim()) return tab.title.trim();
  try {
    const u = new URL(tab.url);
    return u.hostname || tab.url;
  } catch {
    return tab.url || '新标签页';
  }
}

export function BrowserTab({ sessionId }: { readonly sessionId: string }) {
  const [view, setView] = useState<BrowserView | null>(null);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [viewportMode, setViewportMode] = useState<ViewportMode>('auto');
  const [modalOpen, setModalOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const modalStageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const modalImgRef = useRef<HTMLImageElement | null>(null);
  const imeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const modalImeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const frameRef = useRef<{ target: BrowserView; url: string; capturedAt: number } | null>(null);
  const paintedRef = useRef<BrowserView | null>(null);
  const waitForPaint = useRef<(() => void) | null>(null);
  const viewRef = useRef<BrowserView | null>(null);
  const generation = useRef(0);
  const actionQueueRef = useRef<Promise<void>>(Promise.resolve());
  const chain = useRef<Continuation | null>(null);
  const isComposingRef = useRef(false);
  const compositionTarget = useRef<BrowserView | null>(null);
  const lastResizedRef = useRef<{ width: number; height: number } | null>(null);
  const wheelBufferRef = useRef<{
    target: BrowserView; x: number; y: number; dx: number; dy: number; timer: number;
  } | null>(null);

  const clearFrame = useCallback(() => {
    if (frameRef.current) URL.revokeObjectURL(frameRef.current.url);
    frameRef.current = null;
    setFrameUrl(null);
  }, []);

  const observe = useCallback((next: BrowserView) => {
    const prev = viewRef.current;
    if (!isBrowserView(next) || !acceptsBrowserView(sessionId, prev, next)) return;
    if (!prev) setError(null);
    if (!sameBrowserTarget(prev, next)) {
      clearFrame();
      if (!prev || !sameBrowserPage(prev, next)) {
        imeInputRef.current?.blur();
        modalImeInputRef.current?.blur();
        chain.current = null;
        paintedRef.current = null;
      }
    }
    viewRef.current = next;
    setView(next);
    const editing = prev && sameBrowserPage(prev, next) && document.activeElement?.hasAttribute('data-browser-url');
    setUrlInput(old => editing ? old : next.url || '');
  }, [sessionId, clearFrame]);

  useEffect(() => {
    viewRef.current = null;
    setView(null);
    setError(null);
    setUrlInput('');
    setModalOpen(false);
    lastResizedRef.current = null;
    const abort = new AbortController();
    const disconnect = () => {
      generation.current++;
      // A replacement service restarts revision numbering at zero. Retire the
      // whole input queue and page identity before accepting a fresh baseline.
      viewRef.current = null;
      setView(null);
      setUrlInput('');
      setModalOpen(false);
      lastResizedRef.current = null;
      actionQueueRef.current = Promise.resolve();
      isComposingRef.current = false;
      compositionTarget.current = null;
      for (const sink of [imeInputRef.current, modalImeInputRef.current]) {
        if (!sink) continue;
        sink.value = '';
        sink.blur();
      }
      if (wheelBufferRef.current) window.clearTimeout(wheelBufferRef.current.timer);
      wheelBufferRef.current = null;
      chain.current = null;
      paintedRef.current = null;
      waitForPaint.current?.();
      clearFrame();
      setBusy(false);
    };
    const initialGeneration = generation.current;
    // REST can report a specific connection error, but its snapshot may
    // already belong to a previous service when the first stream opens.
    // Only the stream's own initial state can establish a usable target.
    void fetchBrowser(sessionId, abort.signal)
      .catch(err => {
        if (generation.current === initialGeneration && !viewRef.current) setError(describeError(err));
      });

    const onFrame = (evt: Event) => {
      try {
        const frame = JSON.parse((evt as MessageEvent<string>).data) as BrowserFrame;
        const target = viewRef.current;
        if (!target || !isFrameForView(frame, target)
          || (frameRef.current && frame.capturedAt <= frameRef.current.capturedAt)) return;
        const bytes = decodeBrowserFrameData(frame);
        if (!bytes) return;
        const url = URL.createObjectURL(new Blob([bytes.buffer as ArrayBuffer], { type: frame.mimeType }));
        if (frameRef.current) URL.revokeObjectURL(frameRef.current.url);
        frameRef.current = { target, url, capturedAt: frame.capturedAt };
        setFrameUrl(url);
      } catch { /* ignore malformed events */ }
    };

    // Each EventSource owns its callbacks. A retired stream can deliver a
    // late frame with the same page and revision as the next connection.
    let stream: EventSource;
    let retry: number | undefined;
    let delay = 1000;
    const connect = () => {
      if (abort.signal.aborted) return;
      const epoch = generation.current;
      const es = new EventSource(browserStreamUrl(sessionId));
      stream = es;
      es.addEventListener('error', () => {
        if (epoch !== generation.current) return;
        es.close();
        disconnect();
        retry = window.setTimeout(connect, delay);
        delay = Math.min(10_000, delay * 2);
      });
      es.addEventListener('state', evt => {
        if (epoch !== generation.current) return;
        try {
          observe(JSON.parse((evt as MessageEvent<string>).data) as BrowserView);
          if (viewRef.current) delay = 1000;
        } catch { /* ignore malformed events */ }
      });
      es.addEventListener('frame', evt => {
        if (epoch === generation.current) onFrame(evt);
      });
    };
    connect();

    return () => {
      abort.abort();
      window.clearTimeout(retry);
      stream.close();
      disconnect();
    };
  }, [sessionId, observe, clearFrame]);

  const measureStage = useCallback(() => {
    const el = modalOpen ? modalStageRef.current : stageRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const width = Math.max(320, Math.min(1920, Math.round(rect.width)));
    const height = Math.max(240, Math.min(1200, Math.round(rect.height)));
    return { width, height };
  }, [modalOpen]);

  // Capture the identity in the event handler, never when a queued operation
  // gets its turn. The server independently rechecks these fields on dispatch.
  const sendAction = useCallback((
    kind: string,
    extra: Record<string, unknown> = {},
    opts: {
      needsRevision?: boolean; needsPage?: boolean; silent?: boolean;
      gesture?: Gesture; target?: BrowserView | null;
    } = {},
  ): Promise<void> => {
    const input = kind === 'type' || kind === 'key' || kind === 'click' || kind === 'scroll';
    const captured = opts.target === undefined ? (input ? paintedRef.current : viewRef.current) : opts.target;
    const epoch = generation.current;
    const stale = () => {
      if (kind !== 'resize') setError('浏览器画面已变化，操作未发送。请核对页面后重试。');
    };
    if (input && (!captured || !captured.pageId || captured.control !== 'human')) {
      stale();
      return Promise.resolve();
    }
    const task = async () => {
      if (epoch !== generation.current) return;
      const cur = viewRef.current;
      const continuation = kind === 'key' ? 'typing' : opts.gesture;
      if (!mayDispatch(captured, cur, continuation, chain.current)) return stale();
      const visible = () => {
        const img = modalImgRef.current ?? imgRef.current;
        return !!img && img.complete && img.getClientRects().length > 0
          && img.currentSrc === frameRef.current?.url && sameBrowserTarget(cur, paintedRef.current)
          && sameBrowserTarget(cur, frameRef.current.target);
      };
      if (input && !visible() && continuation) {
        // The state event often beats both the HTTP acknowledgement and the
        // image decode. Never assume a matching acknowledgement is a frame.
        await new Promise<void>(resolve => {
          const finish = () => {
            window.clearTimeout(timer);
            waitForPaint.current = null;
            resolve();
          };
          const timer = window.setTimeout(finish, 1500);
          waitForPaint.current = finish;
        });
      }
      if (epoch !== generation.current) return;
      if (!sameBrowserTarget(cur, viewRef.current) || (input && !visible())) return stale();
      if (!opts.silent) {
        setBusy(true);
        setError(null);
      }
      const previous = chain.current;
      chain.current = null;
      try {
        const body: Record<string, unknown> = {
          requestId: crypto.randomUUID(),
          kind,
          ...(opts.needsRevision && cur ? { revision: cur.revision } : {}),
          ...(opts.needsPage && cur?.pageId ? { pageId: cur.pageId } : {}),
          ...extra,
        };
        const res = await sendBrowserAction(sessionId, body);
        if (epoch !== generation.current) return;
        if (res.requestId !== body.requestId || (res.view && res.view.sessionId !== sessionId)) return stale();
        if (res.view) observe(res.view);
        if (res.accepted && sameBrowserTarget(res.view, viewRef.current)) {
          chain.current = acknowledgedGesture(previous, opts.gesture, cur, res.view);
        } else if (!res.accepted && (input || !opts.silent)) {
          setError(res.error.message);
        }
      } catch (err) {
        if (epoch === generation.current && (input || !opts.silent)) setError(describeError(err));
      } finally {
        if (epoch === generation.current && !opts.silent) setBusy(false);
      }
    };
    const next = actionQueueRef.current.then(task, task);
    actionQueueRef.current = next;
    return next;
  }, [sessionId, observe]);

  const syncViewport = useCallback((width: number, height: number) => {
    const cur = viewRef.current;
    if (!cur || cur.status !== 'ready') return;
    const prev = lastResizedRef.current ?? cur.viewport;
    if (Math.abs(prev.width - width) < 16 && Math.abs(prev.height - height) < 16) return;
    lastResizedRef.current = { width, height };
    void sendAction('resize', { width, height }, { silent: true });
  }, [sendAction]);

  // Dynamic ResizeObserver — adapts remote Chrome viewport to the panel/modal size in `auto` mode
  useEffect(() => {
    const status = view?.status;
    if (status !== 'ready') return;
    if (viewportMode !== 'auto') {
      const preset = VIEWPORT_PRESETS[viewportMode];
      syncViewport(preset.width, preset.height);
      return;
    }
    let ro: ResizeObserver | null = null;
    let timer: number | null = null;
    const raf = window.requestAnimationFrame(() => {
      const el = modalOpen ? modalStageRef.current : stageRef.current;
      if (!el) return;

      const schedule = () => {
        if (timer !== null) window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          timer = null;
          const size = measureStage();
          if (size) syncViewport(size.width, size.height);
        }, 220);
      };
      schedule();

      ro = new ResizeObserver(schedule);
      ro.observe(el);
    });
    return () => {
      window.cancelAnimationFrame(raf);
      ro?.disconnect();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [view?.status, viewportMode, modalOpen, measureStage, syncViewport]);

  const sendControl = (
    kind: string, extra: Record<string, unknown> = {}, options: { needsRevision?: boolean; needsPage?: boolean } = {},
  ) => sendAction(kind, extra, { ...options, target: view });

  const handleStart = () => {
    const initialViewport = viewportMode === 'auto'
      ? measureStage()
      : { width: VIEWPORT_PRESETS[viewportMode].width, height: VIEWPORT_PRESETS[viewportMode].height };
    if (!initialViewport) return;
    lastResizedRef.current = initialViewport;
    void sendControl('start', { viewport: initialViewport });
  };

  // Exact coordinate mapping accounting for `object-contain` letterboxing
  const mapPointerCoords = useCallback((clientX: number, clientY: number, img: HTMLImageElement | null) => {
    const cur = viewRef.current;
    if (!cur || !img || !img.complete || img.currentSrc !== frameRef.current?.url
      || !sameBrowserTarget(cur, paintedRef.current)) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const natW = img.naturalWidth || cur.viewport.width;
    const natH = img.naturalHeight || cur.viewport.height;
    if (natW <= 0 || natH <= 0) return null;
    const scale = Math.min(rect.width / natW, rect.height / natH);
    const drawW = natW * scale;
    const drawH = natH * scale;
    const offsetX = (rect.width - drawW) / 2;
    const offsetY = (rect.height - drawH) / 2;
    const relX = (clientX - rect.left - offsetX) / drawW;
    const relY = (clientY - rect.top - offsetY) / drawH;
    if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return null;
    const x = Math.max(0, Math.min(cur.viewport.width, Math.round(relX * cur.viewport.width)));
    const y = Math.max(0, Math.min(cur.viewport.height, Math.round(relY * cur.viewport.height)));
    return { x, y };
  }, []);

  const focusImeSink = useCallback((inModal: boolean) => {
    const sink = inModal ? modalImeInputRef.current : imeInputRef.current;
    sink?.focus({ preventScroll: true });
  }, []);

  // Attach non-passive wheel listener so preventDefault() blocks outer page scroll cleanly
  useEffect(() => {
    const stageEl = modalOpen ? modalStageRef.current : stageRef.current;
    if (!stageEl) return;
    const onWheel = (e: WheelEvent) => {
      const cur = viewRef.current;
      if (!cur || cur.status !== 'ready' || cur.control !== 'human') return;
      const img = modalOpen ? modalImgRef.current : imgRef.current;
      const pt = mapPointerCoords(e.clientX, e.clientY, img);
      if (!pt) return;
      e.preventDefault();
      const target = paintedRef.current;
      if (!target || !sameBrowserTarget(cur, target)) return;
      let buf = wheelBufferRef.current;
      if (!buf || !sameBrowserTarget(target, buf.target)) {
        if (buf) window.clearTimeout(buf.timer);
        const timer = window.setTimeout(() => {
          const pending = wheelBufferRef.current;
          if (!pending || timer !== pending.timer) return;
          wheelBufferRef.current = null;
          const { x, y, dx, dy } = pending;
          void sendAction(
            'scroll',
            { x, y, deltaX: Math.round(dx), deltaY: Math.round(dy) },
            { needsRevision: true, needsPage: true, silent: true, gesture: 'scroll', target },
          );
        }, 65);
        buf = { target, timer, x: 0, y: 0, dx: 0, dy: 0 };
        wheelBufferRef.current = buf;
      }
      buf.x = pt.x;
      buf.y = pt.y;
      buf.dx += e.deltaX;
      buf.dy += e.deltaY;
    };
    stageEl.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      stageEl.removeEventListener('wheel', onWheel);
      if (wheelBufferRef.current) window.clearTimeout(wheelBufferRef.current.timer);
      wheelBufferRef.current = null;
    };
  }, [modalOpen, view?.status, view?.control, mapPointerCoords, sendAction]);

  const collectModifiers = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => {
    const mods: string[] = [];
    if (e.altKey) mods.push('Alt');
    if (e.ctrlKey) mods.push('Control');
    if (e.metaKey) mods.push('Meta');
    if (e.shiftKey) mods.push('Shift');
    return mods;
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLImageElement>, inModal: boolean) => {
    const cur = viewRef.current;
    if (!cur || cur.status !== 'ready' || cur.control !== 'human') return;
    focusImeSink(inModal);
    const pt = mapPointerCoords(e.clientX, e.clientY, e.currentTarget);
    if (!pt) return;
    const modifiers = collectModifiers(e);
    const clickCount = Math.min(3, Math.max(1, e.detail || 1));
    void sendAction(
      'click',
      {
        x: pt.x,
        y: pt.y,
        button: e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left',
        clickCount,
        ...(modifiers.length > 0 ? { modifiers } : {}),
      },
      { needsRevision: true, needsPage: true, silent: true },
    );
  };

  const handleImeKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const cur = viewRef.current;
    if (!cur || cur.status !== 'ready' || cur.control !== 'human') return;
    if (isComposingRef.current || isImeComposing(e)) return;
    // Allow native Cmd/Ctrl+V paste event to fire
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v') return;
    const special = ['Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'];
    if (special.includes(e.key) || e.metaKey || e.ctrlKey) {
      e.preventDefault();
      const modifiers = collectModifiers(e);
      void sendAction(
        'key',
        { key: e.key, ...(modifiers.length > 0 ? { modifiers } : {}) },
        { needsRevision: true, needsPage: true, silent: true },
      );
    }
  };

  const handleImeInput = (e: React.FormEvent<HTMLTextAreaElement>) => {
    if (isComposingRef.current) return;
    const text = e.currentTarget.value;
    e.currentTarget.value = '';
    if (!text) return;
    const cur = viewRef.current;
    if (!cur || cur.status !== 'ready' || cur.control !== 'human') return;
    void sendAction('type', { text }, { needsRevision: true, needsPage: true, silent: true, gesture: 'typing' });
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const cur = viewRef.current;
    if (!cur || cur.status !== 'ready' || cur.control !== 'human') return;
    const text = e.clipboardData.getData('text/plain');
    if (!text) return;
    e.preventDefault();
    void sendAction('type', { text }, { needsRevision: true, needsPage: true, silent: true });
  };

  const handleCompositionStart = () => {
    isComposingRef.current = true;
    compositionTarget.current = paintedRef.current;
  };

  const handleCompositionEnd = (e: React.CompositionEvent<HTMLTextAreaElement>) => {
    isComposingRef.current = false;
    const text = e.currentTarget.value || e.data;
    e.currentTarget.value = '';
    const target = compositionTarget.current;
    compositionTarget.current = null;
    if (text && target) {
      void sendAction('type', { text }, { needsRevision: true, needsPage: true, silent: true, target, gesture: 'typing' });
    }
  };

  const status = view?.status ?? 'connecting';
  const isHuman = view?.control === 'human';
  const tabs = view?.tabs ?? [];

  const viewportLabel = viewportMode === 'auto'
    ? '自适应'
    : viewportMode === 'desktop'
      ? '桌面'
      : '移动';

  const renderChrome = (inModal: boolean) => (
    <div className="border-b border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] shrink-0">
      {/* Multi-Tab Strip (when browser is ready) */}
      {status === 'ready' && tabs.length > 0 && (
        <div className="flex items-center gap-1 px-2 pt-1.5 pb-0.5 overflow-x-auto no-scrollbar border-b border-[var(--hh-border)]">
          {tabs.map(tab => (
            <div
              key={tab.id}
              className={clsx(
                'group flex items-center gap-1.5 max-w-[160px] h-7 px-2 rounded-t-[6px] text-[12px] shrink-0 transition-colors',
                tab.active
                  ? 'bg-[var(--hh-bg-canvas)] text-[var(--hh-text-primary)] font-medium border border-b-0 border-[var(--hh-border)]'
                  : 'text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
              )}
            >
              <button
                type="button"
                disabled={!isHuman || tab.active}
                onClick={() => { void sendControl('select-tab', { tabId: tab.id }, { needsRevision: true }); }}
                title={tab.url || tab.title}
                className="truncate flex-1 text-left cursor-pointer disabled:cursor-default"
              >
                {tabDisplayTitle(tab)}
              </button>
              {isHuman && tabs.length > 1 && (
                <button
                  type="button"
                  aria-label="关闭标签页"
                  onClick={() => { void sendControl('close-tab', { tabId: tab.id }, { needsRevision: true }); }}
                  className="p-0.5 rounded hover:bg-[var(--hh-bg-muted)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer shrink-0"
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              )}
            </div>
          ))}
          {isHuman && (
            <button
              type="button"
              onClick={() => { void sendControl('new-tab', {}, { needsRevision: true }); }}
              title="新建标签页"
              aria-label="新建标签页"
              className="p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Single Cohesive Browser Bar */}
      <div className="px-2.5 py-2 flex items-center gap-1.5">
        {status === 'ready' ? (
          <>
            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                disabled={!isHuman || busy}
                onClick={() => { void sendControl('back', {}, { needsRevision: true, needsPage: true }); }}
                className="p-1.5 rounded-[6px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-35 cursor-pointer"
                title="后退"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={!isHuman || busy}
                onClick={() => { void sendControl('forward', {}, { needsRevision: true, needsPage: true }); }}
                className="p-1.5 rounded-[6px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-35 cursor-pointer"
                title="前进"
              >
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={!isHuman || busy}
                onClick={() => { void sendControl('reload', {}, { needsRevision: true, needsPage: true }); }}
                className="p-1.5 rounded-[6px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-35 cursor-pointer"
                title="刷新"
              >
                <RotateCw className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Integrated Address Bar */}
            <input
              type="text"
              data-browser-url
              value={urlInput}
              readOnly={!isHuman}
              onChange={e => setUrlInput(e.target.value)}
              onKeyDown={e => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter' && isHuman && urlInput.trim()) {
                  const target = normalizeUrlInput(urlInput);
                  setUrlInput(target);
                  void sendControl('navigate', { url: target }, { needsRevision: true, needsPage: true });
                }
              }}
              placeholder={isHuman ? '输入网址并按 Enter…' : '当前由 Agent 控制'}
              className="flex-1 min-w-0 h-7 px-2.5 rounded-[6px] bg-[var(--hh-bg-surface)] border border-[var(--hh-border)] text-[12px] font-mono text-[var(--hh-text-primary)] placeholder:text-[var(--hh-text-tertiary)] focus:outline-none focus:border-[var(--hh-border-strong)]"
            />

            {/* Viewport Ratio Switcher (Adaptive / Desktop / Mobile) */}
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  title={`视口比例：${viewportLabel}${view?.viewport ? ` (${view.viewport.width}×${view.viewport.height})` : ''}`}
                  className="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[11px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer shrink-0"
                >
                  {viewportMode === 'auto' ? <Maximize className="w-3 h-3" /> : viewportMode === 'desktop' ? <Monitor className="w-3 h-3" /> : <Smartphone className="w-3 h-3" />}
                  <span className="hidden sm:inline">{viewportLabel}</span>
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={4}
                  className="z-50 min-w-[168px] rounded-[8px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] p-1 shadow-[var(--hh-shadow-md)]"
                >
                  {([
                    { id: 'auto' as const, label: '自适应面板', desc: '随窗口宽度实时重排' },
                    { id: 'desktop' as const, label: '桌面 1280×800', desc: '固定宽屏比例' },
                    { id: 'mobile' as const, label: '移动 390×844', desc: '手机竖屏比例' },
                  ]).map(item => (
                    <DropdownMenu.Item
                      key={item.id}
                      onSelect={() => setViewportMode(item.id)}
                      className={clsx(
                        'px-2.5 py-1.5 rounded-[5px] text-[12px] cursor-pointer outline-none',
                        viewportMode === item.id
                          ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] font-medium'
                          : 'text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] hover:text-[var(--hh-text-primary)]',
                      )}
                    >
                      <div>{item.label}</div>
                      <div className="text-[11px] text-[var(--hh-text-tertiary)]">{item.desc}</div>
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>

            {/* Takeover / Release Toggle */}
            {isHuman ? (
              <Button size="xs" variant="secondary" disabled={busy} onClick={() => { void sendControl('release', {}, { needsRevision: true }); }}>
                <Bot className="w-3 h-3" /> 归还
              </Button>
            ) : (
              <Button size="xs" variant="primary" disabled={busy} onClick={() => { void sendControl('takeover', {}, { needsRevision: true }); }}>
                <Hand className="w-3 h-3" /> 接管
              </Button>
            )}

            {!inModal && (
              <button
                type="button"
                onClick={() => setModalOpen(true)}
                title="放大窗口"
                className="p-1.5 rounded-[6px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer shrink-0"
              >
                <Expand className="w-3.5 h-3.5" />
              </button>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={() => { void sendControl('close'); }}
              title="关闭浏览器"
              className="p-1.5 rounded-[6px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-err)] hover:bg-[var(--hh-err-bg)] cursor-pointer shrink-0"
            >
              <Square className="w-3 h-3" />
            </button>
          </>
        ) : (
          <div className="w-full flex items-center justify-between gap-2">
            <span className="text-[12px] text-[var(--hh-text-secondary)]">
              {status === 'connecting' ? '正在连接共享浏览器…' : status === 'starting' ? '正在启动浏览器…' : status === 'failed' ? '浏览器异常停止' : '内置共享浏览器'}
            </span>
            <Button size="xs" variant="primary" disabled={busy || !view || status === 'starting'} onClick={handleStart}>
              <Play className="w-3 h-3" /> 启动浏览器
            </Button>
          </div>
        )}
      </div>
    </div>
  );

  const renderViewport = (
    refObj: React.MutableRefObject<HTMLDivElement | null>,
    imageRefObj: React.MutableRefObject<HTMLImageElement | null>,
    imeRefObj: React.MutableRefObject<HTMLTextAreaElement | null>,
    inModal: boolean,
  ) => (
    <div
      ref={refObj}
      onClick={() => { if (status === 'ready' && isHuman) focusImeSink(inModal); }}
      className={clsx(
        'flex-1 min-h-0 overflow-hidden bg-[var(--hh-bg-canvas)] flex items-center justify-center relative focus:outline-none',
        status === 'ready' && isHuman && 'ring-2 ring-inset ring-[var(--hh-warn-border)]',
        inModal && 'h-[72vh] rounded-[8px] border border-[var(--hh-border)]',
      )}
    >
      {/* Retire the IME element on disconnect so a delayed native input
          event cannot target the next connection's keyboard bridge. */}
      {view && (
        <textarea
          ref={imeRefObj}
          aria-label="浏览器键盘输入桥接"
          tabIndex={status === 'ready' && isHuman ? 0 : -1}
          onKeyDown={handleImeKeyDown}
          onInput={handleImeInput}
          onPaste={handlePaste}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          className="sr-only fixed top-0 left-0 w-px h-px opacity-0 pointer-events-none"
        />
      )}
      {status === 'ready' && frameUrl ? (
        <img
          key={view?.revision}
          ref={imageRefObj}
          src={frameUrl}
          onLoad={e => {
            const frame = frameRef.current;
            if (!frame || frame.url !== e.currentTarget.currentSrc || inModal !== modalOpen
              || !sameBrowserTarget(frame.target, viewRef.current)) return;
            paintedRef.current = frame.target;
            waitForPaint.current?.();
          }}
          alt={view?.title || '浏览器画面'}
          onClick={e => handleCanvasClick(e, inModal)}
          onContextMenu={e => {
            if (isHuman) {
              e.preventDefault();
              handleCanvasClick(e, inModal);
            }
          }}
          draggable={false}
          className={clsx(
            'select-none block',
            viewportMode === 'auto' ? 'w-full h-full object-contain' : 'max-w-full max-h-full object-contain shadow-[var(--hh-shadow-sm)] border border-[var(--hh-border)]',
            isHuman ? 'cursor-pointer' : 'cursor-default',
          )}
        />
      ) : (
        <div className="text-center space-y-2.5 max-w-[260px] px-4">
          {status === 'connecting' || status === 'starting' || status === 'ready' ? (
            <HelmMark size={24} calibrating className="text-[var(--hh-accent)] mx-auto" />
          ) : (
            <Globe className="w-7 h-7 text-[var(--hh-text-tertiary)] mx-auto opacity-55" />
          )}
          <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">
            {status === 'connecting' ? '等待服务确认浏览器状态…' : status === 'starting'
              ? '正在启动浏览器…'
              : status === 'ready'
                ? '等待页面渲染…'
                : '共享浏览器未启动'}
          </div>
          <p className="text-[12px] text-[var(--hh-text-tertiary)] m-0">
            视口随面板尺寸自动适配，可随时接管登录、滚动或切换桌面/移动比例。
          </p>
        </div>
      )}
    </div>
  );

  return (
    <div className="h-full flex flex-col bg-[var(--hh-bg-canvas)]" data-browser-tab>
      {renderChrome(false)}

      {error && (
        <div role="alert" className="px-3 py-1.5 text-[12px] text-[var(--hh-err)] bg-[var(--hh-err-bg)] border-b border-[var(--hh-border)] shrink-0">
          {error}
        </div>
      )}

      {renderViewport(stageRef, imgRef, imeInputRef, false)}

      {status === 'ready' && (
        <div className="px-3 py-1 border-t border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] text-[11px] text-[var(--hh-text-tertiary)] flex items-center justify-between gap-2 shrink-0">
          <span className="truncate">
            {isHuman ? '已接管 · 支持点击、滚轮、粘贴与输入' : 'Agent 控制中 · 点击「接管」可手动操作'}
          </span>
          {view?.viewport && (
            <span className="tabular-nums font-mono shrink-0">
              {view.viewport.width}×{view.viewport.height}
            </span>
          )}
        </div>
      )}

      {/* Spacious Full-Window Browser Modal */}
      <ModalDialog
        open={modalOpen && status === 'ready'}
        onOpenChange={setModalOpen}
        title={view?.title || '共享浏览器'}
        maxWidth="max-w-5xl"
      >
        <div className="flex flex-col overflow-hidden rounded-[8px] border border-[var(--hh-border)]">
          {renderChrome(true)}
          {renderViewport(modalStageRef, modalImgRef, modalImeInputRef, true)}
        </div>
      </ModalDialog>
    </div>
  );
}
