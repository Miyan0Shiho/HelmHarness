import React, { useEffect, useRef, useState } from 'react';
import {
  Globe,
  Play,
  Square,
  ArrowLeft,
  ArrowRight,
  RotateCw,
  Hand,
  Bot,
  Maximize2,
  Minimize2,
  Expand,
} from 'lucide-react';
import { clsx } from 'clsx';
import { browserStreamUrl, fetchBrowser, sendBrowserAction } from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type { BrowserFrame, BrowserView } from '../../api/types.ts';
import { Badge, Button, Input, ModalDialog } from '../ui/primitives.tsx';

export function BrowserTab({ sessionId }: { readonly sessionId: string }) {
  const [view, setView] = useState<BrowserView | null>(null);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [fitMode, setFitMode] = useState<'fit' | 'actual'>('fit');
  const [modalOpen, setModalOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const viewRef = useRef<BrowserView | null>(null);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  useEffect(() => {
    setView(null);
    setError(null);
    setUrlInput('');
    setModalOpen(false);
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
      setFrameUrl(null);
    }

    const abort = new AbortController();
    void fetchBrowser(sessionId, abort.signal)
      .then(v => {
        if (!abort.signal.aborted) {
          setView(v);
          setUrlInput(v.url || '');
        }
      })
      .catch(err => {
        if (!abort.signal.aborted) setError(describeError(err));
      });

    const es = new EventSource(browserStreamUrl(sessionId));
    es.addEventListener('state', evt => {
      try {
        const next = JSON.parse((evt as MessageEvent<string>).data) as BrowserView;
        if (next.sessionId !== sessionId) return;
        setView(next);
        setUrlInput(prev => (document.activeElement?.getAttribute('data-browser-url') ? prev : next.url || ''));
      } catch { /* ignore */ }
    });
    es.addEventListener('frame', evt => {
      try {
        const frame = JSON.parse((evt as MessageEvent<string>).data) as BrowserFrame;
        const cur = viewRef.current;
        if (cur && cur.pageId && frame.pageId !== cur.pageId) return;
        const bin = atob(frame.data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        const blob = new Blob([bytes], { type: frame.mimeType });
        const nextUrl = URL.createObjectURL(blob);
        if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = nextUrl;
        setFrameUrl(nextUrl);
      } catch { /* ignore */ }
    });

    return () => {
      abort.abort();
      es.close();
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, [sessionId]);

  const act = async (payload: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const res = await sendBrowserAction(sessionId, {
        requestId: crypto.randomUUID(),
        ...(view ? { expectedRevision: view.revision, pageId: view.pageId ?? undefined } : {}),
        ...payload,
      });
      setView(res.view);
      if (!res.accepted && res.error) setError(res.error.message);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLImageElement>) => {
    if (!view || view.status !== 'ready' || view.control !== 'human') return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.round(((e.clientX - rect.left) / rect.width) * view.viewport.width);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * view.viewport.height);
    void act({ kind: 'click', x, y, button: 'left' });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!view || view.status !== 'ready' || view.control !== 'human') return;
    if (e.nativeEvent.isComposing) return;
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      void act({ kind: 'type', text: e.key });
      return;
    }
    if (['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      void act({ kind: 'key', key: e.key });
    }
  };

  const status = view?.status ?? 'stopped';
  const isHuman = view?.control === 'human';

  const renderNavBar = (inModal: boolean) => (
    <div className="flex items-center gap-1">
      <button
        type="button"
        disabled={!isHuman || busy}
        onClick={() => { void act({ kind: 'back' }); }}
        className="p-1.5 rounded-[6px] text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-35 cursor-pointer"
        title="后退"
      >
        <ArrowLeft className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        disabled={!isHuman || busy}
        onClick={() => { void act({ kind: 'forward' }); }}
        className="p-1.5 rounded-[6px] text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-35 cursor-pointer"
        title="前进"
      >
        <ArrowRight className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        disabled={!isHuman || busy}
        onClick={() => { void act({ kind: 'reload' }); }}
        className="p-1.5 rounded-[6px] text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-35 cursor-pointer"
        title="刷新"
      >
        <RotateCw className="w-3.5 h-3.5" />
      </button>
      <Input
        data-browser-url
        value={urlInput}
        disabled={!isHuman}
        onChange={e => setUrlInput(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && urlInput.trim()) {
            void act({ kind: 'navigate', url: urlInput.trim() });
          }
        }}
        placeholder="输入网址并按 Enter…"
        className="h-7 text-[12px] font-mono flex-1"
      />
      {!inModal && (
        <>
          <button
            type="button"
            onClick={() => setFitMode(m => (m === 'fit' ? 'actual' : 'fit'))}
            title={fitMode === 'fit' ? '原始尺寸' : '适应窗口'}
            className="p-1.5 rounded-[6px] hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-secondary)] cursor-pointer"
          >
            {fitMode === 'fit' ? <Maximize2 className="w-3.5 h-3.5" /> : <Minimize2 className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => setModalOpen(true)}
            title="大图窗口操作"
            className="p-1.5 rounded-[6px] hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-secondary)] cursor-pointer"
          >
            <Expand className="w-3.5 h-3.5" />
          </button>
        </>
      )}
    </div>
  );

  return (
    <div className="h-full flex flex-col" data-browser-tab>
      <div className="px-3 py-2.5 border-b border-[var(--hh-border)] space-y-2 shrink-0">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <Badge tone={status === 'ready' ? 'ok' : status === 'failed' ? 'err' : 'neutral'}>
              {status === 'ready' ? '已启动' : status === 'starting' ? '启动中' : status === 'failed' ? '异常' : '未启动'}
            </Badge>
            {status === 'ready' && (
              <Badge tone={isHuman ? 'warn' : 'neutral'}>
                {isHuman ? '人工接管' : 'Agent 控制'}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-1">
            {status === 'stopped' || status === 'failed' ? (
              <Button size="xs" variant="primary" disabled={busy} onClick={() => { void act({ kind: 'start' }); }}>
                <Play className="w-3 h-3" /> 启动浏览器
              </Button>
            ) : (
              <>
                {isHuman ? (
                  <Button size="xs" variant="secondary" disabled={busy} onClick={() => { void act({ kind: 'release' }); }}>
                    <Bot className="w-3 h-3" /> 归还 Agent
                  </Button>
                ) : (
                  <Button size="xs" variant="primary" disabled={busy} onClick={() => { void act({ kind: 'takeover' }); }}>
                    <Hand className="w-3 h-3" /> 接管操作
                  </Button>
                )}
                <Button size="xs" variant="ghost" disabled={busy} onClick={() => { void act({ kind: 'close' }); }} title="关闭浏览器">
                  <Square className="w-3 h-3" />
                </Button>
              </>
            )}
          </div>
        </div>

        {status === 'ready' && renderNavBar(false)}
      </div>

      {error && <div role="alert" className="px-3 py-1.5 text-[12px] text-[var(--hh-err)] border-b border-[var(--hh-border)]">{error}</div>}

      <div
        tabIndex={0}
        onKeyDown={handleKeyDown}
        className={clsx(
          'flex-1 overflow-auto bg-[var(--hh-bg-subtle)] flex flex-col items-center justify-center p-2.5 focus:outline-none',
          status === 'ready' && isHuman && 'ring-2 ring-inset ring-[var(--hh-warn-border)]',
        )}
      >
        {status === 'ready' && frameUrl ? (
          <img
            src={frameUrl}
            alt={view?.title || '浏览器画面'}
            onClick={handleCanvasClick}
            className={clsx(
              'rounded-[6px] border shadow-[var(--hh-shadow-sm)]',
              isHuman ? 'border-[var(--hh-warn-border)] cursor-crosshair' : 'border-[var(--hh-border)] cursor-default',
              fitMode === 'fit' ? 'max-w-full max-h-full object-contain' : 'max-w-none',
            )}
          />
        ) : (
          <div className="text-center space-y-2 max-w-[240px] px-4">
            <Globe className="w-7 h-7 text-[var(--hh-text-tertiary)] mx-auto opacity-55" />
            <div className="text-[12px] font-medium text-[var(--hh-text-secondary)]">
              {status === 'ready' ? '等待画面…' : '共享浏览器未启动'}
            </div>
            <p className="text-[12px] text-[var(--hh-text-tertiary)] m-0">
              启动后与 Agent 共用页面，可随时接管登录或放大窗口操作。
            </p>
          </div>
        )}
      </div>

      {status === 'ready' && isHuman && (
        <div className="px-3 py-1.5 border-t border-[var(--hh-border)] bg-[var(--hh-bg-canvas)] text-[11px] text-[var(--hh-text-tertiary)] flex items-center justify-between shrink-0">
          <span>可直接点击画面或键盘输入</span>
          <button
            type="button"
            onClick={() => setModalOpen(true)}
            className="text-[var(--hh-text-primary)] hover:underline cursor-pointer"
          >
            放大窗口
          </button>
        </div>
      )}

      {/* Spacious Modal View for Comfortable Human Login / Interaction */}
      <ModalDialog
        open={modalOpen && status === 'ready'}
        onOpenChange={setModalOpen}
        title={view?.title || '共享浏览器'}
        description={isHuman ? '当前由你接管，可直接点击页面或键盘输入。' : '当前由 Agent 控制，点击右上角可切换接管。'}
        maxWidth="max-w-5xl"
      >
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex-1 min-w-[260px]">{renderNavBar(true)}</div>
            <div className="flex items-center gap-1.5 shrink-0">
              {isHuman ? (
                <Button size="xs" variant="secondary" disabled={busy} onClick={() => { void act({ kind: 'release' }); }}>
                  <Bot className="w-3 h-3" /> 归还 Agent
                </Button>
              ) : (
                <Button size="xs" variant="primary" disabled={busy} onClick={() => { void act({ kind: 'takeover' }); }}>
                  <Hand className="w-3 h-3" /> 接管操作
                </Button>
              )}
            </div>
          </div>
          <div
            tabIndex={0}
            onKeyDown={handleKeyDown}
            className={clsx(
              'rounded-[8px] bg-[var(--hh-bg-subtle)] p-2 flex items-center justify-center min-h-[420px] focus:outline-none',
              isHuman && 'ring-2 ring-[var(--hh-warn-border)]',
            )}
          >
            {frameUrl ? (
              <img
                src={frameUrl}
                alt={view?.title || '浏览器画面'}
                onClick={handleCanvasClick}
                className={clsx(
                  'max-h-[68vh] max-w-full object-contain rounded-[4px] border border-[var(--hh-border)]',
                  isHuman ? 'cursor-crosshair' : 'cursor-default',
                )}
              />
            ) : (
              <div className="text-[12px] text-[var(--hh-text-tertiary)]">等待画面…</div>
            )}
          </div>
        </div>
      </ModalDialog>
    </div>
  );
}
