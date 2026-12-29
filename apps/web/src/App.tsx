import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { clsx } from 'clsx';
import { useSessionsStore } from './stores/sessions-store.ts';
import { useSystemStore } from './stores/system-store.ts';
import { DEFAULT_WORKBENCH, useUiStore } from './stores/ui-store.ts';
import { useWorkspaceDrafts } from './stores/workspace-drafts.ts';
import { providerWarningText } from './lib/provider-warning.ts';
import {
  RIGHTBAR_DEFAULT,
  THREE_COL_MIN_VIEWPORT,
  solveShellLayout,
} from './lib/layout.ts';
import { LeftSidebar } from './components/layout/LeftSidebar.tsx';
import { SessionHeader } from './components/layout/SessionHeader.tsx';
import { MessageList } from './components/chat/MessageList.tsx';
import { ApprovalBar } from './components/chat/ApprovalBar.tsx';
import { QuestionBar } from './components/chat/QuestionBar.tsx';
import { Composer } from './components/composer/Composer.tsx';
import { Toaster } from './components/ui/Toaster.tsx';
import { ErrorBoundary } from './components/ui/ErrorBoundary.tsx';

const RightWorkbench = lazy(() => import('./components/workbench/RightWorkbench.tsx')
  .then(module => ({ default: module.RightWorkbench })));
const ControlCenter = lazy(() => import('./components/control/ControlCenter.tsx')
  .then(module => ({ default: module.ControlCenter })));

function DeferredPanel({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <ErrorBoundary label={label}>
      <Suspense fallback={<div role="status" className="p-4 text-[12px] text-[var(--hh-text-tertiary)]">正在加载{label}…</div>}>
        {children}
      </Suspense>
    </ErrorBoundary>
  );
}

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
  const sessionError = useSessionsStore(s => s.sessionError);
  const selectSession = useSessionsStore(s => s.selectSession);
  const messages = useSessionsStore(s => s.messages);
  const checkpoint = useSessionsStore(s => s.checkpoint);
  const approvals = useSessionsStore(s => s.approvals);
  const pendingQuestions = useSessionsStore(s => s.pendingQuestions);
  const sessionSkills = useSessionsStore(s => s.sessionSkills);
  const activity = useSessionsStore(s => s.activity);
  const workflow = useSessionsStore(s => s.workflow);
  const goal = useSessionsStore(s => s.goal);
  const sessionArtifacts = useSessionsStore(s => s.sessionArtifacts);
  const sessionCheckpoints = useSessionsStore(s => s.sessionCheckpoints);
  const sessionObservability = useSessionsStore(s => s.sessionObservability);
  const lastBudget = useSessionsStore(s => s.lastBudget);
  const compactionBanner = useSessionsStore(s => s.compactionBanner);
  const steerNotice = useSessionsStore(s => s.steerNotice);
  const lastRunError = useSessionsStore(s => s.lastRunError);
  const providerWarning = useSessionsStore(s => s.providerWarning);
  const loadingSession = useSessionsStore(s => s.loadingSession);
  const streamStatus = useSessionsStore(s => s.streamStatus);
  const workbenchRevision = useSessionsStore(s => s.workbenchRevision);
  const attentionBadge = useSessionsStore(s => s.attentionBadge);
  const startGlobalSync = useSessionsStore(s => s.startGlobalSync);
  const clearAttentionBadge = useSessionsStore(s => s.clearAttentionBadge);
  const sendPrompt = useSessionsStore(s => s.sendPrompt);
  const sendSteer = useSessionsStore(s => s.sendSteer);
  const stopActive = useSessionsStore(s => s.stopActive);
  const triggerCompaction = useSessionsStore(s => s.triggerCompaction);
  const decideApproval = useSessionsStore(s => s.decideApproval);
  const answerQuestion = useSessionsStore(s => s.answerQuestion);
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
  const workbench = useUiStore(s => (activeSessionId ? (s.workbenchBySession[activeSessionId] ?? DEFAULT_WORKBENCH) : DEFAULT_WORKBENCH));
  const workspacePreviewPath = useUiStore(s => activeSessionId ? s.workspacePreviewBySession[activeSessionId]?.path : undefined);
  const hasUnsavedFiles = useWorkspaceDrafts(s => {
    for (const draft of s.drafts.values()) if (draft.text !== draft.initialText) return true;
    return false;
  });
  useEffect(() => {
    if (!hasUnsavedFiles) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasUnsavedFiles]);
  const setWorkbenchOpen = useUiStore(s => s.setWorkbenchOpen);
  const openWorkspaceFile = useUiStore(s => s.openWorkspaceFile);
  const openView = useUiStore(s => s.openView);
  const syncSystemTheme = useUiStore(s => s.syncSystemTheme);

  // Manual expansion state for the left sidebar when viewport is 640..1023px
  // (auto-collapsed on narrow non-fullscreen desktop, expands as a sibling column).
  const [narrowLeftOpen, setNarrowLeftOpen] = useState(false);
  const [forkOpen, setForkOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [rightDragging, setRightDragging] = useState(false);
  const draftRef = useRef<((text: string) => void) | null>(null);

  useEffect(() => {
    setForkOpen(false);
    setReviewOpen(false);
  }, [activeSessionId]);

  const rightWanted = Boolean(activeSession && workbench.open);
  const layout = solveShellLayout({
    viewport: frameWidth,
    leftOpen,
    narrowLeftOpen,
    rightOpen: rightWanted,
    rightWidth,
  });

  // Reset narrow-desktop manual expansion when leaving the narrow band.
  useEffect(() => {
    if (!layout.isNarrowDesktop) setNarrowLeftOpen(false);
  }, [layout.isNarrowDesktop]);

  // If the user triggers opening a workbench tab/file while narrowLeftOpen is occupying
  // a 640..903px window (too tight for all 3 tracks), yield left sidebar so right can show.
  const prevWorkbenchSigRef = useRef(`${workbench.open}:${workbench.tab}:${workspacePreviewPath ?? ''}`);
  useEffect(() => {
    const sig = `${workbench.open}:${workbench.tab}:${workspacePreviewPath ?? ''}`;
    if (prevWorkbenchSigRef.current === sig) return;
    prevWorkbenchSigRef.current = sig;
    if (workbench.open && layout.isNarrowDesktop && frameWidth < THREE_COL_MIN_VIEWPORT) {
      setNarrowLeftOpen(false);
    }
  }, [workbench.open, workbench.tab, workspacePreviewPath, layout.isNarrowDesktop, frameWidth]);

  // Track discrete open/close transitions ONLY (never ease during live window resize or drag)
  const [animatingTracks, setAnimatingTracks] = useState(false);
  const prevViewportRef = useRef(frameWidth);
  const toggleKey = `${layout.leftDockedOpen}:${layout.rightDockedOpen}`;
  const prevToggleKeyRef = useRef(toggleKey);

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
  const [rightRenderedFor, setRightRenderedFor] = useState(layout.rightDockedOpen ? activeSessionId : null);
  const lastRightWidthRef = useRef(layout.rightTrackWidth || RIGHTBAR_DEFAULT);
  if (layout.rightDockedOpen && layout.rightTrackWidth > 0) {
    lastRightWidthRef.current = layout.rightTrackWidth;
  }
  useEffect(() => {
    if (layout.rightMode !== 'dock') {
      setRightRenderedFor(null);
      return;
    }
    if (layout.rightDockedOpen) {
      setRightRenderedFor(activeSessionId);
      return;
    }
    const timer = window.setTimeout(() => setRightRenderedFor(null), TRACK_TRANSITION_MS);
    return () => window.clearTimeout(timer);
  }, [layout.rightMode, layout.rightDockedOpen, activeSessionId]);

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

  // Auto-close overlay drawers when viewport switches into mobile drawer mode (<640px)
  useEffect(() => {
    if (layout.leftMode === 'drawer') setMobileLeftOpen(false);
  }, [layout.leftMode, setMobileLeftOpen]);

  useEffect(() => {
    if (layout.rightMode === 'drawer') setMobileRightOpen(false);
  }, [layout.rightMode, setMobileRightOpen]);

  // Initial boot: load system info/settings, sessions, and subscribe to global domain event bus
  useEffect(() => {
    void refreshSystem();
    void loadSessions(true);
    const stopGlobal = startGlobalSync();
    const onVisible = () => {
      if (!document.hidden) clearAttentionBadge();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopGlobal();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshSystem, loadSessions, startGlobalSync, clearAttentionBadge]);

  // Document title sync with background attention badge
  useEffect(() => {
    const title = activeSession?.title?.trim();
    const prefix = attentionBadge > 0 ? `(${attentionBadge}) ` : '';
    document.title = title ? `${prefix}${title} — HelmHarness` : `${prefix}HelmHarness`;
  }, [activeSession?.title, attentionBadge]);

  // System theme watcher
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => syncSystemTheme();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [syncSystemTheme]);

  const handleToggleLeft = useCallback(() => {
    if (layout.leftMode === 'drawer') {
      setMobileLeftOpen(!mobileLeftOpen);
      return;
    }
    if (layout.isNarrowDesktop) {
      setNarrowLeftOpen(prev => !prev);
    } else {
      toggleLeft();
    }
  }, [layout.leftMode, layout.isNarrowDesktop, mobileLeftOpen, setMobileLeftOpen, toggleLeft]);

  const rightVisible = layout.rightMode === 'dock'
    ? layout.rightDockedOpen
    : Boolean(activeSessionId && workbench.open && mobileRightOpen);

  const handleToggleRight = useCallback(() => {
    if (!activeSessionId) return;
    if (rightVisible) {
      setWorkbenchOpen(activeSessionId, false);
      return;
    }
    // Opening right workbench on 640..903px yields the left sidebar so center+right dock cleanly
    if (layout.isNarrowDesktop && frameWidth < THREE_COL_MIN_VIEWPORT && narrowLeftOpen) {
      setNarrowLeftOpen(false);
    }
    setWorkbenchOpen(activeSessionId, true);
  }, [activeSessionId, rightVisible, layout.isNarrowDesktop, frameWidth, narrowLeftOpen, setWorkbenchOpen]);

  // Global keyboard shortcuts (Cmd/Ctrl+B, Cmd/Ctrl+Shift+B, Cmd/Ctrl+,, Cmd/Ctrl+K, Cmd/Ctrl+N)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.defaultPrevented || e.isComposing || e.repeat) return;
      const key = e.key.toLowerCase();
      if (document.querySelector('[role="dialog"][data-state="open"]')) {
        if (['b', ',', 'k', 'n'].includes(key)) e.preventDefault();
        return;
      }
      if (key === 'b' && !e.shiftKey) {
        if (mainView !== 'chat') return;
        e.preventDefault();
        handleToggleLeft();
      } else if (key === 'b' && e.shiftKey) {
        if (mainView !== 'chat') return;
        e.preventDefault();
        handleToggleRight();
      } else if (e.key === ',') {
        e.preventDefault();
        openView(mainView === 'settings' ? 'chat' : 'settings');
      } else if (key === 'k') {
        e.preventDefault();
        if (mainView !== 'chat') openView('chat');
        if (!layout.leftDockedOpen) handleToggleLeft();
        window.dispatchEvent(new CustomEvent('hh:focus-search'));
      } else if (key === 'n' && !e.shiftKey) {
        e.preventDefault();
        if (mainView !== 'chat') openView('chat');
        window.dispatchEvent(new CustomEvent('hh:new-session'));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mainView, layout.leftDockedOpen, handleToggleLeft, handleToggleRight, openView]);

  const isDiscreteToggle =
    prevViewportRef.current === frameWidth && prevToggleKeyRef.current !== toggleKey;
  const easeTrack = !rightDragging && (animatingTracks || isDiscreteToggle);
  const showLeft = layout.leftMode === 'dock' && (layout.leftDockedOpen || leftRendered);
  // An outgoing panel may animate only in its own session. Mounting a hidden
  // replacement here would start workspace or browser requests for the next one.
  const showRight = layout.rightMode === 'dock' && Boolean(activeSession)
    && (layout.rightDockedOpen || rightRenderedFor === activeSessionId);
  const innerRightWidth = layout.rightDockedOpen
    ? layout.rightTrackWidth
    : lastRightWidthRef.current;

  return (
    <Tooltip.Provider>
      <div
        ref={shellRef}
        className="h-full w-full flex overflow-hidden bg-[var(--hh-bg-canvas)] text-[var(--hh-text-primary)]"
      >
        {mainView !== 'chat' ? (
          <DeferredPanel label="控制中心">
            <ControlCenter />
          </DeferredPanel>
        ) : (
          <>
            {/* Left Sidebar: Docked Sibling Column (>=532px, full & non-fullscreen) OR Mobile Drawer (<532px) */}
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
                  <div style={{ width: `${layout.leftWidth}px` }} className="h-full">
                    <LeftSidebar onCollapse={handleToggleLeft} />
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
              <div className="flex-1 min-h-0 flex overflow-hidden">
                {/* Primary Chat Column — @container adapts header/composer to its own column width */}
                <div key={activeSessionId} className="@container flex-1 min-w-0 h-full flex flex-col overflow-hidden">
                  <SessionHeader
                    session={activeSession}
                    activity={activity}
                    streamStatus={streamStatus}
                    workflow={workflow}
                    goal={goal}
                    forkOpen={forkOpen}
                    setForkOpen={setForkOpen}
                    reviewOpen={reviewOpen}
                    setReviewOpen={setReviewOpen}
                    showLeftToggle={!layout.leftDockedOpen}
                    onOpenLeft={handleToggleLeft}
                    rightVisible={rightVisible}
                    onToggleRight={handleToggleRight}
                  />

                  <ErrorBoundary label="对话视图">
                    {sessionError && !activeSession ? (
                      <div role="alert" data-session-load-error className="flex-1 min-h-0 overflow-auto p-6 text-center text-[13px]">
                        <p className="text-[var(--hh-err)]">会话加载失败，{sessionError}</p>
                        <button
                          type="button"
                          className="mt-3 text-[var(--hh-link)] hover:underline cursor-pointer"
                          onClick={() => { void (activeSessionId ? selectSession(activeSessionId) : loadSessions(true)); }}
                        >
                          重新加载
                        </button>
                      </div>
                    ) : <MessageList
                      sessionId={activeSessionId}
                      workspacePath={activeSession?.cwd}
                      loadingSession={loadingSession}
                      messages={messages}
                      artifacts={sessionArtifacts}
                      stageCheckpoints={sessionCheckpoints}
                      observability={sessionObservability}
                      sessionSkills={sessionSkills}
                      hasPendingApproval={approvals.length > 0}
                      hasPendingQuestion={pendingQuestions.length > 0}
                      checkpoint={checkpoint}
                      activity={activity}
                      compactionBanner={compactionBanner}
                      steerNotice={steerNotice}
                      lastRunError={lastRunError}
                      onClearCompactionBanner={clearCompactionBanner}
                      onClearSteerNotice={clearSteerNotice}
                      onPromptSuggestion={prompt => draftRef.current?.(prompt)}
                      onNewSession={() => {
                        if (!layout.leftDockedOpen) handleToggleLeft();
                        setTimeout(() => window.dispatchEvent(new CustomEvent('hh:new-session')), 60);
                      }}
                    />}
                  </ErrorBoundary>

                  <div className="px-4 sm:px-6 shrink-0">
                    {activeSession && providerWarning && (
                      <div
                        role={providerWarning.reason ? 'status' : 'alert'}
                        data-provider-warning={providerWarning.reason ?? 'unknown'}
                        className="mx-auto w-full max-w-[800px] rounded-[8px] border border-[var(--hh-warn-border)] bg-[var(--hh-bg-subtle)] px-3 py-2 text-[12px] leading-relaxed text-[var(--hh-warn)]"
                      >
                        {providerWarningText(providerWarning)}
                      </div>
                    )}
                    <QuestionBar prompts={activeSession ? pendingQuestions : []} onSubmit={answerQuestion} />
                    <ApprovalBar
                      approvals={activeSession ? approvals : []}
                      onDecide={decideApproval}
                      onOpenFile={activeSessionId ? relPath => openWorkspaceFile(activeSessionId, relPath) : undefined}
                    />
                  </div>

                  <Composer
                    sessionId={activeSession?.sessionId ?? null}
                    activity={activity}
                    workflow={workflow}
                    lastBudget={lastBudget}
                    onSend={sendPrompt}
                    onSteer={sendSteer}
                    onStop={() => stopActive(activeSessionId, activity)}
                    onCompact={triggerCompaction}
                    onForkQuick={() => setForkOpen(true)}
                    onReviewQuick={() => setReviewOpen(true)}
                    onFilesChanged={refreshSessionFiles}
                    draftRef={draftRef}
                  />
                </div>

                {/* Right Workbench: Docked Sibling Column (>=580px, full & non-fullscreen) OR Mobile Sheet (<580px) */}
                {layout.rightMode === 'dock' ? (
                  <div
                    style={{ width: `${layout.rightTrackWidth}px` }}
                    aria-hidden={!layout.rightDockedOpen}
                    ref={node => { node?.toggleAttribute('inert', !layout.rightDockedOpen); }}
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
                        <DeferredPanel key={activeSessionId} label="右侧工作台">
                          <RightWorkbench
                            sessionId={activeSessionId}
                            revision={workbenchRevision}
                            onFilesMutated={refreshSessionFiles}
                            renderedWidth={layout.rightTrackWidth}
                            maxWidth={layout.rightMaxWidth}
                            onDraggingChange={setRightDragging}
                          />
                        </DeferredPanel>
                      </div>
                    )}
                  </div>
                ) : (
                  activeSession && activeSessionId && workbench.open && mobileRightOpen && (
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
                        <DeferredPanel key={activeSessionId} label="右侧工作台">
                          <RightWorkbench
                            sessionId={activeSessionId}
                            revision={workbenchRevision}
                            onFilesMutated={refreshSessionFiles}
                            onCloseMobile={() => {
                              setMobileRightOpen(false);
                              setWorkbenchOpen(activeSessionId, false);
                            }}
                          />
                        </DeferredPanel>
                      </div>
                    </div>
                  )
                )}
              </div>
            </main>
          </>
        )}
        <Toaster />
      </div>
    </Tooltip.Provider>
  );
}
