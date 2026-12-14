import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { clsx } from 'clsx';
import { useSessionsStore } from './stores/sessions-store.ts';
import { useSystemStore } from './stores/system-store.ts';
import { useUiStore } from './stores/ui-store.ts';
import {
  LEFT_SIDEBAR_WIDTH,
  RIGHTBAR_DEFAULT,
  solveShellLayout,
} from './lib/layout.ts';
import { LeftSidebar } from './components/layout/LeftSidebar.tsx';
import { SessionHeader } from './components/layout/SessionHeader.tsx';
import { MessageList } from './components/chat/MessageList.tsx';
import { ApprovalBar } from './components/chat/ApprovalBar.tsx';
import { Composer } from './components/composer/Composer.tsx';
import { RightWorkbench } from './components/workbench/RightWorkbench.tsx';
import { ExtensionsHub } from './components/extensions/ExtensionsHub.tsx';
import { SettingsPage } from './components/settings/SettingsPage.tsx';

const TRACK_TRANSITION_MS = 230;

export function App() {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [frameWidth, setFrameWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );

  // Measure actual shell container width via ResizeObserver (works in full-screen,
  // split-screen, and embedded browser panes alike).
  useLayoutEffect(() => {
    const el = shellRef.current;
    if (!el) return;
    let raf: number | null = null;
    const measure = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0) setFrameWidth(prev => (prev === next ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(() => {
      if (raf !== null) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        measure();
      });
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, []);

  const refreshSystem = useSystemStore(s => s.refresh);
  const loadSessions = useSessionsStore(s => s.loadSessions);
  const activeSessionId = useSessionsStore(s => s.activeSessionId);
  const activeSession = useSessionsStore(s => s.activeSession);
  const messages = useSessionsStore(s => s.messages);
  const checkpoint = useSessionsStore(s => s.checkpoint);
  const approvals = useSessionsStore(s => s.approvals);
  const activity = useSessionsStore(s => s.activity);
  const workflow = useSessionsStore(s => s.workflow);
  const goal = useSessionsStore(s => s.goal);
  const sessionFiles = useSessionsStore(s => s.sessionFiles);
  const streamingContent = useSessionsStore(s => s.streamingContent);
  const streamingReasoning = useSessionsStore(s => s.streamingReasoning);
  const liveTools = useSessionsStore(s => s.liveTools);
  const lastBudget = useSessionsStore(s => s.lastBudget);
  const compactionBanner = useSessionsStore(s => s.compactionBanner);
  const steerNotice = useSessionsStore(s => s.steerNotice);
  const lastRunError = useSessionsStore(s => s.lastRunError);
  const workbenchRevision = useSessionsStore(s => s.workbenchRevision);
  const sendPrompt = useSessionsStore(s => s.sendPrompt);
  const sendSteer = useSessionsStore(s => s.sendSteer);
  const stopActive = useSessionsStore(s => s.stopActive);
  const triggerCompaction = useSessionsStore(s => s.triggerCompaction);
  const decideApproval = useSessionsStore(s => s.decideApproval);
  const refreshSessionFiles = useSessionsStore(s => s.refreshSessionFiles);
  const clearCompactionBanner = useSessionsStore(s => s.clearCompactionBanner);
  const clearSteerNotice = useSessionsStore(s => s.clearSteerNotice);

  const mainView = useUiStore(s => s.mainView);
  const leftOpen = useUiStore(s => s.leftSidebarOpen);
  const toggleLeft = useUiStore(s => s.toggleLeftSidebar);
  const mobileLeftOpen = useUiStore(s => s.mobileLeftOpen);
  const setMobileLeftOpen = useUiStore(s => s.setMobileLeftOpen);
  const mobileRightOpen = useUiStore(s => s.mobileRightOpen);
  const setMobileRightOpen = useUiStore(s => s.setMobileRightOpen);
  const rightWidth = useUiStore(s => s.rightWidth);
  const workbench = useUiStore(s => s.getWorkbench(activeSessionId));
  const setWorkbenchOpen = useUiStore(s => s.setWorkbenchOpen);
  const openView = useUiStore(s => s.openView);
  const syncSystemTheme = useUiStore(s => s.syncSystemTheme);

  const [forkOpen, setForkOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [rightDragging, setRightDragging] = useState(false);
  const draftRef = useRef<((text: string) => void) | null>(null);

  const rightWanted = Boolean(activeSessionId && workbench.open);
  const layout = solveShellLayout({
    viewport: frameWidth,
    leftOpen,
    rightOpen: rightWanted,
    rightWidth,
  });

  // Track discrete open/close transitions ONLY (never ease during live window resize or drag)
  const [animatingTracks, setAnimatingTracks] = useState(false);
  const prevViewportRef = useRef(frameWidth);
  const prevToggleKeyRef = useRef(`${layout.leftDockedOpen}:${layout.rightDockedOpen}`);
  const toggleKey = `${layout.leftDockedOpen}:${layout.rightDockedOpen}`;

  useLayoutEffect(() => {
    const viewportChanged = prevViewportRef.current !== frameWidth;
    prevViewportRef.current = frameWidth;
    if (viewportChanged) {
      prevToggleKeyRef.current = toggleKey;
      setAnimatingTracks(false);
      return;
    }
    if (prevToggleKeyRef.current === toggleKey) return;
    prevToggleKeyRef.current = toggleKey;
    setAnimatingTracks(true);
    const timer = window.setTimeout(() => setAnimatingTracks(false), TRACK_TRANSITION_MS + 40);
    return () => window.clearTimeout(timer);
  }, [frameWidth, toggleKey]);

  // Keep docked panels mounted during their brief slide-out animation, then unmount cleanly.
  const [rightRendered, setRightRendered] = useState(layout.rightDockedOpen);
  const lastRightWidthRef = useRef(layout.rightTrackWidth || RIGHTBAR_DEFAULT);
  if (layout.rightDockedOpen && layout.rightTrackWidth > 0) {
    lastRightWidthRef.current = layout.rightTrackWidth;
  }
  useEffect(() => {
    if (layout.rightMode !== 'dock') {
      setRightRendered(false);
      return;
    }
    if (layout.rightDockedOpen) {
      setRightRendered(true);
      return;
    }
    const timer = window.setTimeout(() => setRightRendered(false), TRACK_TRANSITION_MS);
    return () => window.clearTimeout(timer);
  }, [layout.rightMode, layout.rightDockedOpen]);

  const [leftRendered, setLeftRendered] = useState(layout.leftDockedOpen);
  useEffect(() => {
    if (layout.leftMode !== 'dock') {
      setLeftRendered(false);
      return;
    }
    if (layout.leftDockedOpen) {
      setLeftRendered(true);
      return;
    }
    const timer = window.setTimeout(() => setLeftRendered(false), TRACK_TRANSITION_MS);
    return () => window.clearTimeout(timer);
  }, [layout.leftMode, layout.leftDockedOpen]);

  // Auto-close overlay drawers when viewport mode changes to drawer (e.g. resizing down to mobile)
  useEffect(() => {
    if (layout.leftMode === 'drawer') setMobileLeftOpen(false);
  }, [layout.leftMode, setMobileLeftOpen]);

  useEffect(() => {
    if (layout.rightMode === 'drawer') setMobileRightOpen(false);
  }, [layout.rightMode, setMobileRightOpen]);

  // Initial boot: load system info/settings and sessions
  useEffect(() => {
    void refreshSystem();
    void loadSessions(true);
  }, [refreshSystem, loadSessions]);

  // Document title sync
  useEffect(() => {
    const title = activeSession?.title?.trim();
    document.title = title ? `${title} — HelmHarness` : 'HelmHarness';
  }, [activeSession?.title]);

  // System theme watcher
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => syncSystemTheme();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [syncSystemTheme]);

  const handleOpenLeft = useCallback(() => {
    if (layout.leftMode === 'dock') {
      toggleLeft();
    } else {
      setMobileLeftOpen(true);
    }
  }, [layout.leftMode, toggleLeft, setMobileLeftOpen]);

  // Global keyboard shortcuts (Cmd/Ctrl+B, Cmd/Ctrl+Shift+B, Cmd/Ctrl+,)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      if (e.key.toLowerCase() === 'b' && !e.shiftKey) {
        e.preventDefault();
        if (layout.leftMode === 'dock') {
          toggleLeft();
        } else {
          setMobileLeftOpen(!mobileLeftOpen);
        }
      } else if (e.key.toLowerCase() === 'b' && e.shiftKey) {
        e.preventDefault();
        if (activeSessionId) setWorkbenchOpen(activeSessionId, !workbench.open);
      } else if (e.key === ',') {
        e.preventDefault();
        openView('settings');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [layout.leftMode, toggleLeft, mobileLeftOpen, setMobileLeftOpen, setWorkbenchOpen, activeSessionId, workbench.open, openView]);

  const isDiscreteToggle =
    prevViewportRef.current === frameWidth && prevToggleKeyRef.current !== toggleKey;
  const easeTrack = !rightDragging && (animatingTracks || isDiscreteToggle);
  const showLeft = layout.leftMode === 'dock' && (layout.leftDockedOpen || leftRendered);
  const showRight =
    layout.rightMode === 'dock' && Boolean(activeSessionId) && (layout.rightDockedOpen || rightRendered);
  const innerRightWidth = layout.rightDockedOpen
    ? layout.rightTrackWidth
    : lastRightWidthRef.current;

  return (
    <Tooltip.Provider>
      <div
        ref={shellRef}
        className="h-full w-full flex overflow-hidden bg-[var(--hh-bg-canvas)] text-[var(--hh-text-primary)]"
      >
        {/* Left Sidebar: Docked Sibling Track (>=1024px) OR Quick Nav Drawer (<1024px) */}
        {layout.leftMode === 'dock' ? (
          <div
            style={{ width: `${layout.leftTrackWidth}px` }}
            aria-hidden={!layout.leftDockedOpen}
            className={clsx(
              'shrink-0 h-full overflow-hidden',
              easeTrack && 'hh-track-transition',
            )}
          >
            {showLeft && (
              <div style={{ width: `${LEFT_SIDEBAR_WIDTH}px` }} className="h-full">
                <LeftSidebar />
              </div>
            )}
          </div>
        ) : (
          mobileLeftOpen && (
            <div className="fixed inset-0 z-40 flex">
              <div className="w-[280px] max-w-[85vw] h-full bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-lg)]">
                <LeftSidebar onCloseMobile={() => setMobileLeftOpen(false)} />
              </div>
              <button
                type="button"
                aria-label="关闭侧栏"
                onClick={() => setMobileLeftOpen(false)}
                className="flex-1 bg-black/35 cursor-pointer"
              />
            </div>
          )
        )}

        {/* Center Main Area */}
        <main className="flex-1 min-w-0 h-full flex flex-col overflow-hidden">
          {mainView === 'extensions' ? (
            <ExtensionsHub />
          ) : mainView === 'settings' ? (
            <SettingsPage />
          ) : (
            <div className="flex-1 min-h-0 flex overflow-hidden">
              {/* Primary Chat Column — @container adapts header/composer to its own column width */}
              <div className="@container flex-1 min-w-0 h-full flex flex-col overflow-hidden">
                <SessionHeader
                  session={activeSession}
                  activity={activity}
                  workflow={workflow}
                  goal={goal}
                  forkOpen={forkOpen}
                  setForkOpen={setForkOpen}
                  reviewOpen={reviewOpen}
                  setReviewOpen={setReviewOpen}
                  showLeftToggle={!layout.leftDockedOpen}
                  onOpenLeft={handleOpenLeft}
                />

                <MessageList
                  messages={messages}
                  checkpoint={checkpoint}
                  activity={activity}
                  streamingContent={streamingContent}
                  streamingReasoning={streamingReasoning}
                  liveTools={liveTools}
                  compactionBanner={compactionBanner}
                  steerNotice={steerNotice}
                  lastRunError={lastRunError}
                  onClearCompactionBanner={clearCompactionBanner}
                  onClearSteerNotice={clearSteerNotice}
                  onPromptSuggestion={prompt => draftRef.current?.(prompt)}
                />

                <div className="px-4 sm:px-6 shrink-0">
                  <ApprovalBar approvals={approvals} onDecide={decideApproval} />
                </div>

                <Composer
                  sessionId={activeSessionId}
                  activity={activity}
                  workflow={workflow}
                  sessionFiles={sessionFiles}
                  lastBudget={lastBudget}
                  onSend={sendPrompt}
                  onSteer={sendSteer}
                  onStop={stopActive}
                  onCompact={triggerCompaction}
                  onForkQuick={() => setForkOpen(true)}
                  onReviewQuick={() => setReviewOpen(true)}
                  onFilesChanged={refreshSessionFiles}
                  draftRef={draftRef}
                />
              </div>

              {/* Right Workbench: Docked Sibling Column (>=660px, full & non-fullscreen) OR Mobile Sheet (<660px) */}
              {layout.rightMode === 'dock' ? (
                <div
                  style={{ width: `${layout.rightTrackWidth}px` }}
                  aria-hidden={!layout.rightDockedOpen}
                  className={clsx(
                    'shrink-0 h-full overflow-hidden',
                    easeTrack && 'hh-track-transition',
                  )}
                >
                  {showRight && activeSessionId && (
                    <div
                      style={{ width: `${innerRightWidth}px` }}
                      className="h-full"
                    >
                      <RightWorkbench
                        sessionId={activeSessionId}
                        revision={workbenchRevision}
                        onFilesMutated={refreshSessionFiles}
                        renderedWidth={layout.rightTrackWidth}
                        maxWidth={layout.rightMaxWidth}
                        onDraggingChange={setRightDragging}
                      />
                    </div>
                  )}
                </div>
              ) : (
                activeSessionId && workbench.open && mobileRightOpen && (
                  <div className="fixed inset-0 z-40 flex justify-end">
                    <button
                      type="button"
                      aria-label="关闭工作台"
                      onClick={() => {
                        setMobileRightOpen(false);
                        setWorkbenchOpen(activeSessionId, false);
                      }}
                      className="flex-1 bg-black/35 cursor-pointer"
                    />
                    <div className="w-[360px] max-w-[92vw] h-full bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-lg)]">
                      <RightWorkbench
                        sessionId={activeSessionId}
                        revision={workbenchRevision}
                        onFilesMutated={refreshSessionFiles}
                        onCloseMobile={() => {
                          setMobileRightOpen(false);
                          setWorkbenchOpen(activeSessionId, false);
                        }}
                      />
                    </div>
                  </div>
                )
              )}
            </div>
          )}
        </main>
      </div>
    </Tooltip.Provider>
  );
}
