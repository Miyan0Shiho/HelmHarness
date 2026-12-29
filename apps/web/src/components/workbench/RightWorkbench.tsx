import React, { useEffect, useRef, useState } from 'react';
import { Activity, X } from 'lucide-react';
import { clsx } from 'clsx';
import { DEFAULT_WORKBENCH, useUiStore, type WorkbenchTab } from '../../stores/ui-store.ts';
import { clampPx, RIGHTBAR_MIN } from '../../lib/layout.ts';
import { WorkspaceTab } from './WorkspaceTab.tsx';
import { SourcesTab } from './SourcesTab.tsx';
import { BrowserTab } from './BrowserTab.tsx';
import { CheckpointsTab } from './CheckpointsTab.tsx';
import { ObservabilityTab } from './ObservabilityTab.tsx';
import { TasksTab } from './TasksTab.tsx';

const PRIMARY_TABS: readonly { readonly id: Exclude<WorkbenchTab, 'observability'>; readonly label: string }[] = [
  { id: 'workspace', label: '工作区' },
  { id: 'sources', label: '来源' },
  { id: 'browser', label: '浏览器' },
  { id: 'tasks', label: '终端' },
  { id: 'checkpoints', label: '恢复点' },
];

export function RightWorkbench({
  sessionId,
  revision,
  onFilesMutated,
  onCloseMobile,
  renderedWidth,
  maxWidth,
  onDraggingChange,
}: {
  readonly sessionId: string;
  readonly revision: number;
  readonly onFilesMutated: () => Promise<void>;
  readonly onCloseMobile?: () => void;
  readonly renderedWidth?: number;
  readonly maxWidth?: number;
  readonly onDraggingChange?: (dragging: boolean) => void;
}) {
  const workbench = useUiStore(s => s.workbenchBySession[sessionId] ?? DEFAULT_WORKBENCH);
  const openWorkbenchTab = useUiStore(s => s.openWorkbenchTab);
  const setWorkbenchOpen = useUiStore(s => s.setWorkbenchOpen);
  const rightWidth = useUiStore(s => s.rightWidth);
  const setRightWidth = useUiStore(s => s.setRightWidth);

  const draggingRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const lastPrimaryTabRef = useRef<Exclude<WorkbenchTab, 'observability'>>('workspace');
  const [dragging, setDragging] = useState(false);

  // Lazily mount tabs on first visit, then keep them mounted with CSS `hidden`
  // so BrowserTab SSE/screencast & WorkspaceTab expanded tree never lose state on tab switch!
  const [mountedTabs, setMountedTabs] = useState<Record<string, boolean>>(() => ({
    [workbench.tab]: true,
  }));

  useEffect(() => {
    setMountedTabs(prev => (prev[workbench.tab] ? prev : { ...prev, [workbench.tab]: true }));
  }, [workbench.tab]);

  useEffect(() => {
    setMountedTabs({ [workbench.tab]: true });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  if (workbench.tab !== 'observability') {
    lastPrimaryTabRef.current = workbench.tab;
  }

  const isObservability = workbench.tab === 'observability';

  const startResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCleanupRef.current?.();
    draggingRef.current = true;
    setDragging(true);
    onDraggingChange?.(true);
    const startX = e.clientX;
    const startWidth = renderedWidth ?? rightWidth;
    const upperBound = maxWidth ?? 720;

    const onMove = (evt: MouseEvent) => {
      if (!draggingRef.current) return;
      const delta = startX - evt.clientX;
      setRightWidth(clampPx(startWidth + delta, RIGHTBAR_MIN, upperBound));
    };
    const cleanup = () => {
      draggingRef.current = false;
      setDragging(false);
      onDraggingChange?.(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      dragCleanupRef.current = null;
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  return (
    <aside
      data-right-workbench
      className="relative h-full w-full flex flex-col bg-[var(--hh-bg-canvas)] border-l border-[var(--hh-border)]"
    >
      {!onCloseMobile && (
        <div
          onMouseDown={startResize}
          title="拖拽调整工作台宽度"
          className="group absolute left-0 top-0 bottom-0 w-2 cursor-col-resize z-10 flex items-stretch"
        >
          <span
            aria-hidden="true"
            className={clsx(
              'w-[2px] h-full transition-colors duration-[var(--hh-dur-fast)]',
              dragging
                ? 'bg-[var(--hh-text-primary)]'
                : 'bg-transparent group-hover:bg-[var(--hh-border-strong)]',
            )}
          />
        </div>
      )}

      {/* Primary Tabs + Observability + Close */}
      <div className="h-11 px-3 border-b border-[var(--hh-border)] flex items-stretch justify-between gap-2 shrink-0">
        <div className="flex-1 flex items-stretch gap-3.5 overflow-x-auto overflow-y-hidden no-scrollbar min-w-0">
          {PRIMARY_TABS.map(tab => {
            const active = workbench.tab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-workbench-tab={tab.id}
                onClick={() => openWorkbenchTab(sessionId, tab.id)}
                className={clsx(
                  'relative flex items-center text-[13px] whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-[var(--hh-dur-fast)]',
                  active
                    ? 'text-[var(--hh-text-primary)] font-semibold'
                    : 'text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] font-medium',
                )}
              >
                <span>{tab.label}</span>
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute bottom-0 left-0 right-0 h-[1.5px] bg-[var(--hh-text-primary)]"
                  />
                )}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            data-workbench-tab="observability"
            onClick={() => openWorkbenchTab(sessionId, isObservability ? lastPrimaryTabRef.current : 'observability')}
            title="运行观测"
            aria-label="运行观测"
            aria-pressed={isObservability}
            className={clsx(
              'p-1.5 rounded-[6px] cursor-pointer transition-colors',
              isObservability
                ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)]'
                : 'text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
            )}
          >
            <Activity className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onCloseMobile ?? (() => setWorkbenchOpen(sessionId, false))}
            aria-label="关闭右侧工作台"
            title="关闭右侧工作台"
            className="p-1.5 rounded-[6px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Persistent Tab Bodies (hidden via CSS to preserve live SSE & tree state) */}
      <div className="flex-1 min-h-0 overflow-hidden relative">
        {mountedTabs.workspace && (
          <div className={clsx('h-full w-full', workbench.tab !== 'workspace' && 'hidden')}>
            <WorkspaceTab key={sessionId} sessionId={sessionId} revision={revision} active={workbench.tab === 'workspace'} />
          </div>
        )}
        {mountedTabs.sources && (
          <div className={clsx('h-full w-full', workbench.tab !== 'sources' && 'hidden')}>
            <SourcesTab sessionId={sessionId} onFilesMutated={onFilesMutated} />
          </div>
        )}
        {mountedTabs.browser && (
          <div className={clsx('h-full w-full', workbench.tab !== 'browser' && 'hidden')}>
            <BrowserTab sessionId={sessionId} />
          </div>
        )}
        {mountedTabs.tasks && (
          <div className={clsx('h-full w-full', workbench.tab !== 'tasks' && 'hidden')}>
            <TasksTab sessionId={sessionId} revision={revision} />
          </div>
        )}
        {mountedTabs.checkpoints && (
          <div className={clsx('h-full w-full', workbench.tab !== 'checkpoints' && 'hidden')}>
            <CheckpointsTab sessionId={sessionId} active={workbench.tab === 'checkpoints'} />
          </div>
        )}
        {mountedTabs.observability && (
          <div className={clsx('h-full w-full', workbench.tab !== 'observability' && 'hidden')}>
            <ObservabilityTab sessionId={sessionId} revision={revision}
              active={isObservability && workbench.open && renderedWidth !== 0} />
          </div>
        )}
      </div>
    </aside>
  );
}
