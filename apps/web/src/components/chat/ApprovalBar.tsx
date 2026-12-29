import { useCallback, useEffect, useRef, useState } from 'react';
import { needsGoalConsent } from '@helmharness/contracts/goal-consent';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  FileDiff,
  FilePlus2,
  Maximize2,
  MessageSquare,
  Minimize2,
  ShieldAlert,
  Terminal,
  X,
} from 'lucide-react';
import type { ApprovalOptions, ApprovalRequest, ApprovalResolutionAction } from '../../api/types.ts';
import { canHandlePromptShortcut, describeToolCall, formatElapsed, isImeComposing, prettyJson } from '../../lib/format.ts';
import { useElapsedMs } from '../../lib/use-elapsed.ts';
import { ApiError, describeError } from '../../api/client.ts';
import { Button, ModalDialog } from '../ui/primitives.tsx';
import { DiffView } from '../ui/DiffView.tsx';
import { FileRefChip, fileExtension } from '../ui/InlineRefChip.tsx';
import { CodeBlock } from './MarkdownView.tsx';
import { ApprovalRuleActions } from './ApprovalRuleActions.tsx';

function inferLanguage(path: string | null): string {
  if (!path) return 'text';
  const ext = fileExtension(path);
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'tsx',
    js: 'javascript',
    jsx: 'jsx',
    mjs: 'javascript',
    cjs: 'javascript',
    py: 'python',
    md: 'markdown',
    mdx: 'mdx',
    json: 'json',
    yaml: 'yaml',
    yml: 'yaml',
    sh: 'bash',
    zsh: 'bash',
    bash: 'bash',
    css: 'css',
    html: 'html',
    sql: 'sql',
    tex: 'latex',
    rs: 'rust',
    go: 'go',
  };
  return map[ext] ?? 'text';
}

function ApprovalToolIcon({ toolName }: { readonly toolName: string }) {
  if (toolName === 'write_file' || toolName === 'doc_generate') {
    return <FilePlus2 className="w-3.5 h-3.5 text-[var(--hh-warn)] shrink-0" />;
  }
  if (toolName === 'edit' || toolName === 'edit_file' || toolName === 'apply_patch' || toolName === 'doc_edit') {
    return <FileDiff className="w-3.5 h-3.5 text-[var(--hh-warn)] shrink-0" />;
  }
  if (toolName === 'shell' || toolName === 'run_shell' || toolName.startsWith('task_')) {
    return <Terminal className="w-3.5 h-3.5 text-[var(--hh-warn)] shrink-0" />;
  }
  return <ShieldAlert className="w-3.5 h-3.5 text-[var(--hh-warn)] shrink-0" />;
}

type ApprovalGrant = Exclude<ApprovalResolutionAction, 'deny'>;
interface PendingReview {
  readonly decision: ApprovalGrant;
  readonly reviewId: string;
  readonly repeated: boolean;
}

const confirmation: Record<ApprovalGrant, string> = {
  approve: '仍允许这一次',
  approve_session: '仍允许并保存本会话规则',
  approve_rule: '仍允许并保存跨会话规则',
};

function pendingReview(error: unknown, decision: ApprovalResolutionAction, repeated: boolean): PendingReview | null {
  if (decision === 'deny' || !(error instanceof ApiError) || error.status !== 409
    || error.code !== 'EVIDENCE_REVIEW_REQUIRED') return null;
  const reviewId = (error.detail as { reviewId?: unknown } | undefined)?.reviewId;
  return typeof reviewId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(reviewId)
    ? { decision, reviewId, repeated } : null;
}

interface ApprovalBarProps {
  readonly approvals: readonly ApprovalRequest[];
  readonly onDecide: (
    approvalId: string,
    decision: ApprovalResolutionAction,
    options?: ApprovalOptions,
  ) => Promise<void>;
  readonly onOpenFile?: (relPath: string) => void;
}

export function ApprovalBar(props: ApprovalBarProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const index = Math.max(0, props.approvals.findIndex(item => item.approvalId === selectedId));
  const current = props.approvals[index];
  // Replacing an approval unmounts its pending dialog, denial draft, keyboard
  // focus and async errors before a new decision can be submitted.
  return current ? (
    <ApprovalItem
      key={current.approvalId} {...props} current={current} clampedIdx={index}
      select={next => setSelectedId(props.approvals[next]?.approvalId ?? null)}
    />
  ) : null;
}

function ApprovalItem({ approvals, current, clampedIdx, select, onDecide, onOpenFile }: ApprovalBarProps & {
  readonly current: ApprovalRequest;
  readonly clampedIdx: number;
  readonly select: (index: number) => void;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showDenyNote, setShowDenyNote] = useState(false);
  const [denyNote, setDenyNote] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<PendingReview | null>(null);

  const waitingMs = useElapsedMs(current.createdAt, true);
  const submitting = useRef(false);

  const act = useCallback(async (decision: ApprovalResolutionAction, reason?: string, explicit?: PendingReview) => {
    if (submitting.current || (review && explicit !== review) || (explicit && explicit.decision !== decision)) return;
    submitting.current = true;
    setBusyId(current.approvalId);
    setError(null);
    try {
      await onDecide(current.approvalId, decision,
        explicit ? { reviewId: explicit.reviewId } : reason ? { reason } : undefined);
      setReview(null);
      setShowDenyNote(false);
      setDenyNote('');
    } catch (err) {
      const next = pendingReview(err, decision, explicit !== undefined);
      setReview(next);
      if (!next) setError(describeError(err));
    } finally {
      submitting.current = false;
      setBusyId(null);
    }
  }, [current, onDecide, review]);

  // Do not treat sending a message, an IME confirmation or an unrelated
  // focused button as permission to execute the pending tool.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === 'Enter' && !showDenyNote) {
        if (!canHandlePromptShortcut(e, '[data-approval-approve]')) return;
        e.preventDefault();
        void act('approve');
      } else if (e.key === 'Escape' && showDenyNote && !e.defaultPrevented && !isImeComposing(e)
        && !document.querySelector('[role="dialog"]')) {
        e.preventDefault();
        setShowDenyNote(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [current, showDenyNote, act]);

  const info = describeToolCall(current.toolName, current.input);
  const goalProposal = needsGoalConsent(current.toolName, current.input);
  const goalInput = goalProposal ? current.input as Record<string, unknown> : null;
  const hasPreview = info.previewKind !== 'none' && Boolean(info.contentPreview);
  const previewLines = info.contentPreview ? info.contentPreview.split('\n').length : 0;
  const isLongPreview = previewLines > 8;

  return (
    <div
      data-approval-bar
      data-approval-id={current.approvalId}
      onKeyDownCapture={event => {
        if ((event.key === 'Enter' || event.key === ' ') && event.repeat && event.target instanceof HTMLButtonElement) {
          event.preventDefault();
        }
      }}
      className="mx-auto w-full max-w-[800px] mb-2.5 rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-md)] overflow-hidden hh-animate-in"
    >
      <div className="flex">
        {/* Quiet 2px Amber Safety Detent Edge */}
        <div className="w-[2.5px] shrink-0 bg-[var(--hh-warn)]" />
        <div className="flex-1 min-w-0 px-4 py-3 space-y-2.5">
          {/* Header: Tool Icon + Action Verb + Clickable Blue File Chip + Queue Switcher */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <ApprovalToolIcon toolName={current.toolName} />
              <span className="text-[13px] font-semibold text-[var(--hh-text-primary)] shrink-0">
                允许{info.verb}
              </span>
              {info.filePath ? (
                <FileRefChip
                  relPath={info.filePath}
                  onClick={onOpenFile ? () => onOpenFile(info.filePath!) : undefined}
                />
              ) : info.target ? (
                <span className="font-mono text-[12px] text-[var(--hh-text-secondary)] truncate">
                  {info.target}
                </span>
              ) : null}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {approvals.length > 1 && (
                <div className="inline-flex items-center gap-0.5 rounded-[5px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] px-1 py-0.5 text-[11px] text-[var(--hh-text-secondary)] tabular-nums">
                  <button
                    type="button"
                    disabled={clampedIdx <= 0 || busyId !== null}
                    onClick={() => select(clampedIdx - 1)}
                    aria-label="上一项审批"
                    className="p-0.5 rounded hover:bg-[var(--hh-bg-hover)] disabled:opacity-35 cursor-pointer"
                  >
                    <ChevronLeft className="w-3 h-3" />
                  </button>
                  <span className="px-1">{clampedIdx + 1}/{approvals.length}</span>
                  <button
                    type="button"
                    disabled={clampedIdx >= approvals.length - 1 || busyId !== null}
                    onClick={() => select(clampedIdx + 1)}
                    aria-label="下一项审批"
                    className="p-0.5 rounded hover:bg-[var(--hh-bg-hover)] disabled:opacity-35 cursor-pointer"
                  >
                    <ChevronRight className="w-3 h-3" />
                  </button>
                </div>
              )}

              {hasPreview && isLongPreview && !showRaw && (
                <button
                  type="button"
                  onClick={() => setExpanded(v => !v)}
                  title={expanded ? '收起预览' : '展开完整预览'}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
                >
                  {expanded ? <Minimize2 className="w-3 h-3" /> : <Maximize2 className="w-3 h-3" />}
                  <span className="hidden sm:inline">{expanded ? '收起' : `${previewLines} 行`}</span>
                </button>
              )}

              {hasPreview && (
                <button
                  type="button"
                  onClick={() => setShowRaw(v => !v)}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
                >
                  <Code2 className="w-3 h-3" />
                  <span>{showRaw ? '可读预览' : '原始参数'}</span>
                </button>
              )}
            </div>
          </div>

          {goalInput && (
            <div data-approval-goal className="text-[12px] text-[var(--hh-warn)] break-words">
              {current.toolName === 'create_goal'
                ? '批准后可自动续行最多 ' + String(goalInput.maxRounds ?? 20) + ' 轮，可能产生额外模型费用。'
                : goalInput.action === 'resume'
                  ? '批准后将恢复自动续行，可能产生额外模型费用。'
                  : '批准后将按修改后的目标继续工作。'}
              请核对下方参数。模型填写的请求说明不能代替你的授权。
            </div>
          )}

          {/* Syntax-Highlighted / Diff / Terminal Preview */}
          {!showRaw && hasPreview ? (
            info.previewKind === 'patch' ? (
              <div data-approval-input className="rounded-[6px] border border-[var(--hh-border)] overflow-hidden">
                <DiffView diff={info.contentPreview!} maxHeight={expanded ? 'max-h-[52vh]' : 'max-h-44'} />
              </div>
            ) : info.previewKind === 'terminal' ? (
              <pre
                data-approval-input
                className="m-0 px-3 py-2.5 rounded-[6px] border border-[var(--hh-border)] bg-[var(--hh-code-bg)] max-h-44 overflow-auto text-[12px] leading-relaxed font-mono text-[var(--hh-text-primary)] whitespace-pre-wrap break-words"
              >
                <span className="text-[var(--hh-text-tertiary)] select-none">$ </span>
                {info.contentPreview}
              </pre>
            ) : (
              <div
                data-approval-input
                className={`rounded-[6px] border border-[var(--hh-border)] overflow-auto ${expanded ? 'max-h-[52vh]' : 'max-h-44'}`}
              >
                <CodeBlock
                  bare
                  showLineNumbers
                  code={info.contentPreview!}
                  language={inferLanguage(info.filePath)}
                />
              </div>
            )
          ) : (
            <pre
              data-approval-input
              className="m-0 px-3 py-2.5 rounded-[6px] border border-[var(--hh-border)] bg-[var(--hh-code-bg)] max-h-40 overflow-auto text-[12px] leading-relaxed font-mono text-[var(--hh-text-secondary)] whitespace-pre-wrap break-all"
            >
              {prettyJson(current.input)}
            </pre>
          )}

          {/* Optional Reject-with-Reason Inline Bar */}
          {showDenyNote && (
            <div className="flex items-center gap-2 pt-0.5 hh-animate-in">
              <input
                type="text"
                autoFocus
                data-approval-deny-reason
                value={denyNote}
                onChange={e => setDenyNote(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !isImeComposing(e)) {
                    e.preventDefault();
                    void act('deny', denyNote);
                  } else if (e.key === 'Escape') {
                    setShowDenyNote(false);
                  }
                }}
                placeholder="说明拒绝原因或修改建议（Enter 提交）…"
                className="flex-1 h-7 px-2.5 rounded-[6px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-canvas)] text-[12px] text-[var(--hh-text-primary)] placeholder:text-[var(--hh-text-tertiary)] focus:outline-none focus:border-[var(--hh-border-focus)]"
              />
              <Button
                size="xs"
                variant="danger"
                disabled={busyId !== null}
                onClick={() => { void act('deny', denyNote); }}
              >
                提交拒绝
              </Button>
              <button
                type="button"
                onClick={() => setShowDenyNote(false)}
                className="p-1 rounded text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer"
                aria-label="取消输入拒绝原因"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {error && (
            <div role="alert" className="text-[12px] text-[var(--hh-err)]">
              {error}
            </div>
          )}

          {review && (
            <ModalDialog
              key={review.reviewId}
              open
              title="请重新核对原件"
              description={review.repeated
                ? '复核期间原件或授权又有变化，或上次确认已失效。提案尚未执行。'
                : '原件有变动或无法核实。提案尚未执行。'}
              onOpenChange={open => { if (!open && !submitting.current) setReview(null); }}
              footer={<div className="flex flex-wrap justify-end gap-2">
                <Button variant="outline" disabled={busyId !== null} onClick={() => setReview(null)}>
                  返回核对
                </Button>
                <Button
                  data-approval-review-confirm
                  variant="danger"
                  disabled={busyId !== null}
                  onKeyDown={event => {
                    if ((event.key === 'Enter' || event.key === ' ')
                      && (event.repeat || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing)) {
                      event.preventDefault();
                    }
                  }}
                  onClick={() => { void act(review.decision, undefined, review); }}
                >
                  {confirmation[review.decision]}
                </Button>
              </div>}
            >
              <p className="m-0 text-[13px] leading-relaxed break-words">
                继续后将按原提案{info.filePath ? <>{info.verb} <code>{info.filePath}</code></> : <>执行 <code>{current.toolName}</code></>}。
                若交付依赖这份原件，可返回后选择「拒绝并说明」，让 Agent 重新核对。
              </p>
              {review.decision !== 'approve' && (
                <p className="mt-2 text-[13px] leading-relaxed text-[var(--hh-warn)]">
                  {review.decision === 'approve_rule' ? '跨会话规则会应用于所有会话和工作区，重启后仍生效。' : '本会话规则在当前会话中生效。'}
                  后续匹配的操作将自动获准。
                </p>
              )}
            </ModalDialog>
          )}

          {/* Footer: Waiting Timer + Crisp Decision Buttons */}
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <span
              data-approval-elapsed
              className="hidden sm:inline text-[11px] text-[var(--hh-text-tertiary)] tabular-nums shrink-0"
            >
              {waitingMs !== null && waitingMs >= 3000 ? `等待确认 · ${formatElapsed(waitingMs)}` : '等待确认'}
            </span>
            <div className="flex items-center gap-1.5 flex-wrap justify-end">
              {!showDenyNote && (
                <button
                  type="button"
                  disabled={busyId !== null}
                  onClick={() => setShowDenyNote(true)}
                  title="拒绝并向 Agent 说明修改建议"
                  className="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-40 cursor-pointer transition-colors"
                >
                  <MessageSquare className="w-3 h-3" />
                  <span className="hidden sm:inline">拒绝并说明</span>
                </button>
              )}
              <Button
                size="xs"
                variant="outline"
                data-approval-deny
                disabled={busyId !== null}
                onClick={() => { void act('deny'); }}
              >
                <X className="w-3.5 h-3.5" />
                拒绝
              </Button>
              <ApprovalRuleActions
                approval={current}
                disabled={busyId !== null || showDenyNote}
                onGrant={decision => { void act(decision); }}
              />
              <Button
                size="xs"
                variant="primary"
                data-approval-approve
                disabled={busyId !== null}
                onClick={() => { void act('approve'); }}
              >
                <Check className="w-3.5 h-3.5" />
                <span>{busyId === current.approvalId ? '提交中…' : '允许一次'}</span>
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
