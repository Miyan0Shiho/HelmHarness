import React, { useRef } from 'react';
import { FolderTree, FileStack, Globe, History, Activity, X } from 'lucide-react';
import { clsx } from 'clsx';
import { useUiStore, type WorkbenchTab } from '../../stores/ui-store.ts';
import { WorkspaceTab } from './WorkspaceTab.tsx';
import { FilesArtifactsTab } from './FilesArtifactsTab.tsx';
import { BrowserTab } from './BrowserTab.tsx';
import { CheckpointsTab } from './CheckpointsTab.tsx';
import { ObservabilityTab } from './ObservabilityTab.tsx';

const TABS: readonly { readonly id: WorkbenchTab; readonly label: string; readonly icon: React.ReactNode }[] = [
  { id: 'workspace', label: '工作区', icon: <FolderTree className="w-3.5 h-3.5" /> },
  { id: 'files', label: '文件成果', icon: <FileStack className="w-3.5 h-3.5" /> },
  { id: 'browser', label: '浏览器', icon: <Globe className="w-3.5 h-3.5" /> },
  { id: 'checkpoints', label: '恢复点', icon: <History className="w-3.5 h-3.5" /> },
  { id: 'observability', label: '观测', icon: <Activity className="w-3.5 h-3.5" /> },
];

export function RightWorkbench({
  sessionId,
  revision,
  onFilesMutated,
  onCloseMobile,
}: {
  readonly sessionId: string;
  readonly revision: number;
  readonly onFilesMutated: () => Promise<void>;
  readonly onCloseMobile?: () => void;
}) {
  const workbench = useUiStore(s => s.getWorkbench(sessionId));
  const openWorkbenchTab = useUiStore(s => s.openWorkbenchTab);
  const setWorkbenchOpen = useUiStore(s => s.setWorkbenchOpen);
  const rightWidth = useUiStore(s => s.rightWidth);
  const setRightWidth = useUiStore(s => s.setRightWidth);
  const draggingRef = useRef(false);

  const startResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    draggingRef.current = true;
    const startX = e.clientX;
    const startWidth = rightWidth;

    const onMove = (evt: MouseEvent) => {
      if (!draggingRef.current) return;
      const delta = startX - evt.clientX;
      setRightWidth(startWidth + delta);
    };
    const onUp = () => {
      draggingRef.current = false;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <aside
      data-right-workbench
      className="relative h-full w-full flex flex-col bg-[var(--hh-bg-surface)] border-l border-[var(--hh-border)]"
    >
      {/* Desktop Resize Handle */}
      {!onCloseMobile && (
        <div
          onMouseDown={startResize}
          title="拖拽调整工作台宽度"
          className="absolute left-0 top-0 bottom-0 w-1.5 -ml-[3px] cursor-col-resize hover:bg-[var(--hh-accent-border)] transition-colors z-10"
        />
      )}

      {/* Compact Segmented Tab Strip */}
      <div className="h-12 px-2 border-b border-[var(--hh-border)] flex items-center justify-between gap-1 shrink-0 bg-[var(--hh-bg-subtle)]/50">
        <div className="flex items-center gap-0.5 overflow-x-auto min-w-0 pr-1">
          {TABS.map(tab => {
            const active = workbench.tab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-workbench-tab={tab.id}
                onClick={() => openWorkbenchTab(sessionId, tab.id)}
                className={clsx(
                  'inline-flex items-center gap-1 px-1.5 py-1.5 rounded-lg text-[11.5px] whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-[var(--hh-dur-fast)]',
                  active
                    ? 'bg-[var(--hh-bg-surface)] text-[var(--hh-accent)] font-medium shadow-[var(--hh-shadow-sm)] border border-[var(--hh-border)]'
                    : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] border border-transparent',
                )}
              >
                {tab.icon}
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={onCloseMobile ?? (() => setWorkbenchOpen(sessionId, false))}
          aria-label="关闭右侧工作台"
          className="p-1.5 rounded-lg text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer shrink-0"
        >
          <X className="w-4 h-4" />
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
