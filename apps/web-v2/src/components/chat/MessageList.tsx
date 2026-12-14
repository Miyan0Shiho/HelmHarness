import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
  AlertTriangle,
  Target,
  FileText,
  X,
  Copy,
  Check,
  ArrowDown,
  Plus,
} from 'lucide-react';
import { clsx } from 'clsx';
import type { CompactionCheckpoint, HistoryMessage, SessionActivity } from '../../api/types.ts';
import type { CompactionBanner, LiveToolEntry } from '../../stores/sessions-store.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { formatTokens, pathBasename } from '../../lib/format.ts';
import { Badge, Button, HelmMark, ModalDialog } from '../ui/primitives.tsx';
import { MarkdownView } from './MarkdownView.tsx';
import { ToolTimeline, buildToolNodes } from './ToolTimeline.tsx';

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

function AutomationUserMessage({ content, label }: { readonly content: string; readonly label?: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="flex justify-end">
      <div className="max-w-[82%] rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-subtle)] px-3.5 py-2 text-[13px]">
        <div className="flex items-center gap-2">
          <Target className="w-3.5 h-3.5 text-[var(--hh-accent)] shrink-0" />
          <span className="font-medium text-[var(--hh-text-primary)]">{label || '继续目标'}</span>
          <button
            type="button"
            onClick={() => setExpanded(v => !v)}
            className="ml-2 text-[12px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer"
          >
            {expanded ? '收起' : '查看指令'}
          </button>
        </div>
        {expanded && (
          <div className="mt-2 pt-2 border-t border-[var(--hh-border)] text-[12px] text-[var(--hh-text-secondary)] whitespace-pre-wrap break-words">
            {content}
          </div>
        )}
      </div>
    </div>
  );
}

function CompactionDivider({
  checkpoint,
  onInspect,
}: {
  readonly checkpoint: CompactionCheckpoint;
  readonly onInspect: () => void;
}) {
  return (
    <div className="my-6 flex items-center gap-3" data-compaction-divider>
      <div className="flex-1 h-px bg-[var(--hh-border)]" />
      <button
        type="button"
        onClick={onInspect}
        className="inline-flex items-center gap-2 px-2 py-0.5 text-[12px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] transition-colors cursor-pointer"
      >
        <span aria-hidden="true" className="w-1.5 h-1.5 rotate-45 bg-[var(--hh-text-tertiary)] shrink-0" />
        <span>已压缩上下文</span>
        <span className="tabular-nums text-[11px] opacity-80">
          {formatTokens(checkpoint.estimatedTokensBefore)} → {formatTokens(checkpoint.estimatedTokensAfter)}
        </span>
      </button>
      <div className="flex-1 h-px bg-[var(--hh-border)]" />
    </div>
  );
}

function CopyMessageButton({ content }: { readonly content: string }) {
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
      className="opacity-0 group-hover/msg:opacity-100 focus:opacity-100 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] transition-opacity cursor-pointer"
    >
      {copied ? <Check className="w-3 h-3 text-[var(--hh-ok)]" /> : <Copy className="w-3 h-3" />}
      <span>{copied ? '已复制' : '复制'}</span>
    </button>
  );
}

const QUICK_STARTERS = [
  { label: '梳理项目结构', prompt: '先浏览当前工作区的目录结构，总结核心模块和入口文件。' },
  { label: '审查未提交改动', prompt: '检查当前工作区的未提交代码变更，指出潜在风险与边界问题。' },
  { label: '规划修改方案', prompt: '先阅读相关代码，提出最小可行修改方案，待我确认后再修改。' },
] as const;

export function MessageList({
  sessionId,
  workspacePath,
  loadingSession = false,
  messages,
  checkpoint,
  activity,
  streamingContent,
  streamingReasoning,
  liveTools,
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
  readonly checkpoint: CompactionCheckpoint | null;
  readonly activity: SessionActivity;
  readonly streamingContent: string;
  readonly streamingReasoning: string;
  readonly liveTools: Record<string, LiveToolEntry>;
  readonly compactionBanner: CompactionBanner | null;
  readonly steerNotice: string | null;
  readonly lastRunError: string | null;
  readonly onClearCompactionBanner: () => void;
  readonly onClearSteerNotice: () => void;
  readonly onPromptSuggestion: (prompt: string) => void;
  readonly onNewSession?: () => void;
}) {
  const density = useUiStore(s => s.density);
  const summaryOpen = useUiStore(s => s.compactionSummaryOpen);
  const setSummaryOpen = useUiStore(s => s.setCompactionSummaryOpen);
  const openWorkspaceFile = useUiStore(s => s.openWorkspaceFile);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const [showScrollBtn, setShowScrollBtn] = useState(false);

  const toolResultMap = useMemo(() => {
    const map = new Map<string, Extract<HistoryMessage, { role: 'tool' }>>();
    for (const msg of messages) {
      if (msg.role === 'tool') map.set(msg.toolCallId, msg);
    }
    return map;
  }, [messages]);

  useEffect(() => {
    if (stickBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
    }
  }, [messages.length, streamingContent, streamingReasoning, Object.keys(liveTools).length]);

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
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  };

  const attachedToolIds = useMemo(() => {
    const set = new Set<string>();
    for (const m of messages) {
      if (m.role === 'assistant') {
        for (const c of m.toolCalls) set.add(c.id);
      }
    }
    return set;
  }, [messages]);

  const orphanLiveNodes = useMemo(() => {
    return Object.values(liveTools)
      .filter(entry => !attachedToolIds.has(entry.toolCallId))
      .map(entry => ({
        id: entry.toolCallId,
        name: entry.toolName,
        input: entry.input,
        status: entry.status,
        durationMs: entry.finishedAt !== null ? entry.finishedAt - entry.startedAt : null,
        result: entry.message,
        subcalls: entry.subcalls,
      }));
  }, [liveTools, attachedToolIds]);

  const isRunning = activity.kind === 'run';
  const handleOpenFile = sessionId ? (relPath: string) => openWorkspaceFile(sessionId, relPath) : undefined;
  const workspaceLabel = workspacePath ? pathBasename(workspacePath) : 'HelmHarness';

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        data-message-list
        className="flex-1 overflow-y-auto px-4 sm:px-6 py-5"
      >
        <div className={clsx('mx-auto w-full max-w-[800px]', density === 'compact' ? 'space-y-4' : 'space-y-6')}>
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

          {/* Restrained Instrument Empty State — zero Sparkles, zero template walls of text */}
          {sessionId && !loadingSession && messages.length === 0 && !isRunning && (
            <div className="pt-20 pb-8 flex flex-col items-center text-center hh-animate-in">
              <HelmMark size={28} className="text-[var(--hh-text-primary)] mb-3.5" />
              <h2 className="text-[18px] font-semibold text-[var(--hh-text-primary)] m-0 tracking-tight">
                {workspaceLabel}
              </h2>
              <p className="text-[13px] text-[var(--hh-text-tertiary)] mt-1.5 mb-0">
                准备就绪，输入任务即可开始
              </p>
              <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
                {QUICK_STARTERS.map(item => (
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

          {messages.map((msg, index) => {
            const showCheckpointBefore = checkpoint !== null && checkpoint.cutIndex === index;
            return (
              <div key={`msg-${index}`}>
                {showCheckpointBefore && (
                  <CompactionDivider checkpoint={checkpoint} onInspect={() => setSummaryOpen(true)} />
                )}

                {msg.role === 'user' && (
                  msg.origin?.kind === 'automation' ? (
                    <AutomationUserMessage content={msg.content} label={msg.origin.label} />
                  ) : (
                    <div className="group/msg flex flex-col items-end gap-1" data-message-role="user">
                      <div className="max-w-[82%] rounded-[12px] bg-[var(--hh-bg-subtle)] border border-[var(--hh-border)] px-3.5 py-2 text-[14px] text-[var(--hh-text-primary)] whitespace-pre-wrap break-words">
                        {msg.content}
                      </div>
                      {msg.content && <CopyMessageButton content={msg.content} />}
                    </div>
                  )
                )}

                {msg.role === 'assistant' && (
                  <div className="group/msg space-y-1.5" data-message-role="assistant">
                    {msg.reasoning && <ReasoningBlock text={msg.reasoning} />}
                    {msg.content && (
                      <div className="py-0.5">
                        <MarkdownView content={msg.content} />
                      </div>
                    )}
                    {msg.toolCalls.length > 0 && (
                      <ToolTimeline
                        nodes={buildToolNodes(msg.toolCalls, toolResultMap, liveTools)}
                        onOpenFile={handleOpenFile}
                      />
                    )}
                    <div className="flex items-center gap-2 pt-0.5 min-h-[20px]">
                      {msg.finishReason === 'cancelled' && (
                        <Badge tone="neutral">已停止</Badge>
                      )}
                      {msg.content && <CopyMessageButton content={msg.content} />}
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {checkpoint !== null && checkpoint.cutIndex >= messages.length && (
            <CompactionDivider checkpoint={checkpoint} onInspect={() => setSummaryOpen(true)} />
          )}

          {/* Active streaming output */}
          {(streamingReasoning || streamingContent || orphanLiveNodes.length > 0 || isRunning) && (
            <div className="space-y-1.5" data-streaming-turn>
              {streamingReasoning && <ReasoningBlock text={streamingReasoning} streaming />}
              {streamingContent && (
                <div className="py-0.5">
                  <MarkdownView content={streamingContent} />
                </div>
              )}
              {orphanLiveNodes.length > 0 && (
                <ToolTimeline nodes={orphanLiveNodes} onOpenFile={handleOpenFile} />
              )}
              {isRunning && !streamingContent && !streamingReasoning && orphanLiveNodes.length === 0 && (
                <div className="flex items-center gap-2 py-2 text-[12px] text-[var(--hh-text-secondary)]">
                  <HelmMark size={15} calibrating className="text-[var(--hh-accent)]" />
                  <span>
                    {activity.kind === 'run' && activity.run.status === 'awaiting_approval'
                      ? '等待确认操作…'
                      : '思考中…'}
                  </span>
                </div>
              )}
            </div>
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

          <div ref={bottomRef} className="h-2" />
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
