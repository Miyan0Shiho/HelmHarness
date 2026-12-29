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
  CheckCircle2,
  XCircle,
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
import { ApiError, describeError } from '../../api/client.ts';
import type {
  DesktopSessionView,
  GoalView,
  ReviewTarget,
  SessionActivity,
  SessionRecord,
  WorkflowView,
} from '../../api/types.ts';
import { useSessionsStore, watchSelection } from '../../stores/sessions-store.ts';
import { useSystemStore } from '../../stores/system-store.ts';
import { commandRestriction } from '../../lib/command-sandbox.ts';
import { formatElapsed, isImeComposing, pathBasename } from '../../lib/format.ts';
import { describeGoal } from '../../lib/goal-presentation.ts';
import { useElapsedMs } from '../../lib/use-elapsed.ts';
import { Badge, Button, HelmMark, Input, ModalDialog, SelectField } from '../ui/primitives.tsx';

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
  // Keep the version from the first edit, even if another tab updates the
  // header while the user is typing. Only a fresh edit can use that version.
  const [draft, setDraft] = useState<{ revision: number; value: string } | null>(null);
  const goal = goalView.goal;
  if (!goal) return null;

  const { label, tone, terminal, primaryAction } = describeGoal(goal, goalView.driver?.armed === true);
  const expired = draft !== null && draft.revision !== goal.revision;
  const noRounds = !terminal && primaryAction === null && goal.roundsUsed >= goal.maxRounds;

  const failed = async (err: unknown, operation: 'resume' | 'budget' | 'stop' | 'pause' | 'cancel') => {
    if (err instanceof ApiError && err.code === 'GOAL_REVISION_CONFLICT') {
      setError(operation === 'budget'
        ? '目标已变化，未修改轮次上限。请核对最新状态后重新填写。'
        : '目标已变化，本次未继续执行。请核对最新目标、进度和受阻原因后再决定。');
      await onRefresh();
    } else if (err instanceof ApiError && err.code === 'GOAL_STORE_FAILURE') {
      setError('无法确认目标状态已保存。请先核对运行记录和最新状态，再决定是否重试。');
      await onRefresh();
    } else { setError(describeError(err)); }
  };

  const act = async (action: 'resume' | 'pause' | 'stop' | 'cancel') => {
    setBusy(true); setError(null);
    try {
      if (action === 'cancel') {
        await controlGoal(sessionId, { action: 'cancel', goalId: goal.goalId, reason: '用户手动取消目标' });
      } else if (action === 'resume') {
        await controlGoal(sessionId, { action, goalId: goal.goalId, expectedRevision: goal.revision });
      } else {
        await controlGoal(sessionId, { action, goalId: goal.goalId });
      }
      await onRefresh();
    } catch (err) { await failed(err, action); }
    finally { setBusy(false); }
  };

  const updateBudget = async () => {
    if (!draft || expired || busy) return;
    const num = Number(draft.value);
    if (!Number.isInteger(num) || num < 1 || num > 1000) {
      setError('轮次上限需为 1–1000 的整数。');
      return;
    }
    setBusy(true); setError(null);
    try {
      await controlGoal(sessionId, { action: 'budget', goalId: goal.goalId, expectedRevision: draft.revision, maxRounds: num });
      setDraft(null);
      await onRefresh();
    } catch (err) { await failed(err, 'budget'); }
    finally { setBusy(false); }
  };

  return (
    <Popover.Root onOpenChange={open => { if (open) { setError(null); setDraft(null); void onRefresh(); } }}>
      <Popover.Trigger asChild>
        <button
          type="button"
          data-header-goal
          className={clsx(
            'inline-flex items-center gap-1.5 h-7 px-2 rounded-[6px] text-[12px] font-medium cursor-pointer transition-colors hover:bg-[var(--hh-bg-hover)]',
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
          collisionPadding={12}
          className="z-50 w-[340px] max-w-[calc(100vw-24px)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto overscroll-contain [overflow-wrap:anywhere] rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] shadow-[var(--hh-shadow-lg)] p-4 space-y-3"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="max-h-[24dvh] overflow-y-auto whitespace-pre-wrap text-[13px] font-semibold text-[var(--hh-text-primary)]">{goal.objective}</div>
              <div className="text-[11px] text-[var(--hh-text-tertiary)] mt-0.5 tabular-nums">
                进度 {goal.roundsUsed} / {goal.maxRounds} 轮
                {!terminal && (primaryAction === 'pause' ? ' · 自动续行中' : ' · 未激活')}
              </div>
            </div>
            <Badge tone={tone}>{label}</Badge>
          </div>

          {goal.completionSummary && (
            <div className="text-[12px] text-[var(--hh-ok)] border-l-2 border-[var(--hh-ok)] pl-2.5 py-0.5">
              {goal.completionSummary}
            </div>
          )}

          {goal.blockedReason && (
            <div className="text-[12px] text-[var(--hh-warn)] border-l-2 border-[var(--hh-warn)] pl-2.5 py-0.5">
              {goal.status === 'cancelled' ? '取消原因' : '受阻原因'}：{goal.blockedReason}
            </div>
          )}

          {goal.evidence.length > 0 && (
            <div className="space-y-1 max-h-32 overflow-y-auto pt-2 border-t border-[var(--hh-border)]">
              <div className="text-[11px] font-medium text-[var(--hh-text-tertiary)]">报告的完成依据，未经独立验证</div>
              {goal.evidence.slice(-3).map((ev, i) => (
                <div key={i} className="text-[12px] text-[var(--hh-text-secondary)]">{ev.summary}</div>
              ))}
            </div>
          )}

          {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}

          {!terminal && (
            <div className="space-y-2.5 pt-2.5 border-t border-[var(--hh-border)]">
              {(goal.status === 'blocked' || noRounds) && (
                <p className="m-0 text-[12px] leading-relaxed text-[var(--hh-text-secondary)]">
                  {goal.status === 'blocked' && '恢复前请核对上次运行的文件变化和服务商用量。'}
                  {noRounds && (goal.roundsUsed >= 1000
                    ? '已达到单个目标的轮次上限，无法继续自动执行。'
                    : '可用轮次已用完。如需继续，请先提高上限，再点击「继续执行」。')}
                </p>
              )}
              <div className="flex items-center gap-1.5 flex-wrap">
                {primaryAction === 'resume' && (
                  <Button size="xs" variant="primary" disabled={busy} onClick={() => { void act('resume'); }}>
                    <Play className="w-3 h-3" /> 继续执行
                  </Button>
                )}
                {primaryAction === 'pause' && (
                  <Button size="xs" variant="secondary" disabled={busy} onClick={() => { void act('pause'); }}>
                    <Pause className="w-3 h-3" /> 暂停
                  </Button>
                )}
                <Button size="xs" variant="danger" disabled={busy} onClick={() => { void act('stop'); }}>
                  <Square className="w-3 h-3" /> 停止
                </Button>
                <Button size="xs" variant="ghost" disabled={busy} onClick={() => { void act('cancel'); }}>
                  取消目标
                </Button>
              </div>
              <div className="flex items-center gap-1.5">
                <Input
                  type="number"
                  aria-label="目标轮次上限"
                  min={1}
                  max={1000}
                  disabled={busy || expired}
                  value={draft?.value ?? String(goal.maxRounds)}
                  onChange={e => {
                    const value = e.target.value;
                    setDraft(prev => ({ revision: prev?.revision ?? goal.revision, value }));
                  }}
                  className="h-7 text-[12px] w-20 tabular-nums"
                />
                <Button size="xs" variant="ghost" disabled={busy || expired || !draft} onClick={() => { void updateBudget(); }}>
                  调整轮次上限
                </Button>
              </div>
              {expired && (
                <div role="status" className="space-y-1 text-[12px] leading-relaxed text-[var(--hh-warn)]">
                  <p className="m-0">目标已变化，当前上限为 {goal.maxRounds} 轮。请核对后重新填写。</p>
                  <Button size="xs" variant="outline" disabled={busy} onClick={() => { setDraft(null); setError(null); }}>
                    使用最新上限
                  </Button>
                </div>
              )}
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

const PERM_LABELS: Readonly<Record<string, string>> = {
  accessibility: '辅助功能权限',
  screenRecording: '屏幕录制权限',
  screen_recording: '屏幕录制权限',
  automation: '自动化控制',
  inputMonitoring: '输入监控',
};

function formatPermissionEntries(perms: Record<string, unknown>): readonly { key: string; label: string; ok: boolean | null; detail?: string }[] {
  return Object.entries(perms).map(([key, val]) => {
    const label = PERM_LABELS[key] ?? key;
    if (typeof val === 'boolean') return { key, label, ok: val };
    if (val && typeof val === 'object' && 'granted' in val) {
      const rec = val as { granted?: unknown; status?: unknown };
      return {
        key,
        label,
        ok: typeof rec.granted === 'boolean' ? rec.granted : null,
        detail: typeof rec.status === 'string' ? rec.status : undefined,
      };
    }
    return { key, label, ok: null, detail: String(val) };
  });
}

function DesktopDialog({
  sessionId,
  open,
  onOpenChange,
  onStateChange,
}: {
  readonly sessionId: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onStateChange: (state: DesktopSessionView | null) => void;
}) {
  const [sessionState, setSessionState] = useState<DesktopSessionView | null>(null);
  const [controlUnknown, setControlUnknown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [perms, setPerms] = useState<Record<string, unknown> | null>(null);

  const load = async () => {
    setError(null);
    try {
      const [mgr, sess] = await Promise.all([fetchDesktopManager(), fetchSessionDesktop(sessionId)]);
      const next = { ...sess, control: mgr.mode };
      setSessionState(next);
      onStateChange(next);
      setControlUnknown(false);
    } catch (err) {
      setControlUnknown(true);
      setError(describeError(err));
    }
  };

  useEffect(() => {
    if (open) void load();
  }, [open, sessionId]);

  const act = async (action: 'take' | 'release' | 'release_inputs') => {
    setBusy(true); setError(null);
    try {
      const res = await controlDesktop(sessionId, { requestId: crypto.randomUUID(), action });
      if (!res.ok && res.error) setError(res.error.message);
      const nextSession = res.session ?? (sessionState ? { ...sessionState, control: res.view.mode, revision: res.view.revision } : null);
      if (nextSession) {
        setSessionState(nextSession);
        onStateChange(nextSession);
      } else {
        await load();
      }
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
      const nextSession = res.session ?? (sessionState ? { ...sessionState, control: res.view.mode, revision: res.view.revision } : null);
      if (nextSession) {
        setSessionState(nextSession);
        onStateChange(nextSession);
      } else {
        await load();
      }
      setControlUnknown(false);
    } catch (err) { setError(describeError(err)); }
    finally { setBusy(false); }
  };

  const probe = async () => {
    setBusy(true); setError(null);
    try {
      const res = await probeDesktopPermissions(sessionId, crypto.randomUUID());
      setPerms(res.permissions ?? null);
      if (!res.ok && res.error) setError(res.error.message);
    } catch (err) { setError(describeError(err)); }
    finally { setBusy(false); }
  };

  const permRows = perms ? formatPermissionEntries(perms) : [];

  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      title="macOS 桌面控制"
      description="接管后会立即暂停 Agent 的键鼠操作并释放所有按键。"
      maxWidth="max-w-md"
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--hh-border)]">
          <div className="space-y-0.5">
            <div className="text-[12px] text-[var(--hh-text-tertiary)]">当前控制权</div>
            <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">
              {controlUnknown
                ? '状态待确认'
                : sessionState?.control === 'human'
                  ? '人工接管中'
                  : sessionState?.control === 'agent'
                    ? '允许 Agent 操作'
                    : '状态切换中'}
            </div>
          </div>
          <Button size="xs" variant="ghost" onClick={() => { void load(); }} title="刷新状态">
            <RefreshCw className="w-3.5 h-3.5" />
          </Button>
        </div>

        {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}

        <div className="flex items-center gap-2 flex-wrap">
          <Button size="sm" variant="primary" disabled={busy} onClick={() => { void act('take'); }}>
            立即接管
          </Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => { void act('release'); }}>
            归还 Agent
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void act('release_inputs'); }}>
            释放按键
          </Button>
          {sessionState?.status === 'quarantined' && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => { void recover(); }}>
              恢复连接
            </Button>
          )}
        </div>

        <div className="pt-3 border-t border-[var(--hh-border)] space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-[12px] text-[var(--hh-text-secondary)]">系统权限检查</span>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => { void probe(); }}>
              <ShieldCheck className="w-3.5 h-3.5" /> 检测权限
            </Button>
          </div>
          {permRows.length > 0 && (
            <div className="divide-y divide-[var(--hh-border)] rounded-[8px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] px-3">
              {permRows.map(row => (
                <div key={row.key} className="py-2 flex items-center justify-between text-[12px]">
                  <span className="text-[var(--hh-text-primary)]">{row.label}</span>
                  {row.ok === true ? (
                    <span className="inline-flex items-center gap-1 text-[var(--hh-ok)]">
                      <CheckCircle2 className="w-3.5 h-3.5" /> 已授权
                    </span>
                  ) : row.ok === false ? (
                    <span className="inline-flex items-center gap-1 text-[var(--hh-warn)]">
                      <XCircle className="w-3.5 h-3.5" /> 未授权
                    </span>
                  ) : (
                    <span className="text-[var(--hh-text-tertiary)]">{row.detail ?? '未知'}</span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}

const REVIEW_OPTIONS = [
  { value: 'uncommitted', label: '未提交的本地修改' },
  { value: 'commit', label: '指定单次提交' },
  { value: 'base', label: '与基准分支比较' },
] as const;

export function SessionHeader({
  session,
  activity,
  streamStatus = 'connected',
  workflow,
  goal,
  forkOpen,
  setForkOpen,
  reviewOpen,
  setReviewOpen,
  showLeftToggle,
  onOpenLeft,
  rightVisible,
  onToggleRight,
}: {
  readonly session: SessionRecord | null;
  readonly activity: SessionActivity;
  readonly streamStatus?: 'idle' | 'connecting' | 'connected' | 'reconnecting';
  readonly workflow: WorkflowView | null;
  readonly goal: GoalView | null;
  readonly forkOpen: boolean;
  readonly setForkOpen: (open: boolean) => void;
  readonly reviewOpen: boolean;
  readonly setReviewOpen: (open: boolean) => void;
  readonly showLeftToggle: boolean;
  readonly onOpenLeft: () => void;
  readonly rightVisible: boolean;
  readonly onToggleRight: () => void;
}) {
  const info = useSystemStore(s => s.info);

  const renameSession = useSessionsStore(s => s.renameActiveOrTargetSession);
  const selectSession = useSessionsStore(s => s.selectSession);
  const loadSessions = useSessionsStore(s => s.loadSessions);
  const refreshGoal = useSessionsStore(s => s.refreshGoal);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [isolateWorktree, setIsolateWorktree] = useState(true);
  const [reviewKind, setReviewKind] = useState<'uncommitted' | 'commit' | 'base'>('uncommitted');
  const [reviewRef, setReviewRef] = useState('');
  const [desktopOpen, setDesktopOpen] = useState(false);
  const [desktopState, setDesktopState] = useState<DesktopSessionView | null>(null);
  const [wfBusy, setWfBusy] = useState(false);
  const [wfError, setWfError] = useState<string | null>(null);

  useEffect(() => {
    setDesktopState(null);
    setDesktopOpen(false);
  }, [session?.sessionId]);

  const isActive = activity.kind !== 'idle';
  const runElapsedMs = useElapsedMs(
    activity.kind === 'run' ? activity.run.createdAt : null,
    activity.kind === 'run',
  );
  const reviewing = workflow?.profile.kind === 'review';
  const desktopNeedsAttention = desktopState?.control === 'human' || desktopState?.status === 'quarantined';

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
      const current = watchSelection(session.sessionId);
      const next = await forkSession(session.sessionId, { worktree: isolateWorktree });
      await loadSessions(false);
      if (!current()) return;
      setForkOpen(false);
      await selectSession(next.sessionId);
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
      const current = watchSelection(session.sessionId);
      const res = await startReview(session.sessionId, target);
      await loadSessions(false);
      if (!current()) return;
      setReviewOpen(false);
      await selectSession(res.session.sessionId);
    } catch (err) { setWfError(describeError(err)); }
    finally { setWfBusy(false); }
  };

  const sessionBranches = useSessionsStore(s => s.sessionBranches);
  const activeBranchIdx = sessionBranches.findIndex(b => b.isCurrent);
  const branchCount = sessionBranches.length;

  const sandboxSummary = commandRestriction(info?.sandboxAvailable) ?? (workflow?.execution
    ? `${workflow.execution.mode === 'workspace-write' ? '工作区可写' : workflow.execution.mode === 'read-only' ? '只读沙箱' : '完全访问'} · ${workflow.execution.network === 'off' ? '离线' : '联网'}`
    : null);

  return (
    <header
      data-session-header
      className="h-11 px-3 sm:px-4 border-b border-[var(--hh-border)] bg-[var(--hh-bg-canvas)] flex items-center justify-between gap-2 shrink-0"
    >
      {/* Clean Typographic Breadcrumb */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        {showLeftToggle && (
          <button
            type="button"
            onClick={onOpenLeft}
            title="展开左侧栏 (⌘B)"
            aria-label="展开左侧栏"
            className="inline-flex p-1.5 rounded-[6px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer shrink-0 transition-colors"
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
                  if (e.key === 'Enter' && !isImeComposing(e)) void commitTitle();
                  if (e.key === 'Escape') setEditingTitle(false);
                }}
                autoFocus
                data-header-title-input
                className="h-7 px-2 rounded-[5px] border border-[var(--hh-border-focus)] bg-[var(--hh-bg-surface)] text-[13px] font-semibold text-[var(--hh-text-primary)] focus:outline-none max-w-[260px]"
              />
            ) : (
              <button
                type="button"
                data-header-title
                onClick={() => {
                  setTitleDraft(session.title ?? '');
                  setEditingTitle(true);
                }}
                title="点击重命名"
                className="text-[13px] font-semibold text-[var(--hh-text-primary)] truncate hover:text-[var(--hh-text-secondary)] transition-colors cursor-pointer max-w-[220px] sm:max-w-[300px]"
              >
                {session.title?.trim() || '未命名会话'}
              </button>
            )}

            <span className="hidden @[620px]:inline text-[var(--hh-border-strong)] select-none">/</span>
            <span
              title={session.cwd}
              className="hidden @[620px]:inline font-mono text-[12px] text-[var(--hh-text-tertiary)] truncate max-w-[160px]"
            >
              {pathBasename(session.cwd)}
            </span>

            {reviewing && <Badge tone="accent">只读审查</Badge>}
            {branchCount > 1 ? (
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    data-branch-switcher
                    title="切换对话分支"
                    className="inline-flex items-center gap-1 h-6 px-1.5 rounded-[5px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] text-[11px] font-medium text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer tabular-nums shrink-0"
                  >
                    <GitFork className="w-3 h-3" />
                    <span>{activeBranchIdx >= 0 ? activeBranchIdx + 1 : 1}/{branchCount}</span>
                    <ChevronDown className="w-2.5 h-2.5 opacity-60" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    align="start"
                    sideOffset={6}
                    className="z-50 min-w-[230px] max-w-[320px] rounded-[8px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] p-1 shadow-[var(--hh-shadow-md)]"
                  >
                    <div className="px-2 py-1 text-[11px] font-medium text-[var(--hh-text-tertiary)]">
                      对话分支树（{branchCount} 个分支）
                    </div>
                    {sessionBranches.map((branch, idx) => (
                      <DropdownMenu.Item
                        key={branch.sessionId}
                        onSelect={() => {
                          if (!branch.isCurrent) void selectSession(branch.sessionId);
                        }}
                        className={clsx(
                          'flex items-center justify-between gap-2 px-2 py-1.5 rounded-[5px] text-[12px] cursor-pointer outline-none',
                          branch.isCurrent
                            ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] font-medium'
                            : 'text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] hover:text-[var(--hh-text-primary)]',
                        )}
                      >
                        <span className="truncate">
                          #{idx + 1} {branch.title?.trim() || '未命名分支'}
                        </span>
                        <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums shrink-0">
                          {branch.messageCount} 条
                        </span>
                      </DropdownMenu.Item>
                    ))}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            ) : workflow?.lineage ? (
              <Badge tone="neutral">分叉</Badge>
            ) : null}
            {info?.demo && <Badge tone="neutral">演示</Badge>}
            {activity.kind === 'run' && runElapsedMs !== null && (
              <span
                data-header-elapsed
                className="inline-flex items-center gap-1 text-[11px] text-[var(--hh-text-secondary)] tabular-nums shrink-0"
              >
                <HelmMark size={12} calibrating className="text-[var(--hh-accent)]" />
                <span className="hidden @[420px]:inline">
                  {activity.run.status === 'awaiting_approval' ? '等待确认' : '运行中'}
                </span>
                <span>{formatElapsed(runElapsedMs)}</span>
              </span>
            )}
            {streamStatus === 'reconnecting' && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-warn-bg)] text-[11px] font-medium text-[var(--hh-warn)] shrink-0">
                <HelmMark size={12} calibrating className="text-[var(--hh-warn)]" />
                <span>重连中…</span>
              </span>
            )}
          </div>
        ) : (
          <span className="text-[13px] text-[var(--hh-text-tertiary)]">未选择会话</span>
        )}
      </div>

      {/* Quiet Right Controls — Desktop folded into Workflow menu unless actively engaged */}
      {session && (
        <div className="flex items-center gap-1 shrink-0">
          {goal?.goal && <GoalPopover key={goal.goal.goalId} sessionId={session.sessionId} goalView={goal} onRefresh={refreshGoal} />}

          {desktopNeedsAttention && (
            <button
              type="button"
              data-header-desktop
              onClick={() => setDesktopOpen(true)}
              className="inline-flex items-center gap-1.5 h-7 px-2 rounded-[6px] text-[12px] font-medium bg-[var(--hh-warn-bg)] text-[var(--hh-warn)] cursor-pointer"
            >
              <Monitor className="w-3.5 h-3.5" />
              <span>{desktopState?.control === 'human' ? '桌面已接管' : '桌面需恢复'}</span>
            </button>
          )}

          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                data-header-workflow
                className="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
              >
                <GitFork className="w-3.5 h-3.5" />
                <span className="hidden @[480px]:inline">工作流</span>
                <ChevronDown className="w-3 h-3 opacity-60" />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                align="end"
                sideOffset={6}
                className="z-50 min-w-[216px] rounded-[8px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] p-1 shadow-[var(--hh-shadow-md)]"
              >
                <DropdownMenu.Item
                  disabled={isActive}
                  onSelect={() => { setWfError(null); setForkOpen(true); }}
                  className="flex items-center gap-2.5 px-2.5 py-2 rounded-[5px] text-[12px] text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-45 cursor-pointer outline-none"
                >
                  <GitFork className="w-3.5 h-3.5 text-[var(--hh-text-secondary)] shrink-0" />
                  <div>
                    <div className="font-medium">从此处分叉会话</div>
                    <div className="text-[11px] text-[var(--hh-text-tertiary)]">可创建独立 Git 工作树</div>
                  </div>
                </DropdownMenu.Item>

                {!reviewing && (
                  <DropdownMenu.Item
                    disabled={isActive}
                    onSelect={() => { setWfError(null); setReviewOpen(true); }}
                    className="flex items-center gap-2.5 px-2.5 py-2 rounded-[5px] text-[12px] text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-45 cursor-pointer outline-none"
                  >
                    <FileSearch className="w-3.5 h-3.5 text-[var(--hh-text-secondary)] shrink-0" />
                    <div>
                      <div className="font-medium">开启只读代码审查</div>
                      <div className="text-[11px] text-[var(--hh-text-tertiary)]">固定差异快照，仅开放只读工具</div>
                    </div>
                  </DropdownMenu.Item>
                )}

                <DropdownMenu.Separator className="h-px bg-[var(--hh-border)] my-1" />

                <DropdownMenu.Item
                  onSelect={() => setDesktopOpen(true)}
                  className="flex items-center gap-2.5 px-2.5 py-2 rounded-[5px] text-[12px] text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer outline-none"
                >
                  <Monitor className="w-3.5 h-3.5 text-[var(--hh-text-secondary)] shrink-0" />
                  <div>
                    <div className="font-medium">桌面控制与接管</div>
                    <div className="text-[11px] text-[var(--hh-text-tertiary)]">管理本机键鼠控制与系统权限</div>
                  </div>
                </DropdownMenu.Item>

                {sandboxSummary && (
                  <>
                    <DropdownMenu.Separator className="h-px bg-[var(--hh-border)] my-1" />
                    <div className="px-2.5 py-1.5 text-[11px] text-[var(--hh-text-tertiary)]">
                      命令执行 · {sandboxSummary}
                    </div>
                  </>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>

          <button
            type="button"
            data-workbench-toggle
            onClick={onToggleRight}
            title={rightVisible ? '收起工作台 (⌘⇧B)' : '展开工作台 (⌘⇧B)'}
            className={clsx(
              'inline-flex items-center gap-1.5 h-7 px-2 rounded-[6px] text-[12px] cursor-pointer transition-colors',
              rightVisible
                ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] font-medium'
                : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
            )}
          >
            <PanelRight className="w-3.5 h-3.5" />
            <span className="hidden @[500px]:inline">工作台</span>
          </button>
        </div>
      )}

      {/* Desktop Control Dialog */}
      {session && (
        <DesktopDialog
          sessionId={session.sessionId}
          open={desktopOpen}
          onOpenChange={setDesktopOpen}
          onStateChange={setDesktopState}
        />
      )}

      {/* Fork Modal */}
      <ModalDialog
        open={forkOpen}
        onOpenChange={setForkOpen}
        title="从当前对话分叉"
        description={reviewing ? '复制当前历史，新会话保持只读审查状态。' : '保留原会话不变，在新会话中独立继续。'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setForkOpen(false)}>取消</Button>
            <Button variant="primary" data-fork-submit disabled={wfBusy || isActive} onClick={() => { void doFork(); }}>
              {wfBusy ? '创建中…' : '创建分叉'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <label className="flex items-start gap-2.5 text-[13px] text-[var(--hh-text-primary)] cursor-pointer">
            <input
              type="checkbox"
              checked={isolateWorktree}
              onChange={e => setIsolateWorktree(e.target.checked)}
              className="mt-1 accent-[var(--hh-primary)]"
            />
            <div>
              <div className="font-medium">创建独立 Git worktree</div>
              <div className="text-[12px] text-[var(--hh-text-tertiary)] mt-0.5">
                基于当前 HEAD 新建隔离目录，不影响原目录的未提交文件。
              </div>
            </div>
          </label>
          {wfError && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{wfError}</div>}
        </div>
      </ModalDialog>

      {/* Code Review Modal */}
      <ModalDialog
        open={reviewOpen}
        onOpenChange={setReviewOpen}
        title="开启只读代码审查"
        description="固定所选 Git 差异范围，仅允许只读检查工具。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setReviewOpen(false)}>取消</Button>
            <Button
              variant="primary"
              data-review-submit
              disabled={wfBusy || isActive || (reviewKind !== 'uncommitted' && reviewRef.trim() === '')}
              onClick={() => { void doReview(); }}
            >
              {wfBusy ? '准备中…' : '开始审查'}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="hh-review-kind" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">比较范围</label>
            <SelectField
              id="hh-review-kind"
              dataAttr="data-review-target"
              value={reviewKind}
              onValueChange={v => setReviewKind(v)}
              options={REVIEW_OPTIONS}
            />
          </div>
          {reviewKind !== 'uncommitted' && (
            <div className="space-y-1.5">
              <label htmlFor="hh-review-ref" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">
                {reviewKind === 'commit' ? '提交哈希或引用' : '基准分支名'}
              </label>
              <Input
                id="hh-review-ref"
                value={reviewRef}
                onChange={e => setReviewRef(e.target.value)}
                placeholder={reviewKind === 'commit' ? 'HEAD 或 commit hash' : 'main'}
              />
            </div>
          )}
          {wfError && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{wfError}</div>}
        </div>
      </ModalDialog>
    </header>
  );
}
