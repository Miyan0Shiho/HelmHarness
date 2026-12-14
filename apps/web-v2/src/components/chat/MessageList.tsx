import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Brain,
  ChevronRight,
  Layers,
  AlertTriangle,
  Sparkles,
  Target,
  FileText,
  X,
} from 'lucide-react';
import { clsx } from 'clsx';
import type { CompactionCheckpoint, HistoryMessage, SessionActivity } from '../../api/types.ts';
import type { CompactionBanner, LiveToolEntry } from '../../stores/sessions-store.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { formatTokens } from '../../lib/format.ts';
import { Badge, Button, ModalDialog } from '../ui/primitives.tsx';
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
    <div className="my-2 rounded-lg border border-[var(--hh-reason-border)] bg-[var(--hh-reason-bg)]/70 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-[var(--hh-reason)] font-medium hover:bg-[var(--hh-bg-hover)] cursor-pointer"
      >
        <ChevronRight
          className={clsx(
            'w-3.5 h-3.5 transition-transform duration-[var(--hh-dur-fast)]',
            open && 'rotate-90',
          )}
        />
        <Brain className="w-3.5 h-3.5" />
        <span>{streaming ? '正在思考…' : '思考过程'}</span>
        {streaming && <span className="w-1.5 h-1.5 rounded-full bg-[var(--hh-reason)] hh-pulse-dot" />}
        <span className="ml-auto text-[11px] opacity-75 tabular-nums">{text.length} 字</span>
      </button>
      {open && (
        <div className="px-3.5 py-2.5 border-t border-[var(--hh-reason-border)] text-[12.5px] leading-relaxed text-[var(--hh-text-secondary)] whitespace-pre-wrap break-words max-h-72 overflow-y-auto">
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
      <div className="max-w-[82%] rounded-2xl rounded-tr-sm border border-[var(--hh-accent-border)] bg-[var(--hh-accent-soft)] px-3.5 py-2 text-[13px]">
        <div className="flex items-center gap-2">
          <Target className="w-3.5 h-3.5 text-[var(--hh-accent)] shrink-0" />
          <span className="font-medium text-[var(--hh-accent)]">{label || '继续目标'}</span>
          <button
            type="button"
            onClick={() => setExpanded(v => !v)}
            className="ml-2 text-[11.5px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] underline cursor-pointer"
          >
            {expanded ? '收起指令' : '查看指令'}
          </button>
        </div>
        {expanded && (
          <div className="mt-2 pt-2 border-t border-[var(--hh-accent-border)] text-xs text-[var(--hh-text-secondary)] whitespace-pre-wrap break-words">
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
    <div className="my-5 flex items-center gap-3" data-compaction-divider>
      <div className="flex-1 h-px bg-[var(--hh-border)]" />
      <button
        type="button"
        onClick={onInspect}
        className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-[var(--hh-accent-border)] bg-[var(--hh-bg-surface)] text-xs text-[var(--hh-text-secondary)] hover:text-[var(--hh-accent)] hover:border-[var(--hh-accent)] transition-colors cursor-pointer"
      >
        <Layers className="w-3.5 h-3.5 text-[var(--hh-accent)]" />
        <span className="font-medium">上下文已压缩</span>
        <span className="tabular-nums text-[11px] text-[var(--hh-text-tertiary)]">
          {formatTokens(checkpoint.estimatedTokensBefore)} → {formatTokens(checkpoint.estimatedTokensAfter)} · 截断点 #{checkpoint.cutIndex}
        </span>
      </button>
      <div className="flex-1 h-px bg-[var(--hh-border)]" />
    </div>
  );
}

export function MessageList({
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
}: {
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
}) {
  const density = useUiStore(s => s.density);
  const summaryOpen = useUiStore(s => s.compactionSummaryOpen);
  const setSummaryOpen = useUiStore(s => s.setCompactionSummaryOpen);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);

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
  };

  // Orphan live tools not yet attached to a persisted assistant message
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

  return (
    <div
      ref={containerRef}
      onScroll={handleScroll}
      data-message-list
      className="flex-1 overflow-y-auto px-4 sm:px-6 py-5"
    >
      <div className={clsx('mx-auto w-full max-w-[820px]', density === 'compact' ? 'space-y-3.5' : 'space-y-5')}>
        {messages.length === 0 && !isRunning && (
          <div className="pt-12 pb-6 flex flex-col items-center text-center hh-animate-in">
            <div className="w-11 h-11 rounded-2xl bg-[var(--hh-accent-soft)] border border-[var(--hh-accent-border)] text-[var(--hh-accent)] flex items-center justify-center mb-4">
              <Sparkles className="w-5 h-5" />
            </div>
            <h2 className="text-lg font-semibold text-[var(--hh-text-primary)] m-0 tracking-tight">
              开始一项新任务
            </h2>
            <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1.5 max-w-lg">
              输入需求、拖拽或粘贴文件；输入 <code className="px-1.5 py-0.5 rounded bg-[var(--hh-bg-subtle)] text-xs">@</code> 引用工作区文件，<code className="px-1.5 py-0.5 rounded bg-[var(--hh-bg-subtle)] text-xs">/</code> 调用指令与技能。
            </p>
            <div className="mt-6 grid grid-cols-1 sm:grid-cols-2 gap-2.5 w-full max-w-xl text-left">
              {[
                { title: '阅读并梳理项目结构', prompt: '先帮我浏览当前工作区的目录结构，总结核心模块和入口文件。' },
                { title: '审查当前未提交改动', prompt: '检查当前工作区的未提交代码变更，重点指出潜在边界问题与风险。' },
                { title: '处理文档并生成成果', prompt: '查看我上传的文件或工作区文档，提取关键信息并生成结构化报告。' },
                { title: '规划并分步实现功能', prompt: '先阅读相关代码，提出最小可行修改方案，待我确认后再动手改。' },
              ].map(item => (
                <button
                  key={item.title}
                  type="button"
                  onClick={() => onPromptSuggestion(item.prompt)}
                  className="p-3 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] hover:border-[var(--hh-accent-border)] hover:bg-[var(--hh-bg-subtle)]/50 transition-colors cursor-pointer"
                >
                  <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">{item.title}</div>
                  <div className="text-xs text-[var(--hh-text-tertiary)] mt-0.5 line-clamp-2">{item.prompt}</div>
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
                  <div className="flex justify-end" data-message-role="user">
                    <div className="max-w-[84%] rounded-2xl rounded-tr-sm bg-[var(--hh-bg-subtle)] border border-[var(--hh-border)] px-4 py-2.5 text-[14px] text-[var(--hh-text-primary)] whitespace-pre-wrap break-words">
                      {msg.content}
                    </div>
                  </div>
                )
              )}

              {msg.role === 'assistant' && (
                <div className="space-y-1.5" data-message-role="assistant">
                  {msg.reasoning && <ReasoningBlock text={msg.reasoning} />}
                  {msg.content && (
                    <div className="py-0.5">
                      <MarkdownView content={msg.content} />
                    </div>
                  )}
                  {msg.toolCalls.length > 0 && (
                    <ToolTimeline nodes={buildToolNodes(msg.toolCalls, toolResultMap, liveTools)} />
                  )}
                  {msg.finishReason === 'cancelled' && (
                    <div className="pt-1">
                      <Badge tone="neutral">已停止 · 保留部分输出</Badge>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* Checkpoint at end of current messages */}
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
            {orphanLiveNodes.length > 0 && <ToolTimeline nodes={orphanLiveNodes} />}
            {isRunning && !streamingContent && !streamingReasoning && orphanLiveNodes.length === 0 && (
              <div className="flex items-center gap-2 py-2 text-xs text-[var(--hh-text-secondary)]">
                <span className="w-2 h-2 rounded-full bg-[var(--hh-accent)] hh-pulse-dot" />
                <span>
                  {activity.kind === 'run' && activity.run.status === 'awaiting_approval'
                    ? '等待你在下方确认工具授权…'
                    : '模型思考与调度中…'}
                </span>
              </div>
            )}
          </div>
        )}

        {/* Steer notice */}
        {steerNotice && (
          <div
            role="status"
            data-steer-notice
            className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-[var(--hh-accent-border)] bg-[var(--hh-accent-soft)] text-xs text-[var(--hh-accent)]"
          >
            <span>{steerNotice}</span>
            <button type="button" onClick={onClearSteerNotice} className="cursor-pointer opacity-75 hover:opacity-100">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Compaction status banner (color-coded by outcome!) */}
        {compactionBanner && (
          <div
            role="status"
            data-compaction-banner={compactionBanner.tone}
            className={clsx(
              'flex items-center justify-between gap-2 px-3.5 py-2 rounded-lg border text-xs',
              compactionBanner.tone === 'completed' && 'bg-[var(--hh-ok-bg)] border-[var(--hh-ok-border)] text-[var(--hh-ok)]',
              compactionBanner.tone === 'running' && 'bg-[var(--hh-accent-soft)] border-[var(--hh-accent-border)] text-[var(--hh-accent)]',
              compactionBanner.tone === 'skipped' && 'bg-[var(--hh-warn-bg)] border-[var(--hh-warn-border)] text-[var(--hh-warn)]',
              compactionBanner.tone === 'cancelled' && 'bg-[var(--hh-bg-subtle)] border-[var(--hh-border-strong)] text-[var(--hh-text-secondary)]',
              compactionBanner.tone === 'failed' && 'bg-[var(--hh-err-bg)] border-[var(--hh-err-border)] text-[var(--hh-err)]',
            )}
          >
            <span className="flex items-center gap-2">
              <Layers className="w-3.5 h-3.5 shrink-0" />
              <span>{compactionBanner.text}</span>
            </span>
            {compactionBanner.tone !== 'running' && (
              <button type="button" onClick={onClearCompactionBanner} className="cursor-pointer opacity-75 hover:opacity-100">
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}

        {/* Run error alert */}
        {lastRunError && (
          <div
            role="alert"
            className="flex items-start gap-2.5 px-3.5 py-2.5 rounded-lg border border-[var(--hh-err-border)] bg-[var(--hh-err-bg)] text-xs text-[var(--hh-err)]"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div className="break-words">{lastRunError}</div>
          </div>
        )}

        <div ref={bottomRef} className="h-2" />
      </div>

      {/* Compaction Summary Viewer Modal */}
      <ModalDialog
        open={summaryOpen && checkpoint !== null}
        onOpenChange={setSummaryOpen}
        title="上下文压缩摘要"
        description={
          checkpoint
            ? `覆盖前 ${checkpoint.coveredMessages} 条消息 · 估算 ${formatTokens(checkpoint.estimatedTokensBefore)} → ${formatTokens(checkpoint.estimatedTokensAfter)} tokens`
            : undefined
        }
        maxWidth="max-w-2xl"
        footer={<Button onClick={() => setSummaryOpen(false)}>关闭</Button>}
      >
        {checkpoint && (
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs text-[var(--hh-text-tertiary)]">
              <FileText className="w-3.5 h-3.5" />
              <span>检查点 ID：{checkpoint.checkpointId}</span>
            </div>
            <div className="p-3.5 rounded-lg border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)]/50">
              <MarkdownView content={checkpoint.summary} />
            </div>
          </div>
        )}
      </ModalDialog>
    </div>
  );
}
