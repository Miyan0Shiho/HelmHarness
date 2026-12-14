import React, { useRef, useState } from 'react';
import { X } from 'lucide-react';
import { clsx } from 'clsx';
import { useUiStore, type WorkbenchTab } from '../../stores/ui-store.ts';
import { clampPx, RIGHTBAR_MIN } from '../../lib/layout.ts';
import { WorkspaceTab } from './WorkspaceTab.tsx';
import { FilesArtifactsTab } from './FilesArtifactsTab.tsx';
import { BrowserTab } from './BrowserTab.tsx';
import { CheckpointsTab } from './CheckpointsTab.tsx';
import { ObservabilityTab } from './ObservabilityTab.tsx';

const TABS: readonly { readonly id: WorkbenchTab; readonly label: string }[] = [
  { id: 'workspace', label: '工作区' },
  { id: 'files', label: '文件成果' },
  { id: 'browser', label: '浏览器' },
  { id: 'checkpoints', label: '恢复点' },
  { id: 'observability', label: '观测' },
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
  const workbench = useUiStore(s => s.getWorkbench(sessionId));
  const openWorkbenchTab = useUiStore(s => s.openWorkbenchTab);
  const setWorkbenchOpen = useUiStore(s => s.setWorkbenchOpen);
  const rightWidth = useUiStore(s => s.rightWidth);
  const setRightWidth = useUiStore(s => s.setRightWidth);
  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);

  const startResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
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
    const onUp = () => {
      draggingRef.current = false;
      setDragging(false);
      onDraggingChange?.(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <aside
      data-right-workbench
      className="relative h-full w-full flex flex-col bg-[var(--hh-bg-canvas)] border-l border-[var(--hh-border)]"
    >
      {/* Docked Resize Handle along the left seam */}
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
                ? 'bg-[var(--hh-accent)]'
                : 'bg-transparent group-hover:bg-[var(--hh-accent-border)]',
            )}
          />
        </div>
      )}

      {/* Flush Architectural Underline Tab Bar — zero scrollbars, inset 2px indicator */}
      <div className="h-11 px-3 border-b border-[var(--hh-border)] flex items-stretch justify-between gap-2 shrink-0">
        <div className="flex-1 flex items-stretch gap-3.5 overflow-x-auto overflow-y-hidden no-scrollbar min-w-0">
          {TABS.map(tab => {
            const active = workbench.tab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-workbench-tab={tab.id}
                onClick={() => openWorkbenchTab(sessionId, tab.id)}
                className={clsx(
                  'relative flex items-center text-[12.5px] whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-[var(--hh-dur-fast)]',
                  active
                    ? 'text-[var(--hh-text-primary)] font-semibold'
                    : 'text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] font-medium',
                )}
              >
                <span>{tab.label}</span>
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute bottom-0 left-0 right-0 h-[2px] bg-[var(--hh-accent)] rounded-t-full"
                  />
                )}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={onCloseMobile ?? (() => setWorkbenchOpen(sessionId, false))}
          aria-label="关闭右侧工作台"
          className="self-center p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer shrink-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Active Tab Body */}
      <div className="flex-1 min-h-0 overflow-hidden">
        {workbench.tab === 'workspace' && <WorkspaceTab sessionId={sessionId} revision={revision} />}
        {workbench.tab === 'files' && (
          <FilesArtifactsTab sessionId={sessionId} revision={revision} onFilesMutated={onFilesMutated} />
        )}
        {workbench.tab === 'browser' && <BrowserTab sessionId={sessionId} />}
        {workbench.tab === 'checkpoints' && <CheckpointsTab sessionId={sessionId} revision={revision} />}
        {workbench.tab === 'observability' && <ObservabilityTab sessionId={sessionId} revision={revision} />}
      </div>
    </aside>
  );
}
