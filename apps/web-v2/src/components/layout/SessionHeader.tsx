import { useEffect, useState } from 'react';
import {
  PanelLeft,
  PanelRight,
  GitFork,
  FileSearch,
  Target,
  Monitor,
  ChevronDown,
  Play,
  Pause,
  Square,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import * as Popover from '@radix-ui/react-popover';
import { clsx } from 'clsx';
import {
  controlDesktop,
  controlGoal,
  fetchDesktopManager,
  fetchSessionDesktop,
  forkSession,
  probeDesktopPermissions,
  recoverDesktop,
  startReview,
} from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type {
  DesktopSessionView,
  GoalView,
  ReviewTarget,
  SessionActivity,
  SessionRecord,
  WorkflowView,
} from '../../api/types.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { useSystemStore } from '../../stores/system-store.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { pathBasename } from '../../lib/format.ts';
import { Badge, Button, Input, ModalDialog, Select } from '../ui/primitives.tsx';

function GoalPopover({
  sessionId,
  goalView,
  onRefresh,
}: {
  readonly sessionId: string;
  readonly goalView: GoalView;
  readonly onRefresh: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [budgetInput, setBudgetInput] = useState(String(goalView.goal?.maxRounds ?? 20));
  const goal = goalView.goal;
  if (!goal) return null;

  const armed = goalView.driver?.armed === true;
  const exhausted = goal.maxRounds > 0 && goal.roundsUsed >= goal.maxRounds;
  const tone = goal.status === 'complete'
    ? 'ok'
    : goal.status === 'blocked' || exhausted
      ? 'warn'
      : armed
        ? 'accent'
        : 'neutral';
  const label = goal.status === 'complete'
    ? '目标已完成'
    : goal.status === 'paused'
      ? '目标已暂停'
      : goal.status === 'blocked'
        ? '目标受阻'
        : exhausted
          ? '预算用尽'
          : armed
            ? '持续目标'
            : '待恢复';

  const act = async (action: 'resume' | 'pause' | 'stop') => {
    setBusy(true); setError(null);
    try {
      await controlGoal(sessionId, { action, goalId: goal.goalId });
      await onRefresh();
    } catch (err) { setError(describeError(err)); }
    finally { setBusy(false); }
  };

  const updateBudget = async () => {
    const num = Number(budgetInput);
    if (!Number.isInteger(num) || num < 1 || num > 1000) {
      setError('轮次预算需为 1–1000 的整数。');
      return;
    }
    setBusy(true); setError(null);
    try {
      await controlGoal(sessionId, { action: 'budget', goalId: goal.goalId, expectedRevision: goal.revision, maxRounds: num });
      await onRefresh();
    } catch (err) { setError(describeError(err)); }
    finally { setBusy(false); }
  };

  return (
    <Popover.Root onOpenChange={open => { if (open) { setBudgetInput(String(goal.maxRounds)); void onRefresh(); } }}>
      <Popover.Trigger asChild>
        <button
          type="button"
          data-header-goal
          className={clsx(
            'inline-flex items-center gap-1.5 h-7 px-2 rounded-[6px] text-xs font-medium cursor-pointer transition-colors hover:bg-[var(--hh-bg-hover)]',
            tone === 'accent' && 'text-[var(--hh-accent)]',
            tone === 'ok' && 'text-[var(--hh-ok)]',
            tone === 'warn' && 'text-[var(--hh-warn)]',
            tone === 'neutral' && 'text-[var(--hh-text-secondary)]',
          )}
        >
          <Target className="w-3.5 h-3.5" />
          <span>{label}</span>
          <span className="tabular-nums opacity-75">{goal.roundsUsed}/{goal.maxRounds}</span>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={8}
          className="z-50 w-[340px] max-w-[calc(100vw-24px)] rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-lg)] p-4 space-y-3"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-[var(--hh-text-primary)]">{goal.objective}</div>
              <div className="text-[11px] text-[var(--hh-text-tertiary)] mt-0.5 tabular-nums">
                轮次 {goal.roundsUsed} / {goal.maxRounds} · 驱动：{armed ? '已激活' : '未激活'}
              </div>
            </div>
            <Badge tone={tone}>{label}</Badge>
          </div>

          {goal.completionSummary && (
            <div className="text-xs text-[var(--hh-ok)] border-l-2 border-[var(--hh-ok)] pl-2.5 py-0.5">
              {goal.completionSummary}
            </div>
          )}

          {goal.blockedReason && (
            <div className="text-xs text-[var(--hh-warn)] border-l-2 border-[var(--hh-warn)] pl-2.5 py-0.5">
              受阻原因：{goal.blockedReason}
            </div>
          )}

          {goal.evidence.length > 0 && (
            <div className="space-y-1 max-h-32 overflow-y-auto pt-2 border-t border-[var(--hh-border)]">
              <div className="text-[11px] font-medium text-[var(--hh-text-tertiary)]">完成证据</div>
              {goal.evidence.slice(-3).map((ev, i) => (
                <div key={i} className="text-xs text-[var(--hh-text-secondary)]">{ev.summary}</div>
              ))}
            </div>
          )}

          {error && <div role="alert" className="text-xs text-[var(--hh-err)]">{error}</div>}

          {goal.status !== 'complete' && (
            <div className="space-y-2.5 pt-2.5 border-t border-[var(--hh-border)]">
              <div className="flex items-center gap-1.5 flex-wrap">
                {(!armed || goal.status === 'paused' || goal.status === 'blocked') && !exhausted && (
                  <Button size="xs" variant="primary" disabled={busy} onClick={() => { void act('resume'); }}>
                    <Play className="w-3 h-3" /> 恢复续行
                  </Button>
                )}
                {armed && goal.status === 'active' && (
                  <Button size="xs" variant="secondary" disabled={busy} onClick={() => { void act('pause'); }}>
                    <Pause className="w-3 h-3" /> 暂停
                  </Button>
                )}
                <Button size="xs" variant="danger" disabled={busy} onClick={() => { void act('stop'); }}>
                  <Square className="w-3 h-3" /> 停止
                </Button>
              </div>
              <div className="flex items-center gap-1.5">
                <Input
                  type="number"
                  min={1}
                  max={1000}
                  value={budgetInput}
                  onChange={e => setBudgetInput(e.target.value)}
                  className="h-7 text-xs w-20 tabular-nums"
                />
                <Button size="xs" variant="ghost" disabled={busy} onClick={() => { void updateBudget(); }}>
                  更新轮次上限
                </Button>
              </div>
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function DesktopPopover({ sessionId }: { readonly sessionId: string }) {
  const [open, setOpen] = useState(false);
  const [sessionState, setSessionState] = useState<DesktopSessionView | null>(null);
  const [controlUnknown, setControlUnknown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [perms, setPerms] = useState<Record<string, unknown> | null>(null);

  const load = async () => {
    setError(null);
    try {
      const [mgr, sess] = await Promise.all([fetchDesktopManager(), fetchSessionDesktop(sessionId)]);
      setSessionState({ ...sess, control: mgr.mode });
      setControlUnknown(false);
    } catch (err) {
      setControlUnknown(true);
      setError(describeError(err));
    }
  };

  useEffect(() => {
    setSessionState(null); setControlUnknown(false); setError(null); setPerms(null); setOpen(false);
  }, [sessionId]);

  const act = async (action: 'take' | 'release' | 'release_inputs') => {
    setBusy(true); setError(null);
    try {
      const res = await controlDesktop(sessionId, { requestId: crypto.randomUUID(), action });
      if (!res.accepted && res.error) setError(res.error.message);
      setSessionState(res.state);
      setControlUnknown(false);
    } catch (err) {
      setControlUnknown(true);
      setError(describeError(err));
    } finally { setBusy(false); }
  };

  const recover = async () => {
    setBusy(true); setError(null);
    try {
      const res = await recoverDesktop(sessionId, crypto.randomUUID());
      setSessionState(res.state);
      setControlUnknown(false);
    } catch (err) { setError(describeError(err)); }
    finally { setBusy(false); }
  };

  const probe = async () => {
    setBusy(true); setError(null);
    try {
      const res = await probeDesktopPermissions(sessionId, crypto.randomUUID());
      setPerms(res.permissions ?? null);
      if (!res.accepted && res.error) setError(res.error.message);
    } catch (err) { setError(describeError(err)); }
    finally { setBusy(false); }
  };

  const isHuman = open && !controlUnknown && sessionState?.control === 'human';

  return (
    <Popover.Root open={open} onOpenChange={next => { setOpen(next); if (next) void load(); }}>
      <Popover.Trigger asChild>
        <button
          type="button"
          data-header-desktop
          title="macOS 物理桌面控制与接管"
          className={clsx(
            'inline-flex items-center gap-1.5 h-7 px-2 rounded-[6px] text-xs cursor-pointer transition-colors hover:bg-[var(--hh-bg-hover)]',
            isHuman ? 'text-[var(--hh-warn)] font-medium' : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)]',
          )}
        >
          <Monitor className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">桌面</span>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={8}
          className="z-50 w-[320px] max-w-[calc(100vw-24px)] rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-lg)] p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[var(--hh-text-primary)]">
              {controlUnknown ? '控制权待确认' : sessionState?.control === 'human' ? '人类接管中' : sessionState?.control === 'agent' ? '允许 Agent 控制' : '状态切换中'}
            </span>
            <button type="button" onClick={() => { void load(); }} className="p-1 rounded hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-tertiary)] cursor-pointer" title="重新读取">
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
          <p className="text-[11.5px] text-[var(--hh-text-secondary)] m-0">
            物理桌面为全机共享资源。接管后会立即阻断所有会话的桌面输入并释放按住的按键。
          </p>
          {error && <div role="alert" className="text-xs text-[var(--hh-err)]">{error}</div>}
          <div className="flex items-center gap-1.5 flex-wrap">
            <Button size="xs" variant="primary" disabled={busy} onClick={() => { void act('take'); }}>立即接管</Button>
            <Button size="xs" variant="secondary" disabled={busy} onClick={() => { void act('release'); }}>归还 Agent</Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => { void act('release_inputs'); }}>释放按键</Button>
          </div>
          <div className="flex items-center gap-1.5 pt-2 border-t border-[var(--hh-border)] flex-wrap">
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => { void probe(); }}>
              <ShieldCheck className="w-3.5 h-3.5" /> 检测 TCC 权限
            </Button>
            {sessionState?.status === 'quarantined' && (
              <Button size="xs" variant="outline" disabled={busy} onClick={() => { void recover(); }}>恢复连接</Button>
            )}
          </div>
          {perms && (
            <pre className="m-0 p-2 rounded-[6px] bg-[var(--hh-code-bg)] text-[11px] font-mono overflow-x-auto">
              {JSON.stringify(perms, null, 2)}
            </pre>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function SessionHeader({
  session,
  activity,
  workflow,
  goal,
  forkOpen,
  setForkOpen,
  reviewOpen,
  setReviewOpen,
}: {
  readonly session: SessionRecord | null;
  readonly activity: SessionActivity;
  readonly workflow: WorkflowView | null;
  readonly goal: GoalView | null;
  readonly forkOpen: boolean;
  readonly setForkOpen: (open: boolean) => void;
  readonly reviewOpen: boolean;
  readonly setReviewOpen: (open: boolean) => void;
}) {
  const info = useSystemStore(s => s.info);
  const leftOpen = useUiStore(s => s.leftSidebarOpen);
  const toggleLeft = useUiStore(s => s.toggleLeftSidebar);
  const setMobileLeftOpen = useUiStore(s => s.setMobileLeftOpen);
  const workbench = useUiStore(s => s.getWorkbench(session?.sessionId ?? null));
  const setWorkbenchOpen = useUiStore(s => s.setWorkbenchOpen);

  const renameSession = useSessionsStore(s => s.renameActiveOrTargetSession);
  const selectSession = useSessionsStore(s => s.selectSession);
  const loadSessions = useSessionsStore(s => s.loadSessions);
  const refreshGoal = useSessionsStore(s => s.refreshGoal);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [isolateWorktree, setIsolateWorktree] = useState(true);
  const [reviewKind, setReviewKind] = useState<'uncommitted' | 'commit' | 'base'>('uncommitted');
  const [reviewRef, setReviewRef] = useState('');
  const [wfBusy, setWfBusy] = useState(false);
  const [wfError, setWfError] = useState<string | null>(null);

  const isActive = activity.kind !== 'idle';
  const reviewing = workflow?.profile.kind === 'review';

  const commitTitle = async () => {
    setEditingTitle(false);
    if (!session) return;
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === (session.title ?? '')) return;
    try { await renameSession(session.sessionId, trimmed); } catch { /* ignore */ }
  };

  const doFork = async () => {
    if (!session) return;
    setWfBusy(true); setWfError(null);
    try {
      const next = await forkSession(session.sessionId, { worktree: isolateWorktree });
      await loadSessions(false);
      await selectSession(next.sessionId);
      setForkOpen(false);
    } catch (err) { setWfError(describeError(err)); }
    finally { setWfBusy(false); }
  };

  const doReview = async () => {
    if (!session) return;
    setWfBusy(true); setWfError(null);
    try {
      const target: ReviewTarget =
        reviewKind === 'uncommitted'
          ? { kind: 'uncommitted' }
          : reviewKind === 'commit'
            ? { kind: 'commit', commit: reviewRef.trim() }
            : { kind: 'base', base: reviewRef.trim() };
      const res = await startReview(session.sessionId, target);
      await loadSessions(false);
      await selectSession(res.session.sessionId);
      setReviewOpen(false);
    } catch (err) { setWfError(describeError(err)); }
    finally { setWfBusy(false); }
  };

  return (
    <header
      data-session-header
      className="h-11 px-3 sm:px-4 border-b border-[var(--hh-border)] bg-[var(--hh-bg-canvas)] flex items-center justify-between gap-2 shrink-0"
    >
      {/* Pure Typographic Breadcrumb — zero boxed badges */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <button
          type="button"
          onClick={() => setMobileLeftOpen(true)}
          aria-label="打开会话导航"
          className="lg:hidden p-1.5 rounded-[6px] text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer shrink-0"
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        {!leftOpen && (
          <button
            type="button"
            onClick={toggleLeft}
            title="展开左侧栏 (⌘B)"
            aria-label="展开左侧栏"
            className="hidden lg:inline-flex p-1.5 rounded-[6px] text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer shrink-0"
          >
            <PanelLeft className="w-4 h-4" />
          </button>
        )}

        {session ? (
          <div className="flex items-center gap-2 min-w-0">
            {editingTitle ? (
              <input
                value={titleDraft}
                onChange={e => setTitleDraft(e.target.value)}
                onBlur={() => { void commitTitle(); }}
                onKeyDown={e => {
                  if (e.key === 'Enter') void commitTitle();
                  if (e.key === 'Escape') setEditingTitle(false);
                }}
                autoFocus
                data-header-title-input
                className="h-7 px-1.5 rounded-[5px] border border-[var(--hh-border-focus)] bg-[var(--hh-bg-surface)] text-[13.5px] font-semibold text-[var(--hh-text-primary)] focus:outline-none max-w-[260px]"
              />
            ) : (
              <button
                type="button"
                data-header-title
                onClick={() => {
                  setTitleDraft(session.title ?? '');
                  setEditingTitle(true);
                }}
                title="点击重命名会话"
                className="text-[13.5px] font-semibold text-[var(--hh-text-primary)] truncate hover:text-[var(--hh-accent)] transition-colors cursor-pointer max-w-[220px] sm:max-w-[300px]"
              >
                {session.title?.trim() || '未命名会话'}
              </button>
            )}

            <span className="hidden md:inline text-[var(--hh-border-strong)] select-none">/</span>
            <span
              title={session.cwd}
              className="hidden md:inline font-mono text-[12px] text-[var(--hh-text-tertiary)] truncate max-w-[160px]"
            >
              {pathBasename(session.cwd)}
            </span>

            {reviewing && <Badge tone="accent" className="ml-1">只读审查</Badge>}
            {workflow?.lineage && <Badge tone="neutral" className="ml-1">· 分叉</Badge>}
            {info?.demo && <Badge tone="warn" className="ml-1">Demo</Badge>}
          </div>
        ) : (
          <span className="text-[13.5px] text-[var(--hh-text-tertiary)]">未选择会话</span>
        )}
      </div>

      {/* Quiet Ghost Header Controls */}
      {session && (
        <div className="flex items-center gap-0.5 shrink-0">
          {goal?.goal && <GoalPopover sessionId={session.sessionId} goalView={goal} onRefresh={refreshGoal} />}

          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                data-header-workflow
                className="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-xs text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer"
              >
                <GitFork className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">工作流</span>
                <ChevronDown className="w-3 h-3 opacity-60" />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                align="end"
                sideOffset={6}
                className="z-50 min-w-[210px] rounded-[8px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)] p-1 shadow-[var(--hh-shadow-md)]"
              >
                <DropdownMenu.Item
                  disabled={isActive}
                  onSelect={() => { setWfError(null); setForkOpen(true); }}
                  className="flex items-center gap-2 px-2.5 py-2 rounded-[5px] text-xs text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-45 cursor-pointer outline-none"
                >
                  <GitFork className="w-3.5 h-3.5 text-[var(--hh-accent)]" />
                  <div>
                    <div className="font-medium">从此处分叉会话</div>
                    <div className="text-[11px] text-[var(--hh-text-tertiary)]">可创建独立 Git Worktree</div>
                  </div>
                </DropdownMenu.Item>
                {!reviewing && (
                  <DropdownMenu.Item
                    disabled={isActive}
                    onSelect={() => { setWfError(null); setReviewOpen(true); }}
                    className="flex items-center gap-2 px-2.5 py-2 rounded-[5px] text-xs text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-45 cursor-pointer outline-none"
                  >
                    <FileSearch className="w-3.5 h-3.5 text-[var(--hh-accent)]" />
                    <div>
                      <div className="font-medium">开启只读代码审查</div>
                      <div className="text-[11px] text-[var(--hh-text-tertiary)]">固定差异并仅开放只读工具</div>
                    </div>
                  </DropdownMenu.Item>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>

          <DesktopPopover sessionId={session.sessionId} />

          <button
            type="button"
            data-workbench-toggle
            onClick={() => setWorkbenchOpen(session.sessionId, !workbench.open)}
            title={workbench.open ? '收起右侧工作台 (⌘⇧B)' : '展开右侧工作台 (⌘⇧B)'}
            className={clsx(
              'inline-flex items-center gap-1.5 h-7 px-2 rounded-[6px] text-xs cursor-pointer transition-colors',
              workbench.open
                ? 'bg-[var(--hh-bg-active)] text-[var(--hh-accent)] font-medium'
                : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
            )}
          >
            <PanelRight className="w-3.5 h-3.5" />
            <span className="hidden md:inline">工作台</span>
          </button>
        </div>
      )}

      {/* Fork Modal */}
      <ModalDialog
        open={forkOpen}
        onOpenChange={setForkOpen}
        title="从当前对话分叉"
        description={reviewing ? '复制当前历史，新会话仍保持只读审查身份。' : '保留原会话不变，在新会话中独立继续探索。'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setForkOpen(false)}>取消</Button>
            <Button variant="primary" data-fork-submit disabled={wfBusy || isActive} onClick={() => { void doFork(); }}>
              {wfBusy ? '创建中…' : '分叉并打开'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <label className="flex items-start gap-2.5 text-xs text-[var(--hh-text-primary)] cursor-pointer">
            <input
              type="checkbox"
              checked={isolateWorktree}
              onChange={e => setIsolateWorktree(e.target.checked)}
              className="mt-0.5 accent-[var(--hh-accent)]"
            />
            <div>
              <div className="font-medium">创建独立 Git worktree</div>
              <div className="text-[var(--hh-text-tertiary)] mt-0.5">
                基于当前 HEAD 创建隔离分支目录；源目录的未提交文件不会自动复制过去。
              </div>
            </div>
          </label>
          {wfError && <div role="alert" className="text-xs text-[var(--hh-err)]">{wfError}</div>}
        </div>
      </ModalDialog>

      {/* Code Review Modal */}
      <ModalDialog
        open={reviewOpen}
        onOpenChange={setReviewOpen}
        title="开启只读代码审查"
        description="新会话固定所选 Git 差异快照，工具白名单严格限制为只读检查与代码导航。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setReviewOpen(false)}>取消</Button>
            <Button
              variant="primary"
              data-review-submit
              disabled={wfBusy || isActive || (reviewKind !== 'uncommitted' && reviewRef.trim() === '')}
              onClick={() => { void doReview(); }}
            >
              {wfBusy ? '准备中…' : '打开审查会话'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="hh-review-kind" className="text-xs font-medium text-[var(--hh-text-secondary)]">比较范围</label>
            <Select
              id="hh-review-kind"
              data-review-target
              value={reviewKind}
              onChange={e => {
                const v = e.target.value;
                if (v === 'uncommitted' || v === 'commit' || v === 'base') setReviewKind(v);
              }}
            >
              <option value="uncommitted">未提交的本地修改</option>
              <option value="commit">指定单次提交</option>
              <option value="base">与基准分支比较</option>
            </Select>
          </div>
          {reviewKind !== 'uncommitted' && (
            <div className="space-y-1.5">
              <label htmlFor="hh-review-ref" className="text-xs font-medium text-[var(--hh-text-secondary)]">
                {reviewKind === 'commit' ? '提交 SHA 或引用' : '基准分支名（如 main）'}
              </label>
              <Input
                id="hh-review-ref"
                value={reviewRef}
                onChange={e => setReviewRef(e.target.value)}
                placeholder={reviewKind === 'commit' ? 'HEAD 或 commit hash' : 'main'}
              />
            </div>
          )}
          {wfError && <div role="alert" className="text-xs text-[var(--hh-err)]">{wfError}</div>}
        </div>
      </ModalDialog>
    </header>
  );
}
