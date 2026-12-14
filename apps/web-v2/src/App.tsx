import { useEffect, useRef, useState } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { useSessionsStore } from './stores/sessions-store.ts';
import { useSystemStore } from './stores/system-store.ts';
import { useUiStore } from './stores/ui-store.ts';
import { LeftSidebar } from './components/layout/LeftSidebar.tsx';
import { SessionHeader } from './components/layout/SessionHeader.tsx';
import { MessageList } from './components/chat/MessageList.tsx';
import { ApprovalBar } from './components/chat/ApprovalBar.tsx';
import { Composer } from './components/composer/Composer.tsx';
import { RightWorkbench } from './components/workbench/RightWorkbench.tsx';
import { ExtensionsHub } from './components/extensions/ExtensionsHub.tsx';
import { SettingsPage } from './components/settings/SettingsPage.tsx';

function useIsDesktop(): boolean {
  const [desktop, setDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 1024px)').matches : true,
  );
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = () => setDesktop(mq.matches);
    setDesktop(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return desktop;
}

export function App() {
  const isDesktop = useIsDesktop();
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
  const draftRef = useRef<((text: string) => void) | null>(null);

  // Close mobile drawers automatically when switching between desktop and mobile viewports
  useEffect(() => {
    if (!isDesktop) {
      setMobileRightOpen(false);
      setMobileLeftOpen(false);
    }
  }, [isDesktop, setMobileLeftOpen, setMobileRightOpen]);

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

  // Global keyboard shortcuts (Cmd/Ctrl+B, Cmd/Ctrl+Shift+B, Cmd/Ctrl+,)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      if (e.key.toLowerCase() === 'b' && !e.shiftKey) {
        e.preventDefault();
        toggleLeft();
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
  }, [toggleLeft, setWorkbenchOpen, activeSessionId, workbench.open, openView]);

  return (
    <Tooltip.Provider>
      <div className="h-full w-full flex overflow-hidden bg-[var(--hh-bg-canvas)] text-[var(--hh-text-primary)]">
        {/* Left Sidebar: Desktop Dock OR Mobile Drawer (single instance mounted) */}
        {isDesktop ? (
          leftOpen && (
            <div className="w-[264px] shrink-0 h-full">
              <LeftSidebar />
            </div>
          )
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
              {/* Primary Chat Column */}
              <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden">
                <SessionHeader
                  session={activeSession}
                  activity={activity}
                  workflow={workflow}
                  goal={goal}
                  forkOpen={forkOpen}
                  setForkOpen={setForkOpen}
                  reviewOpen={reviewOpen}
                  setReviewOpen={setReviewOpen}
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

              {/* Right Workbench: Desktop Dock OR Mobile Drawer (single instance mounted) */}
              {activeSessionId && workbench.open && (
                isDesktop ? (
                  <div style={{ width: `${rightWidth}px` }} className="shrink-0 h-full">
                    <RightWorkbench
                      sessionId={activeSessionId}
                      revision={workbenchRevision}
                      onFilesMutated={refreshSessionFiles}
                    />
                  </div>
                ) : (
                  mobileRightOpen && (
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
                )
              )}
            </div>
          )}
        </main>
      </div>
    </Tooltip.Provider>
  );
}
