import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
  ChevronLeft,
  AlertTriangle,
  AlertCircle,
  Target,
  FileText,
  X,
  Copy,
  Check,
  ArrowDown,
  Plus,
  Eye,
  Download,
  ExternalLink,
  RotateCcw,
  Pencil,
  RefreshCw,
  GitFork,
} from 'lucide-react';
import { clsx } from 'clsx';
import {
  artifactDownloadUrl,
  artifactPreviewPageUrl,
  artifactPreviewPdfUrl,
} from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type {
  CompactionCheckpoint,
  HistoryMessage,
  SessionActivity,
  SessionArtifactRecord,
  SessionObservabilityView,
  StageCheckpointView,
} from '../../api/types.ts';
import { useSessionsStore, type CompactionBanner, type LiveToolEntry } from '../../stores/sessions-store.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { useSystemStore } from '../../stores/system-store.ts';
import { toast } from '../../stores/toast-store.ts';
import {
  formatBytes,
  formatClockTime,
  formatDateTime,
  formatDuration,
  formatElapsed,
  formatTokens,
  friendlyToolName,
  isImeComposing,
  pathBasename,
} from '../../lib/format.ts';
import { useElapsedMs } from '../../lib/use-elapsed.ts';
import { reviewBeforeResend } from '../../lib/provider-warning.ts';
import { beginRestore, STALE_RESTORE, type RestoreIntent } from '../../stores/checkpoint-restore.ts';
import { CheckpointRestoreDialog } from '../CheckpointRestoreDialog.tsx';
import {
  branchPrompt,
  groupMessagesIntoTurns,
  type ConversationTurn,
  type ProcessStep,
  type TurnRewindInfo,
} from '../../lib/turns.ts';
import { Badge, Button, HelmMark, ModalDialog } from '../ui/primitives.tsx';
import { FileRefChip, SkillRefChip, UrlRefChip } from '../ui/InlineRefChip.tsx';
import { MarkdownView, parseInlineRef } from './MarkdownView.tsx';
import { ImageGallery, ToolTimeline } from './ToolTimeline.tsx';

/**
 * Renders human prompt text with compressed clickable blue chips for
 * `@workspace/file`, `/skill-name`, `请先激活技能 xxx`, and bare URLs.
 */
function UserPromptContent({
  content,
  knownSkills,
  onOpenFile,
  onOpenSkill,
}: {
  readonly content: string;
  readonly knownSkills?: ReadonlySet<string>;
  readonly onOpenFile?: (relPath: string, line?: number | null) => void;
  readonly onOpenSkill?: (skillName: string) => void;
}) {
  const tokens: React.ReactNode[] = [];
  const pattern = /(https?:\/\/[^\s<>()]+)|(@[A-Za-z0-9._/\-:#]+)|((?<![a-zA-Z0-9_/:])\/skill:([a-zA-Z0-9_-]+))|((?:^|[\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef([{「『“‘])\/([a-zA-Z0-9_-]+)(?=[\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef)\]}」』”’,.!?;:]|$))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = pattern.exec(content)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(content.slice(lastIndex, match.index));
    }
    const [full, urlMatch, atMatch, explicitSkillFull, explicitSkillName, slashFull, slashSkill] = match;
    if (urlMatch) {
      tokens.push(<UrlRefChip key={`u-${keyIdx++}`} href={urlMatch}>{urlMatch}</UrlRefChip>);
    } else if (atMatch) {
      const ref = parseInlineRef(atMatch, knownSkills);
      if (ref?.kind === 'skill') {
        tokens.push(
          <SkillRefChip
            key={`s-${keyIdx++}`}
            skillName={ref.skillName}
            onClick={onOpenSkill ? () => onOpenSkill(ref.skillName) : undefined}
          />,
        );
      } else if (ref?.kind === 'file' && onOpenFile) {
        tokens.push(
          <FileRefChip
            key={`f-${keyIdx++}`}
            relPath={ref.relPath}
            line={ref.line}
            onClick={() => onOpenFile(ref.relPath, ref.line)}
          />,
        );
      } else {
        tokens.push(full);
      }
    } else if (explicitSkillFull && explicitSkillName) {
      tokens.push(
        <SkillRefChip
          key={`es-${keyIdx++}`}
          skillName={explicitSkillName}
          onClick={onOpenSkill ? () => onOpenSkill(explicitSkillName) : undefined}
        />,
      );
    } else if (slashFull && slashSkill && knownSkills?.has(slashSkill)) {
      const prefix = slashFull.slice(0, slashFull.indexOf('/'));
      if (prefix) tokens.push(prefix);
      tokens.push(
        <SkillRefChip
          key={`sk-${keyIdx++}`}
          skillName={slashSkill}
          onClick={onOpenSkill ? () => onOpenSkill(slashSkill) : undefined}
        />,
      );
    } else {
      tokens.push(full);
    }
    lastIndex = match.index + full.length;
  }

  if (lastIndex < content.length) {
    tokens.push(content.slice(lastIndex));
  }

  return <>{tokens.length > 0 ? tokens : content}</>;
}

function ReasoningBlock({
  text,
  streaming = false,
}: {
  readonly text: string;
  readonly streaming?: boolean;
}) {
  const [open, setOpen] = useState(streaming);

  useEffect(() => {
    if (streaming) setOpen(true);
  }, [streaming]);

  if (!text.trim()) return null;

  return (
    <div className="my-1">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="inline-flex items-center gap-1.5 py-0.5 text-[12px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-secondary)] transition-colors cursor-pointer"
      >
        <HelmMark
          size={13}
          calibrating={streaming}
          headingAngle={0}
          className={streaming ? 'text-[var(--hh-accent)]' : 'text-[var(--hh-text-tertiary)]'}
        />
        <span>{streaming ? '正在思考…' : '思考过程'}</span>
        <ChevronRight
          className={clsx(
            'w-3 h-3 transition-transform duration-[var(--hh-dur-fast)]',
            open && 'rotate-90',
          )}
        />
      </button>
      {open && (
        <div className="mt-1.5 ml-1.5 pl-3 border-l border-[var(--hh-border-strong)] text-[13px] leading-relaxed text-[var(--hh-text-secondary)] whitespace-pre-wrap break-words max-h-64 overflow-y-auto">
          {text}
        </div>
      )}
    </div>
  );
}

function AutomationStepRow({ content, label }: { readonly content: string; readonly label?: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="py-0.5">
      <div className="inline-flex items-center gap-1.5 text-[12px] text-[var(--hh-text-secondary)]">
        <Target className="w-3 h-3 text-[var(--hh-accent)] shrink-0" />
        <span className="font-medium">{label || '继续推进目标'}</span>
        {content.trim() && (
          <button
            type="button"
            onClick={() => setExpanded(v => !v)}
            className="text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer"
          >
            {expanded ? '收起指令' : '查看指令'}
          </button>
        )}
      </div>
      {expanded && (
        <div className="mt-1 pl-4 text-[12px] text-[var(--hh-text-tertiary)] whitespace-pre-wrap break-words">
          {content}
        </div>
      )}
    </div>
  );
}

function CompactionDivider({
  checkpoint,
  compactedTurnCount,
  historyExpanded,
  onToggleHistory,
  onInspect,
}: {
  readonly checkpoint: CompactionCheckpoint;
  readonly compactedTurnCount: number;
  readonly historyExpanded: boolean;
  readonly onToggleHistory: () => void;
  readonly onInspect: () => void;
}) {
  return (
    <div className="my-5 flex items-center gap-3" data-compaction-divider>
      <div className="flex-1 h-px bg-[var(--hh-border)]" />
      <div className="inline-flex items-center gap-2 text-[12px] text-[var(--hh-text-tertiary)] shrink-0">
        <span aria-hidden="true" className="w-1.5 h-1.5 rotate-45 bg-[var(--hh-text-tertiary)] shrink-0" />
        <span>
          {compactedTurnCount > 0 ? `已压缩更早的 ${compactedTurnCount} 轮对话` : '已压缩上下文'}
        </span>
        <span className="tabular-nums text-[11px] opacity-80 hidden sm:inline">
          {formatTokens(checkpoint.estimatedTokensBefore)} → {formatTokens(checkpoint.estimatedTokensAfter)}
        </span>
        <button
          type="button"
          onClick={onInspect}
          data-compaction-summary-btn
          className="px-1.5 py-0.5 rounded-[5px] text-[11px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] transition-colors cursor-pointer"
        >
          查看摘要
        </button>
        {compactedTurnCount > 0 && (
          <button
            type="button"
            onClick={onToggleHistory}
            data-compacted-history-toggle
            className="px-1.5 py-0.5 rounded-[5px] text-[11px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] transition-colors cursor-pointer"
          >
            {historyExpanded ? '收起历史' : '展开历史'}
          </button>
        )}
      </div>
      <div className="flex-1 h-px bg-[var(--hh-border)]" />
    </div>
  );
}

function CopyMessageButton({
  content,
  alwaysVisible = false,
}: {
  readonly content: string;
  readonly alwaysVisible?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { /* ignore */ }
  };
  return (
    <button
      type="button"
      onClick={() => { void copy(); }}
      title="复制回复"
      data-copy-message
      className={clsx(
        'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] transition-opacity cursor-pointer',
        !alwaysVisible && 'opacity-0 group-hover/msg:opacity-100 focus:opacity-100',
      )}
    >
      {copied ? <Check className="w-3 h-3 text-[var(--hh-ok)]" /> : <Copy className="w-3 h-3" />}
      <span>{copied ? '已复制' : '复制'}</span>
    </button>
  );
}

const INITIAL_PROCESS_SLICE = 12;
const PROCESS_SLICE_INCREMENT = 20;

function ProcessStepView({
  step,
  knownSkills,
  onOpenFile,
  onOpenSkill,
}: {
  readonly step: ProcessStep;
  readonly knownSkills: ReadonlySet<string>;
  readonly onOpenFile?: (relPath: string, line?: number | null) => void;
  readonly onOpenSkill?: (skillName: string) => void;
}) {
  if (step.kind === 'automation') {
    return <AutomationStepRow content={step.content} label={step.label} />;
  }
  const msg = step.message;
  return (
    <div className="space-y-1">
      {msg.reasoning && <ReasoningBlock text={msg.reasoning} />}
      {msg.content.trim() && (
        <div className="text-[13px] leading-relaxed text-[var(--hh-text-secondary)]">
          <MarkdownView
            content={msg.content}
            onOpenFile={onOpenFile}
            onOpenSkill={onOpenSkill}
            knownSkills={knownSkills}
          />
        </div>
      )}
      {msg.toolCalls.length > 0 && (
        <ToolTimeline
          nodes={step.tools}
          onOpenFile={onOpenFile}
          disableAutoCollapse
        />
      )}
    </div>
  );
}

/**
 * Collapses long-horizon intermediate work (thinking, narrations, tool calls, automation rounds)
 * into a single quiet summary line right above the Final Report.
 * On 24h runs with hundreds of steps, mounts 0 intermediate DOM nodes while collapsed,
 * and paginates lazily when expanded.
 */
function WorkProcessSection({
  turn,
  isLiveTurn,
  hasPendingApproval,
  knownSkills,
  onOpenFile,
  onOpenSkill,
}: {
  readonly turn: ConversationTurn;
  readonly isLiveTurn: boolean;
  readonly hasPendingApproval: boolean;
  readonly knownSkills: ReadonlySet<string>;
  readonly onOpenFile?: (relPath: string, line?: number | null) => void;
  readonly onOpenSkill?: (skillName: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_PROCESS_SLICE);

  const steps = turn.processSteps;
  if (steps.length === 0) return null;

  // Live active turn without final report yet: keep latest 2 steps visible, fold earlier steps cleanly
  const stayLiveVisible = (isLiveTurn || hasPendingApproval) && turn.finalReport === null;
  if (stayLiveVisible) {
    const earlierSteps = steps.length > 2 ? steps.slice(0, -2) : [];
    const recentSteps = steps.length > 2 ? steps.slice(-2) : steps;

    return (
      <div className="space-y-2">
        {earlierSteps.length > 0 && (
          <div>
            <button
              type="button"
              data-work-process-toggle
              onClick={() => setExpanded(v => !v)}
              className="inline-flex items-center gap-1.5 py-1 px-1.5 -ml-1.5 rounded-[6px] text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] transition-colors cursor-pointer"
            >
              <ChevronRight
                className={clsx(
                  'w-3 h-3 text-[var(--hh-text-tertiary)] transition-transform duration-[var(--hh-dur-fast)]',
                  expanded && 'rotate-90',
                )}
              />
              <HelmMark size={13} calibrating={isLiveTurn} className="text-[var(--hh-accent)] shrink-0" />
              <span>已推进更早的 {earlierSteps.length} 个步骤</span>
            </button>
            {expanded && (
              <div className="mt-1.5 ml-1.5 pl-3.5 border-l border-[var(--hh-border)] space-y-2.5 hh-animate-in">
                {earlierSteps.length > visibleLimit && (
                  <div className="flex items-center gap-2 text-[11px] text-[var(--hh-text-tertiary)]">
                    <span>已省略更早 {earlierSteps.length - visibleLimit} 步</span>
                    <button
                      type="button"
                      onClick={() => setVisibleLimit(n => n + PROCESS_SLICE_INCREMENT)}
                      className="text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] underline underline-offset-2 cursor-pointer"
                    >
                      加载更多
                    </button>
                    <button
                      type="button"
                      onClick={() => setVisibleLimit(earlierSteps.length)}
                      className="text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] underline underline-offset-2 cursor-pointer"
                    >
                      显示全部
                    </button>
                  </div>
                )}
                {earlierSteps.slice(-visibleLimit).map(step => (
                  <ProcessStepView
                    key={`${step.kind}-${step.messageIndex}`}
                    step={step}
                    knownSkills={knownSkills}
                    onOpenFile={onOpenFile}
                    onOpenSkill={onOpenSkill}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        <div className="space-y-1.5">
          {recentSteps.map(step => (
            <ProcessStepView
              key={`${step.kind}-${step.messageIndex}`}
              step={step}
              knownSkills={knownSkills}
              onOpenFile={onOpenFile}
              onOpenSkill={onOpenSkill}
            />
          ))}
        </div>
      </div>
    );
  }

  // Completed turn: collapse entire intermediate trace into one quiet summary line above the Final Report
  const hiddenCount = Math.max(0, steps.length - visibleLimit);
  const shownSteps = hiddenCount > 0 ? steps.slice(-visibleLimit) : steps;

  return (
    <div className="space-y-1.5" data-work-process>
      <button
        type="button"
        data-work-process-toggle
        data-step-count={turn.stats.totalActions}
        aria-expanded={expanded}
        onClick={() => setExpanded(v => !v)}
        className="group/proc inline-flex items-center gap-1.5 py-1 px-1.5 -ml-1.5 rounded-[6px] text-[12px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] transition-colors cursor-pointer max-w-full"
      >
        <ChevronRight
          className={clsx(
            'w-3 h-3 shrink-0 text-[var(--hh-text-tertiary)] transition-transform duration-[var(--hh-dur-fast)]',
            expanded && 'rotate-90',
          )}
        />
        {turn.stats.errorCount > 0 || turn.stats.unconfirmedCount > 0 || turn.stats.incompleteChildren ? (
          <AlertCircle className={clsx('w-3.5 h-3.5 shrink-0', turn.stats.errorCount > 0 && 'text-[var(--hh-err)]')} />
        ) : (
          <Check className="w-3 h-3 shrink-0 text-[var(--hh-text-tertiary)]" strokeWidth={2.2} />
        )}
        <span className="truncate" title={turn.stats.summaryLabel}>
          {turn.stats.summaryLabel}
        </span>
        {turn.stats.errorCount > 0 && (
          <span className="text-[var(--hh-err)] shrink-0">
            · {turn.stats.errorCount} 项{turn.stats.errorCount === turn.stats.subcallErrorCount ? '子调用' : ''}未成功
          </span>
        )}
        {turn.stats.unconfirmedCount > 0 && (
          <span className="shrink-0">· {turn.stats.unconfirmedCount} 项结果未确认</span>
        )}
      </button>

      {/* Surface visual outputs (e.g. read_image charts/screenshots) cleanly even when process is folded */}
      {!expanded && turn.images.length > 0 && (
        <div className="pb-1">
          <ImageGallery blocks={turn.images} />
        </div>
      )}

      {expanded && (
        <div
          data-work-process-body
          className="mt-1 mb-2 ml-1.5 pl-3.5 border-l border-[var(--hh-border)] space-y-3 hh-animate-in"
        >
          {hiddenCount > 0 && (
            <div className="flex items-center gap-2.5 text-[11px] text-[var(--hh-text-tertiary)] py-0.5">
              <span>已收起更早的 {hiddenCount} 步过程</span>
              <button
                type="button"
                onClick={() => setVisibleLimit(n => n + PROCESS_SLICE_INCREMENT)}
                className="text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] underline underline-offset-2 cursor-pointer"
              >
                展开更早 {Math.min(PROCESS_SLICE_INCREMENT, hiddenCount)} 步
              </button>
              <button
                type="button"
                onClick={() => setVisibleLimit(steps.length)}
                className="text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] underline underline-offset-2 cursor-pointer"
              >
                显示全部
              </button>
            </div>
          )}

          {shownSteps.map(step => (
            <ProcessStepView
              key={`${step.kind}-${step.messageIndex}`}
              step={step}
              knownSkills={knownSkills}
              onOpenFile={onOpenFile}
              onOpenSkill={onOpenSkill}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function TurnView({
  turn,
  reviewOutcome,
  isLatestTurn,
  isLiveTurn,
  isBusy,
  hasPendingApproval,
  knownSkills,
  onOpenFile,
  onOpenSkill,
  onRequestRewind,
  onEditResend,
  onRegenerate,
  onForkHere,
}: {
  readonly turn: ConversationTurn;
  readonly reviewOutcome?: boolean;
  readonly isLatestTurn: boolean;
  readonly isLiveTurn: boolean;
  readonly isBusy: boolean;
  readonly hasPendingApproval: boolean;
  readonly knownSkills: ReadonlySet<string>;
  readonly onOpenFile?: (relPath: string, line?: number | null) => void;
  readonly onOpenSkill?: (skillName: string) => void;
  readonly onRequestRewind: (rewind: TurnRewindInfo, startIndex: number) => void;
  readonly onEditResend?: (startIndex: number, nextPrompt: string) => Promise<boolean>;
  readonly onRegenerate?: (startIndex: number, originalPrompt: string) => Promise<void>;
  readonly onForkHere?: (messageCount: number) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState('');
  const [dagBusy, setDagBusy] = useState(false);
  const finalMsg = turn.finalReport?.message ?? null;
  const interrupted = finalMsg?.finishReason === 'length'
    ? '达到输出上限'
    : finalMsg?.finishReason === 'content_filter'
      ? '模型服务过滤了输出'
      : finalMsg?.finishReason === 'unknown' ? '模型未说明结束原因' : null;
  const showFooter = !isLiveTurn && (finalMsg !== null || turn.rewind !== null);
  const userImages = (turn.userMessage?.contentBlocks ?? []).filter(
    (b): b is Extract<NonNullable<typeof turn.userMessage>['contentBlocks'] extends readonly (infer U)[] | undefined ? U : never, { type: 'image' }> => b.type === 'image',
  );
  const turnEndCount = turn.endIndex;
  const branch = useMemo(() => turn.userMessage ? branchPrompt(turn.userMessage) : null, [turn.userMessage]);
  const needsReview = branch?.review || reviewOutcome;
  const edit = () => {
    if (!branch || dagBusy || isBusy) return;
    setEditDraft(branch.text);
    setEditing(true);
  };

  const submitEdit = async () => {
    const trimmed = editDraft.trim();
    if (!trimmed || !onEditResend || dagBusy || isBusy) return;
    setDagBusy(true);
    try {
      if (await onEditResend(turn.startIndex, trimmed)) setEditing(false);
    } finally {
      setDagBusy(false);
    }
  };

  return (
    <div className="space-y-4" data-conversation-turn={turn.id}>
      {/* Human User Prompt */}
      {turn.userMessage && (
        <div className="group/msg flex flex-col items-end gap-1" data-message-role="user">
          {editing ? (
            <div className="w-full max-w-[85%] rounded-[12px] border border-[var(--hh-border-focus)] bg-[var(--hh-bg-surface)] p-2.5 space-y-2">
              {reviewOutcome && (
                <p data-resend-outcome-note className="text-[12px] text-[var(--hh-warn)]">
                  重发可能重复执行操作或产生额外费用。请先核对本轮用量和操作记录。
                </p>
              )}
              {branch?.review && (
                <p data-resend-attachment-note className="text-[12px] text-[var(--hh-text-secondary)]">
                  原会话的附件不会随消息发送。请核对下方文字。如需附件，请先在前一轮分叉，再到新会话上传。
                </p>
              )}
              <textarea
                disabled={dagBusy}
                autoFocus
                rows={3}
                data-edit-resend-input
                value={editDraft}
                onChange={e => setEditDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.repeat || isImeComposing(e)) return;
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    e.stopPropagation();
                    void submitEdit();
                  } else if (e.key === 'Escape' && !dagBusy) {
                    setEditing(false);
                  }
                }}
                className="w-full bg-transparent text-[13.5px] text-[var(--hh-text-primary)] resize-y focus:outline-none leading-relaxed"
              />
              <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--hh-text-tertiary)]">
                <span>将从此轮创建新分支并重新发送（原分支保留）</span>
                <div className="flex items-center gap-1.5">
                  <Button size="xs" variant="ghost" disabled={dagBusy} onClick={() => setEditing(false)}>取消</Button>
                  <Button size="xs" variant="primary" disabled={dagBusy || isBusy || !editDraft.trim()} onClick={() => { void submitEdit(); }}>
                    {dagBusy ? '发送中…' : branch?.review ? '仅重发文字' : '保存并重发'}
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <div className="max-w-[82%] rounded-[12px] bg-[var(--hh-bg-subtle)] border border-[var(--hh-border)] px-3.5 py-2 text-[14px] text-[var(--hh-text-primary)] whitespace-pre-wrap break-words space-y-2">
              {userImages.length > 0 && <ImageGallery blocks={userImages} />}
              <div>
                <UserPromptContent
                  content={turn.userMessage.content}
                  knownSkills={knownSkills}
                  onOpenFile={onOpenFile}
                  onOpenSkill={onOpenSkill}
                />
              </div>
            </div>
          )}
          {!editing && (
            <div className="flex items-center gap-0.5">
              {turn.userMessage.content && <CopyMessageButton content={turn.userMessage.content} />}
              {onEditResend && !isBusy && (
                <button
                  type="button"
                  data-turn-edit
                  disabled={dagBusy}
                  onClick={edit}
                  title="编辑此消息并从新分支重新发送"
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] opacity-0 group-hover/msg:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
                >
                  <Pencil className="w-3 h-3" />
                  <span>编辑重发</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Agent Work Process + Final Report */}
      {(turn.processSteps.length > 0 || finalMsg !== null) && (
        <div className="group/turn space-y-2" data-message-role="assistant">
          <WorkProcessSection
            turn={turn}
            isLiveTurn={isLiveTurn}
            hasPendingApproval={hasPendingApproval}
            knownSkills={knownSkills}
            onOpenFile={onOpenFile}
            onOpenSkill={onOpenSkill}
          />

          {finalMsg && (
            <div className="space-y-1.5">
              {finalMsg.reasoning && (
                <ReasoningBlock text={finalMsg.reasoning} />
              )}
              {interrupted && (
                <div
                  role="alert"
                  data-incomplete-response={finalMsg.finishReason}
                  className="flex items-start gap-2 rounded-[8px] border border-[var(--hh-err-border)] bg-[var(--hh-err-bg)] px-3 py-2.5 text-[13px] text-[var(--hh-err)]"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    {interrupted}，回复未完成。{finalMsg.content.trim() ? '下方仅保留已生成的片段。' : '本次没有生成正文。'}
                    {finalMsg.finishReason === 'length' && '可以缩小问题范围，或调整输出上限后再试。'}
                  </span>
                </div>
              )}
              {finalMsg.content && (
                <div className="py-0.5" data-final-report={interrupted ? undefined : true} data-partial-reply={interrupted ? true : undefined}>
                  <MarkdownView
                    content={finalMsg.content}
                    onOpenFile={onOpenFile}
                    onOpenSkill={onOpenSkill}
                    knownSkills={knownSkills}
                  />
                </div>
              )}
            </div>
          )}

          {showFooter && (
            <div
              className={clsx(
                'flex items-center gap-1 pt-0.5 min-h-[22px] transition-opacity flex-wrap',
                isLatestTurn
                  ? 'opacity-100'
                  : 'opacity-0 group-hover/turn:opacity-100 focus-within:opacity-100',
              )}
            >
              {finalMsg?.finishReason === 'cancelled' && (
                <Badge tone="neutral">已停止</Badge>
              )}
              {finalMsg?.content && (
                <CopyMessageButton content={finalMsg.content} alwaysVisible />
              )}
              {onRegenerate && branch && !isBusy && !editing && (
                <button
                  type="button"
                  data-turn-regenerate
                  disabled={dagBusy}
                  onClick={() => {
                    if (needsReview) {
                      edit();
                      return;
                    }
                    setDagBusy(true);
                    void onRegenerate(turn.startIndex, branch.text).finally(() => setDagBusy(false));
                  }}
                  title={reviewOutcome ? '请先核对用量和已执行的操作' : branch.review ? '原会话的附件不会随消息发送，请先核对文字' : '从此轮创建分支重新生成回答'}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] transition-colors cursor-pointer disabled:opacity-40"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>{needsReview ? '核对后重发' : '重新生成'}</span>
                </button>
              )}
              {onForkHere && !isBusy && !editing && (
                <button
                  type="button"
                  data-turn-fork
                  disabled={dagBusy}
                  onClick={() => {
                    setDagBusy(true);
                    void onForkHere(turnEndCount).finally(() => setDagBusy(false));
                  }}
                  title="从此轮之后分叉出新会话分支"
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] transition-colors cursor-pointer disabled:opacity-40"
                >
                  <GitFork className="w-3 h-3" />
                  <span>分叉</span>
                </button>
              )}
              {turn.rewind && !isBusy && (
                <button
                  type="button"
                  disabled={dagBusy}
                  data-turn-rewind={turn.rewind.checkpointId}
                  onClick={() => onRequestRewind(turn.rewind!, turn.startIndex)}
                  title="回退本轮及之后各轮的文件修改"
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>回退</span>
                </button>
              )}
              {(turn.completedAt !== null || (turn.processSteps.length === 0 && turn.durationMs !== null && turn.durationMs >= 1000)) && (
                <span
                  className="ml-1.5 text-[11px] text-[var(--hh-text-tertiary)] tabular-nums select-none"
                  title={turn.completedAt !== null ? formatDateTime(turn.completedAt) : undefined}
                >
                  {turn.processSteps.length === 0 && turn.durationMs !== null && turn.durationMs >= 1000
                    ? `用时 ${formatDuration(turn.durationMs)}${turn.completedAt !== null ? ` · ${formatClockTime(turn.completedAt)}` : ''}`
                    : turn.completedAt !== null
                      ? formatClockTime(turn.completedAt)
                      : null}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function LiveWaitingStatus({
  activity,
  hasPendingQuestion,
  streamingContent,
  streamingReasoning,
  liveTools,
}: {
  readonly activity: SessionActivity;
  readonly hasPendingQuestion: boolean;
  readonly streamingContent: string;
  readonly streamingReasoning: string;
  readonly liveTools: Record<string, LiveToolEntry>;
}) {
  const isRunning = activity.kind === 'run';
  const startedAt = isRunning ? activity.run.createdAt : null;
  const elapsedMs = useElapsedMs(startedAt, isRunning);

  if (!isRunning) return null;

  const runningTool = Object.values(liveTools).find(t =>
    t.runId === activity.run.runId && t.status === 'running',
  );
  const phaseLabel =
    hasPendingQuestion
      ? '等待你的回答'
      : activity.run.status === 'awaiting_approval'
        ? '等待确认操作'
        : runningTool
          ? `正在${friendlyToolName(runningTool.toolName)}`
          : streamingContent
            ? '正在输出'
            : streamingReasoning
              ? '正在思考'
              : '思考中';

  return (
    <div
      data-live-status-bar
      className="flex items-center gap-2 py-1.5 text-[12px] text-[var(--hh-text-secondary)]"
    >
      <HelmMark size={14} calibrating className="text-[var(--hh-accent)] shrink-0" />
      <span>{phaseLabel}</span>
      {elapsedMs !== null && (
        <span
          data-live-elapsed
          className="text-[var(--hh-text-tertiary)] tabular-nums"
        >
          · {formatElapsed(elapsedMs)}
        </span>
      )}
    </div>
  );
}

function InlineDeliverablesStrip({
  sessionId,
  artifacts,
}: {
  readonly sessionId: string;
  readonly artifacts: readonly SessionArtifactRecord[];
}) {
  const [selected, setSelected] = useState<SessionArtifactRecord | null>(null);
  const [pageIdx, setPageIdx] = useState(0);

  useEffect(() => {
    if (!selected || selected.previewPages.length <= 1) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') setPageIdx(p => Math.max(0, p - 1));
      else if (e.key === 'ArrowRight') setPageIdx(p => Math.min(selected.previewPages.length - 1, p + 1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected]);

  if (artifacts.length === 0) return null;

  return (
    <>
      <div
        data-inline-deliverables
        className="pt-2 border-t border-[var(--hh-border)] space-y-2"
      >
        <div className="text-[11px] font-medium text-[var(--hh-text-tertiary)]">
          已生成结果 · {artifacts.length}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {artifacts.map(art => (
            <div
              key={art.artifactId}
              data-artifact-item={art.artifactId}
              className="rounded-[8px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] px-3 py-2.5 flex items-center justify-between gap-3"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <FileText className="w-4 h-4 text-[var(--hh-text-secondary)] shrink-0" />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[13px] font-medium text-[var(--hh-text-primary)] truncate">{art.title}</span>
                    <Badge tone="neutral">{art.format.toUpperCase()}</Badge>
                  </div>
                  <div className="text-[11px] font-mono text-[var(--hh-text-tertiary)] truncate">
                    {art.fileName} · {formatBytes(art.sizeBytes)}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {art.previewPages.length > 0 && (
                  <button
                    type="button"
                    data-artifact-preview-btn={art.artifactId}
                    onClick={() => { setSelected(art); setPageIdx(0); }}
                    title="预览"
                    className="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12px] text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>预览</span>
                  </button>
                )}
                <a
                  href={artifactDownloadUrl(sessionId, art.artifactId)}
                  download={art.fileName}
                  title="导出下载"
                  className="inline-flex items-center justify-center w-7 h-7 rounded-[6px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                </a>
              </div>
            </div>
          ))}
        </div>
      </div>

      <ModalDialog
        open={selected !== null}
        onOpenChange={open => { if (!open) setSelected(null); }}
        title={selected?.title ?? '成果预览'}
        description={selected ? `${selected.fileName} · ${formatBytes(selected.sizeBytes)}` : undefined}
        maxWidth="max-w-4xl"
        footer={
          selected && (
            <div className="w-full flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                {selected.previewPages.length > 1 && (
                  <>
                    <Button size="xs" variant="outline" disabled={pageIdx <= 0} onClick={() => setPageIdx(p => Math.max(0, p - 1))}>
                      <ChevronLeft className="w-3.5 h-3.5" /> 上一页
                    </Button>
                    <span className="text-[12px] tabular-nums text-[var(--hh-text-secondary)]">
                      {pageIdx + 1} / {selected.previewPages.length}
                    </span>
                    <Button size="xs" variant="outline" disabled={pageIdx >= selected.previewPages.length - 1} onClick={() => setPageIdx(p => Math.min(selected.previewPages.length - 1, p + 1))}>
                      下一页 <ChevronRight className="w-3.5 h-3.5" />
                    </Button>
                  </>
                )}
              </div>
              <div className="flex items-center gap-2">
                {selected.previewPdfPath && (
                  <a
                    href={artifactPreviewPdfUrl(sessionId, selected.artifactId)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] border border-[var(--hh-border-strong)] text-[12px] text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]"
                  >
                    <ExternalLink className="w-3.5 h-3.5" /> 打开 PDF
                  </a>
                )}
                <a
                  href={artifactDownloadUrl(sessionId, selected.artifactId)}
                  download={selected.fileName}
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] bg-[var(--hh-primary)] text-[var(--hh-primary-fg)] hover:bg-[var(--hh-primary-hover)] text-[12px] font-medium"
                >
                  <Download className="w-3.5 h-3.5" /> 导出原文件
                </a>
              </div>
            </div>
          )
        }
      >
        {selected && selected.previewPages.length > 0 && (
          <div className="space-y-3">
            {selected.changeSummary && (
              <p className="m-0 text-[12px] text-[var(--hh-text-secondary)]">{selected.changeSummary}</p>
            )}
            <div className="flex items-center justify-center bg-[var(--hh-bg-subtle)] rounded-[8px] p-4 min-h-[320px]">
              <img
                data-artifact-preview-img
                src={artifactPreviewPageUrl(sessionId, selected.artifactId, pageIdx)}
                alt={`${selected.title} 第 ${pageIdx + 1} 页`}
                className="max-h-[66vh] max-w-full object-contain rounded shadow-[var(--hh-shadow-sm)]"
              />
            </div>
          </div>
        )}
      </ModalDialog>
    </>
  );
}

const QUICK_STARTERS = [
  { label: '梳理项目结构', prompt: '先浏览当前工作区的目录结构，总结核心模块和入口文件。' },
  { label: '审查未提交改动', prompt: '检查当前工作区的未提交代码变更，指出潜在风险与边界问题。' },
  { label: '规划修改方案', prompt: '先阅读相关代码，提出最小可行修改方案，待我确认后再修改。' },
] as const;

const DEMO_STARTERS = [
  { label: '列出文件', prompt: 'LIST' },
  { label: '写入示例文件', prompt: 'WRITE helm-demo.txt\n这是我的第一次工具调用。' },
  { label: '试试中途停止', prompt: 'SLOW' },
] as const;

function StreamingTurnLeaf({
  activity,
  hasPendingQuestion,
  attachedToolIds,
  knownSkills,
  onOpenFile,
  onOpenSkill,
}: {
  readonly activity: SessionActivity;
  readonly hasPendingQuestion: boolean;
  readonly attachedToolIds: ReadonlySet<string>;
  readonly knownSkills: ReadonlySet<string>;
  readonly onOpenFile?: (relPath: string, line?: number | null) => void;
  readonly onOpenSkill?: (skillName: string) => void;
}) {
  const streamingContent = useSessionsStore(s => s.streamingContent);
  const streamingReasoning = useSessionsStore(s => s.streamingReasoning);
  const liveTools = useSessionsStore(s => s.liveTools);
  const isRunning = activity.kind === 'run';

  const orphanLiveNodes = useMemo(() => {
    return Object.values(liveTools)
      .filter(entry => activity.kind === 'run' && entry.runId === activity.run.runId && !attachedToolIds.has(entry.toolCallId))
      .map(entry => ({
        id: entry.toolCallId,
        name: entry.toolName,
        input: entry.input,
        status: entry.status,
        startedAt: entry.startedAt,
        durationMs: entry.finishedAt !== null && entry.startedAt !== null ? entry.finishedAt - entry.startedAt : null,
        result: entry.message,
        subcalls: entry.subcalls,
      }));
  }, [activity, liveTools, attachedToolIds]);

  if (!streamingReasoning && !streamingContent && orphanLiveNodes.length === 0 && !isRunning) {
    return null;
  }

  return (
    <div className="space-y-1.5" data-streaming-turn>
      {streamingReasoning && <ReasoningBlock text={streamingReasoning} streaming />}
      {streamingContent && (
        <div className="py-0.5">
          <MarkdownView
            content={streamingContent}
            onOpenFile={onOpenFile}
            onOpenSkill={onOpenSkill}
            knownSkills={knownSkills}
          />
        </div>
      )}
      {orphanLiveNodes.length > 0 && (
        <ToolTimeline nodes={orphanLiveNodes} onOpenFile={onOpenFile} />
      )}
      <LiveWaitingStatus
        activity={activity}
        hasPendingQuestion={hasPendingQuestion}
        streamingContent={streamingContent}
        streamingReasoning={streamingReasoning}
        liveTools={liveTools}
      />
    </div>
  );
}

export function MessageList({
  sessionId,
  workspacePath,
  loadingSession = false,
  messages,
  artifacts = [],
  stageCheckpoints = [],
  observability = null,
  sessionSkills = [],
  hasPendingApproval = false,
  hasPendingQuestion = false,
  checkpoint,
  activity,
  compactionBanner,
  steerNotice,
  lastRunError,
  onClearCompactionBanner,
  onClearSteerNotice,
  onPromptSuggestion,
  onNewSession,
}: {
  readonly sessionId: string | null;
  readonly workspacePath?: string;
  readonly loadingSession?: boolean;
  readonly messages: readonly HistoryMessage[];
  readonly artifacts?: readonly SessionArtifactRecord[];
  readonly stageCheckpoints?: readonly StageCheckpointView[];
  readonly observability?: SessionObservabilityView | null;
  readonly sessionSkills?: readonly string[];
  readonly hasPendingApproval?: boolean;
  readonly hasPendingQuestion?: boolean;
  readonly checkpoint: CompactionCheckpoint | null;
  readonly activity: SessionActivity;
  readonly compactionBanner: CompactionBanner | null;
  readonly steerNotice: string | null;
  readonly lastRunError: string | null;
  readonly onClearCompactionBanner: () => void;
  readonly onClearSteerNotice: () => void;
  readonly onPromptSuggestion: (prompt: string) => void;
  readonly onNewSession?: () => void;
}) {
  const density = useUiStore(s => s.density);
  const info = useSystemStore(s => s.info);
  const statusError = useSystemStore(s => s.error);
  const summaryOpen = useUiStore(s => s.compactionSummaryOpen);
  const setSummaryOpen = useUiStore(s => s.setCompactionSummaryOpen);
  const openWorkspaceFile = useUiStore(s => s.openWorkspaceFile);
  const openView = useUiStore(s => s.openView);
  const liveTools = useSessionsStore(s => s.liveTools);
  const messageRunIds = useSessionsStore(s => s.messageRunIds);
  const providerWarning = useSessionsStore(s => s.providerWarning);
  const rewindToTurn = useSessionsStore(s => s.rewindToTurn);
  const cursor = useSessionsStore(s => s.activity.kind === 'idle' ? s.lastSeq : null);
  const knownSkills = useMemo(() => new Set(sessionSkills), [sessionSkills]);

  const contentRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [showCompactedHistory, setShowCompactedHistory] = useState(false);

  const [pendingRewind, setPendingRewind] = useState<RestoreIntent | null>(null);

  useEffect(() => {
    setShowCompactedHistory(false);
    setPendingRewind(null);
  }, [sessionId]);

  const { compactedTurns, activeTurns, attachedToolIds } = useMemo(() => groupMessagesIntoTurns({
    messages,
    messageRunIds,
    cutIndex: checkpoint?.cutIndex ?? 0,
    checkpoints: stageCheckpoints,
    liveTools,
    observability,
  }), [messages, messageRunIds, checkpoint, stageCheckpoints, liveTools, observability]);

  useLayoutEffect(() => {
    const viewport = containerRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    // Stream tokens can leave the layout unchanged. Conversely, deferred
    // Markdown, images and the composer can resize it with no new tokens.
    // Observe both boxes and only move the conversation's own viewport.
    const follow = () => {
      if (stickBottomRef.current) {
        viewport.scrollTop = viewport.scrollHeight;
      } else {
        const distance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
        stickBottomRef.current = distance < 96;
        setShowScrollBtn(distance > 180);
      }
    };
    const observer = new ResizeObserver(follow);
    observer.observe(content);
    observer.observe(viewport);
    follow();
    return () => observer.disconnect();
  }, [sessionId]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickBottomRef.current = distance < 96;
    setShowScrollBtn(distance > 180);
  };

  const scrollToBottom = () => {
    stickBottomRef.current = true;
    setShowScrollBtn(false);
    const viewport = containerRef.current;
    viewport?.scrollTo({ top: viewport.scrollHeight, behavior: 'smooth' });
  };

  const openRewindModal = useCallback((target: TurnRewindInfo, startIndex: number) => {
    if (!sessionId) return;
    const intent = beginRestore(sessionId, { scope: 'stage', ...target }, {
      messageCount: startIndex,
      promptRunId: messageRunIds[startIndex] ?? '',
    });
    if (intent) setPendingRewind(intent);
    else toast.error(STALE_RESTORE);
  }, [sessionId, messageRunIds]);

  const branch = useCallback((messageCount: number, newPrompt?: string) => {
    if (!sessionId || cursor === null) throw new Error('请等待会话空闲后重新确认分支位置。');
    return rewindToTurn({
      sessionId, messageCount, expectedLastSeq: cursor,
      ...(newPrompt === undefined ? {} : { newPrompt }),
    });
  }, [sessionId, cursor, rewindToTurn]);

  const handleEditResend = useCallback(async (startIndex: number, nextPrompt: string) => {
    try {
      await branch(startIndex, nextPrompt);
      toast.success('已创建新分支并重新发送');
      return true;
    } catch (err) {
      toast.error(describeError(err));
      return false;
    }
  }, [branch]);

  const handleRegenerate = useCallback(async (startIndex: number, originalPrompt: string) => {
    try {
      await branch(startIndex, originalPrompt);
      toast.success('已创建新分支重新生成');
    } catch (err) {
      toast.error(describeError(err));
    }
  }, [branch]);

  const handleForkHere = useCallback(async (messageCount: number) => {
    try {
      await branch(messageCount);
      toast.success('已从此位置分叉出新分支');
    } catch (err) {
      toast.error(describeError(err));
    }
  }, [branch]);

  const isRunning = activity.kind === 'run';
  const isBusy = activity.kind !== 'idle';
  const handleOpenFile = useCallback((relPath: string, line?: number | null) => {
    if (sessionId) openWorkspaceFile(sessionId, relPath, line);
  }, [sessionId, openWorkspaceFile]);
  const handleOpenSkill = useCallback(() => openView('extensions', 'skills'), [openView]);
  const workspaceLabel = workspacePath ? pathBasename(workspacePath) : 'HelmHarness';

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        data-message-list
        className="flex-1 overflow-y-auto px-4 sm:px-6 py-5"
      >
        <div ref={contentRef} className={clsx('mx-auto w-full max-w-[800px]', density === 'compact' ? 'space-y-4' : 'space-y-6')}>
          {/* Zero-Session Welcome State */}
          {!sessionId && !loadingSession && (
            <div className="pt-24 pb-8 flex flex-col items-center text-center hh-animate-in">
              <HelmMark size={32} className="text-[var(--hh-text-primary)] mb-4" />
              <h2 className="text-[18px] font-semibold text-[var(--hh-text-primary)] m-0 tracking-tight">
                HelmHarness
              </h2>
              <p className="text-[13px] text-[var(--hh-text-tertiary)] mt-1.5 mb-0">
                创建一个会话，在本地工作区中开始协作
              </p>
              {onNewSession && (
                <div className="mt-5">
                  <Button size="md" variant="primary" onClick={onNewSession}>
                    <Plus className="w-4 h-4" /> 新建会话
                  </Button>
                </div>
              )}
            </div>
          )}

          {/* Session Loading Skeleton */}
          {sessionId && loadingSession && messages.length === 0 && (
            <div className="pt-6 space-y-6" aria-busy="true">
              <div className="flex justify-end">
                <div className="hh-skeleton h-9 w-52 rounded-[12px]" />
              </div>
              <div className="space-y-2.5 max-w-xl">
                <div className="hh-skeleton h-3.5 w-24" />
                <div className="hh-skeleton h-4 w-full" />
                <div className="hh-skeleton h-4 w-5/6" />
                <div className="hh-skeleton h-4 w-2/3" />
              </div>
            </div>
          )}

          {/* Restrained Instrument Empty State */}
          {sessionId && !loadingSession && messages.length === 0 && !isRunning && (
            <div className="pt-20 pb-8 flex flex-col items-center text-center hh-animate-in">
              <HelmMark size={28} className="text-[var(--hh-text-primary)] mb-3.5" />
              <h2 className="text-[18px] font-semibold text-[var(--hh-text-primary)] m-0 tracking-tight">
                {workspaceLabel}
              </h2>
              <p className="text-[13px] text-[var(--hh-text-tertiary)] mt-1.5 mb-0 max-w-[420px]">
                {!info ? (statusError ? '无法获取服务状态，请检查本地服务并刷新。' : '正在获取服务状态…') : info.demo
                  ? '本地演示使用固定指令。示例会填入输入框，发送后可修改真实文件，请在空测试目录中试用。'
                  : info.configured ? '输入任务即可开始'
                  : '请先配置模型密钥。如需免密钥试用，请停止当前服务并运行 pnpm demo。'}
              </p>
              <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
                {info && !info.demo && !info.configured && (
                  <Button size="sm" variant="outline" onClick={() => openView('settings', 'model')}>配置模型与密钥</Button>
                )}
                {(info?.demo ? DEMO_STARTERS : info?.configured ? QUICK_STARTERS : []).map(item => (
                  <button
                    key={item.label}
                    type="button"
                    onClick={() => onPromptSuggestion(item.prompt)}
                    className="h-8 px-3 rounded-[6px] border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:border-[var(--hh-border-strong)] hover:bg-[var(--hh-bg-hover)] transition-colors cursor-pointer"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Compacted Earlier History (Collapsed by default, lazily mounted on expand) */}
          {showCompactedHistory && compactedTurns.length > 0 && (
            <div className="space-y-6 opacity-85" data-compacted-history>
              {compactedTurns.map(turn => (
                <TurnView
                  key={turn.id}
                  turn={turn}
                  isLatestTurn={false}
                  isLiveTurn={false}
                  isBusy={isBusy}
                  hasPendingApproval={false}
                  knownSkills={knownSkills}
                  onOpenFile={sessionId ? handleOpenFile : undefined}
                  onOpenSkill={handleOpenSkill}
                  onRequestRewind={openRewindModal}
                  onForkHere={handleForkHere}
                />
              ))}
            </div>
          )}

          {/* Compaction Milestone Divider */}
          {checkpoint !== null && (
            <CompactionDivider
              checkpoint={checkpoint}
              compactedTurnCount={compactedTurns.length}
              historyExpanded={showCompactedHistory}
              onToggleHistory={() => setShowCompactedHistory(v => !v)}
              onInspect={() => setSummaryOpen(true)}
            />
          )}

          {/* Active Conversation Turns */}
          {activeTurns.map((turn, idx) => {
            const isLast = idx === activeTurns.length - 1;
            const isLive = isLast && isRunning;
            return (
              <TurnView
                key={turn.id}
                turn={turn}
                isLatestTurn={isLast}
                reviewOutcome={reviewBeforeResend(providerWarning, messageRunIds, turn.startIndex, turn.endIndex)}
                isLiveTurn={isLive}
                isBusy={isBusy}
                hasPendingApproval={isLast && hasPendingApproval}
                knownSkills={knownSkills}
                onOpenFile={sessionId ? handleOpenFile : undefined}
                onOpenSkill={handleOpenSkill}
                onRequestRewind={openRewindModal}
                onEditResend={handleEditResend}
                onRegenerate={handleRegenerate}
                onForkHere={handleForkHere}
              />
            );
          })}

          {/* Isolated leaf streaming component */}
          <StreamingTurnLeaf
            activity={activity}
            hasPendingQuestion={hasPendingQuestion}
            attachedToolIds={attachedToolIds}
            knownSkills={knownSkills}
            onOpenFile={sessionId ? handleOpenFile : undefined}
            onOpenSkill={handleOpenSkill}
          />

          {/* Inline Session Deliverables */}
          {sessionId && artifacts.length > 0 && (
            <InlineDeliverablesStrip sessionId={sessionId} artifacts={artifacts} />
          )}

          {steerNotice && (
            <div
              role="status"
              data-steer-notice
              className="flex items-center justify-between gap-2 pl-3 pr-2.5 py-2 rounded-[8px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-subtle)] text-[12px] text-[var(--hh-text-primary)]"
            >
              <span className="flex items-center gap-2">
                <HelmMark size={13} calibrating className="text-[var(--hh-accent)] shrink-0" />
                <span>{steerNotice}</span>
              </span>
              <button type="button" onClick={onClearSteerNotice} className="p-0.5 rounded text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer">
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {compactionBanner && (
            <div
              role="status"
              data-compaction-banner={compactionBanner.tone}
              className={clsx(
                'flex items-center justify-between gap-2 pl-3 pr-2.5 py-2 rounded-[8px] border bg-[var(--hh-bg-subtle)] text-[12px]',
                compactionBanner.tone === 'failed'
                  ? 'border-[var(--hh-err-border)] text-[var(--hh-err)]'
                  : compactionBanner.tone === 'skipped'
                    ? 'border-[var(--hh-warn-border)] text-[var(--hh-warn)]'
                    : 'border-[var(--hh-border-strong)] text-[var(--hh-text-secondary)]',
              )}
            >
              <span className="flex items-center gap-2">
                {compactionBanner.tone === 'running' && <HelmMark size={13} calibrating className="text-[var(--hh-accent)] shrink-0" />}
                <span>{compactionBanner.text}</span>
              </span>
              {compactionBanner.tone !== 'running' && (
                <button type="button" onClick={onClearCompactionBanner} className="p-0.5 rounded text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer">
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}

          {lastRunError && (
            <div
              role="alert"
              className="flex items-start gap-2.5 pl-3 pr-3.5 py-2.5 rounded-[8px] border border-[var(--hh-err-border)] bg-[var(--hh-err-bg)] text-[12px] text-[var(--hh-err)]"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="break-words">{lastRunError}</div>
            </div>
          )}

          <div className="h-2" />
        </div>
      </div>

      {/* Floating Scroll-to-Bottom Button */}
      {showScrollBtn && (
        <button
          type="button"
          onClick={scrollToBottom}
          aria-label="回到底部"
          title="回到底部"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 inline-flex items-center justify-center w-8 h-8 rounded-full border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] shadow-[var(--hh-shadow-md)] cursor-pointer transition-colors hh-animate-in"
        >
          <ArrowDown className="w-4 h-4" />
        </button>
      )}

      {pendingRewind && pendingRewind.sessionId === sessionId && (
        <CheckpointRestoreDialog intent={pendingRewind} close={() => setPendingRewind(null)} />
      )}

      {/* Compaction Summary Viewer Modal */}
      <ModalDialog
        open={summaryOpen && checkpoint !== null}
        onOpenChange={setSummaryOpen}
        title="上下文压缩摘要"
        description={
          checkpoint
            ? `整理前 ${checkpoint.coveredMessages} 条消息 · ${formatTokens(checkpoint.estimatedTokensBefore)} → ${formatTokens(checkpoint.estimatedTokensAfter)} tokens`
            : undefined
        }
        maxWidth="max-w-2xl"
        footer={<Button onClick={() => setSummaryOpen(false)}>关闭</Button>}
      >
        {checkpoint && (
          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5 text-[12px] text-[var(--hh-text-tertiary)]">
              <FileText className="w-3.5 h-3.5" />
              <span>摘要内容</span>
            </div>
            <div className="p-3.5 rounded-[8px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)]">
              <MarkdownView content={checkpoint.summary} />
            </div>
          </div>
        )}
      </ModalDialog>
    </div>
  );
}
