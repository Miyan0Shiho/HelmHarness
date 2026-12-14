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
} from 'lucide-react';
import { browserStreamUrl, fetchBrowser, sendBrowserAction } from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type { BrowserFrame, BrowserView } from '../../api/types.ts';
import { Badge, Button, Input } from '../ui/primitives.tsx';

export function BrowserTab({ sessionId }: { readonly sessionId: string }) {
  const [view, setView] = useState<BrowserView | null>(null);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [fitMode, setFitMode] = useState<'fit' | 'actual'>('fit');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const viewRef = useRef<BrowserView | null>(null);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  useEffect(() => {
    setView(null);
    setError(null);
    setUrlInput('');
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
    const img = imgRef.current;
    if (!img) return;
    const rect = img.getBoundingClientRect();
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

  return (
    <div className="h-full flex flex-col" data-browser-tab>
      {/* Toolbar */}
      <div className="p-2.5 border-b border-[var(--hh-border)] space-y-2 shrink-0">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <Badge tone={status === 'ready' ? 'ok' : status === 'failed' ? 'err' : 'neutral'}>
              {status === 'ready' ? '已启动' : status === 'starting' ? '启动中' : status === 'failed' ? '异常' : '未启动'}
            </Badge>
            {status === 'ready' && (
              <Badge tone={isHuman ? 'warn' : 'accent'}>
                {isHuman ? '人类接管中' : 'Agent 控制'}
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

        {status === 'ready' && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={!isHuman || busy}
              onClick={() => { void act({ kind: 'back' }); }}
              className="p-1.5 rounded-md hover:bg-[var(--hh-bg-hover)] disabled:opacity-40 cursor-pointer"
              title="后退"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={!isHuman || busy}
              onClick={() => { void act({ kind: 'forward' }); }}
              className="p-1.5 rounded-md hover:bg-[var(--hh-bg-hover)] disabled:opacity-40 cursor-pointer"
              title="前进"
            >
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={!isHuman || busy}
              onClick={() => { void act({ kind: 'reload' }); }}
              className="p-1.5 rounded-md hover:bg-[var(--hh-bg-hover)] disabled:opacity-40 cursor-pointer"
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
              className="h-7 text-xs font-mono flex-1"
            />
            <button
              type="button"
              onClick={() => setFitMode(m => (m === 'fit' ? 'actual' : 'fit'))}
              title={fitMode === 'fit' ? '切换 100% 原始尺寸' : '自适应画布'}
              className="p-1.5 rounded-md hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-secondary)] cursor-pointer"
            >
              {fitMode === 'fit' ? <Maximize2 className="w-3.5 h-3.5" /> : <Minimize2 className="w-3.5 h-3.5" />}
            </button>
          </div>
        )}
      </div>

      {error && <div role="alert" className="px-3 py-1.5 text-xs text-[var(--hh-err)] border-b border-[var(--hh-border)]">{error}</div>}

      {/* Viewport Canvas */}
      <div
        tabIndex={0}
        onKeyDown={handleKeyDown}
        className="flex-1 overflow-auto bg-[var(--hh-bg-subtle)] flex items-center justify-center p-2 focus:outline-none"
      >
        {status === 'ready' && frameUrl ? (
          <img
            ref={imgRef}
            src={frameUrl}
            alt={view?.title || '受控浏览器画面'}
            onClick={handleCanvasClick}
            className={`rounded border border-[var(--hh-border)] shadow-sm ${
              isHuman ? 'cursor-crosshair' : 'cursor-default'
            } ${fitMode === 'fit' ? 'max-w-full max-h-full object-contain' : 'max-w-none'}`}
          />
        ) : (
          <div className="text-center space-y-2 max-w-xs px-4">
            <Globe className="w-8 h-8 text-[var(--hh-text-tertiary)] mx-auto opacity-60" />
            <div className="text-xs font-medium text-[var(--hh-text-secondary)]">
              {status === 'ready' ? '等待画面帧…' : '本会话共享浏览器未启动'}
            </div>
            <p className="text-[11.5px] text-[var(--hh-text-tertiary)] m-0">
              启动后与 Agent 共享同一受控 Chrome 实例、标签页与 Cookie。点击「接管操作」可直接点击或输入登录信息。
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
