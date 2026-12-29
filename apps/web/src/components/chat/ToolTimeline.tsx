import { useState } from 'react';
import {
  ChevronRight,
  Check,
  AlertCircle,
  GitBranch,
  Image as ImageIcon,
  ArrowUpRight,
  Code2,
} from 'lucide-react';
import { clsx } from 'clsx';
import type { ToolContentBlock } from '../../api/types.ts';
import type { ToolTimelineNode } from '../../lib/turns.ts';
import { FILE_READ_TOOLS, FILE_WRITE_TOOLS, receiptFilePath, receiptUrl } from '../../lib/tool-receipts.ts';
import { describeToolCall, formatDuration, formatElapsed, prettyJson } from '../../lib/format.ts';
import { useElapsedMs } from '../../lib/use-elapsed.ts';
import { HelmMark, ModalDialog } from '../ui/primitives.tsx';
import { DiffView } from '../ui/DiffView.tsx';

function toolInput(node: ToolTimelineNode): unknown {
  if (node.input !== undefined || node.argumentsJson === undefined) return node.input;
  try { return JSON.parse(node.argumentsJson); } catch { return node.argumentsJson; }
}

export function ImageGallery({ blocks }: { readonly blocks: readonly ToolContentBlock[] }) {
  const [zoomSrc, setZoomSrc] = useState<{ src: string; name: string } | null>(null);
  const images = blocks.filter((b): b is Extract<ToolContentBlock, { type: 'image' }> => b.type === 'image');
  if (images.length === 0) return null;

  return (
    <>
      <div className="mt-2 flex flex-wrap gap-2">
        {images.map((img, i) => {
          const src = `data:${img.mimeType};base64,${img.data}`;
          const label = img.name ?? img.alt ?? `图片 ${i + 1}`;
          return (
            <button
              key={`${label}-${i}`}
              type="button"
              onClick={() => setZoomSrc({ src, name: label })}
              className="group relative rounded-[8px] border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] p-1.5 hover:border-[var(--hh-border-strong)] transition-colors cursor-pointer"
            >
              <img
                src={src}
                alt={label}
                className="max-h-36 max-w-[240px] rounded-[4px] object-contain block"
              />
              <span className="mt-1 flex items-center gap-1 text-[11px] text-[var(--hh-text-secondary)] truncate max-w-[230px]">
                <ImageIcon className="w-3 h-3 shrink-0" />
                <span className="truncate">{label}</span>
              </span>
            </button>
          );
        })}
      </div>
      <ModalDialog
        open={zoomSrc !== null}
        onOpenChange={open => { if (!open) setZoomSrc(null); }}
        title={zoomSrc?.name ?? '图片预览'}
        maxWidth="max-w-4xl"
      >
        {zoomSrc && (
          <div className="flex items-center justify-center bg-[var(--hh-bg-subtle)] rounded-[8px] p-3">
            <img src={zoomSrc.src} alt={zoomSrc.name} className="max-h-[70vh] max-w-full object-contain rounded" />
          </div>
        )}
      </ModalDialog>
    </>
  );
}

function ToolRow({
  node,
  onOpenFile,
}: {
  readonly node: ToolTimelineNode;
  readonly onOpenFile?: (relPath: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [showRawJson, setShowRawJson] = useState(false);
  const [showReceipt, setShowReceipt] = useState(false);
  const liveElapsedMs = useElapsedMs(node.startedAt ?? null, node.status === 'running');
  const input = toolInput(node);
  const info = describeToolCall(node.name, input);
  const proposed = node.input === undefined && node.argumentsJson !== undefined;
  const filePath = receiptFilePath(node.name, node.result);
  const receiptTarget = filePath ?? receiptUrl(node.name, node.result);
  const expectsTarget = FILE_READ_TOOLS.has(node.name) || FILE_WRITE_TOOLS.has(node.name)
    || node.name === 'web_fetch' || node.name === 'browser_navigate';
  const target = node.recordedOnly ? '仅观测记录' : receiptTarget ?? (node.status === 'done' && expectsTarget
    ? '具体路径或网址未确认' : proposed && info.target ? '原提议 · ' + info.target : info.target);
  const images = node.result?.contentBlocks?.filter(b => b.type === 'image') ?? [];
  const hasSemanticPreview = info.previewKind !== 'none' && info.contentPreview;

  return (
    <div className="relative pl-5">
      {/* Status marker centered on vertical rail */}
      <span className="absolute left-0 top-[7px] flex items-center justify-center w-3.5 h-3.5 rounded-full bg-[var(--hh-bg-canvas)]">
        {node.status === 'running' ? (
          <HelmMark size={13} calibrating className="text-[var(--hh-accent)]" />
        ) : node.status === 'error' ? (
          <AlertCircle className="w-3.5 h-3.5 text-[var(--hh-err)]" />
        ) : node.status === 'done' ? (
          <Check className="w-3 h-3 text-[var(--hh-text-tertiary)]" strokeWidth={2.2} />
        ) : (
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--hh-border-strong)]" />
        )}
      </span>

      <div className="flex items-center gap-1 min-w-0">
        <button
          type="button"
          onClick={() => setOpen(v => !v)}
          data-tool-row={node.name}
          data-tool-id={node.id}
          data-tool-status={node.status}
          aria-expanded={open}
          className={clsx(
            'flex-1 min-w-0 flex items-center gap-1.5 py-1 px-1.5 rounded-[6px] text-left text-[13px] cursor-pointer',
            'hover:bg-[var(--hh-bg-hover)] transition-colors duration-[var(--hh-dur-fast)]',
          )}
        >
          <ChevronRight
            className={clsx(
              'w-3 h-3 shrink-0 text-[var(--hh-text-tertiary)] transition-transform duration-[var(--hh-dur-fast)]',
              open && 'rotate-90',
            )}
          />
          <span className="font-medium text-[var(--hh-text-primary)] shrink-0">
            {info.verb}
          </span>
          {target && (
            <span title={target} className="font-mono text-[12px] text-[var(--hh-text-secondary)] truncate flex-1 min-w-0">
              {target}
            </span>
          )}
          {!target && <span className="flex-1" />}
          {node.status === 'error' && (
            <span className="text-[11px] text-[var(--hh-err)] shrink-0">{node.reason ?? '未成功'}</span>
          )}
          {node.recordedOnly && node.status === 'done' && (
            <span className="text-[11px] text-[var(--hh-text-secondary)] shrink-0">已返回</span>
          )}
          {node.status === 'pending' && (
            <span className="text-[11px] text-[var(--hh-text-tertiary)] shrink-0">结果未确认</span>
          )}
          {images.length > 0 && (
            <span className="inline-flex items-center gap-0.5 text-[11px] text-[var(--hh-text-tertiary)] shrink-0">
              <ImageIcon className="w-3 h-3" />
              {images.length}
            </span>
          )}
          {node.status === 'running' && liveElapsedMs !== null ? (
            <span className="text-[11px] text-[var(--hh-text-secondary)] tabular-nums shrink-0" data-tool-elapsed>
              {formatElapsed(liveElapsedMs)}
            </span>
          ) : node.durationMs !== null ? (
            <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums shrink-0">
              {formatDuration(node.durationMs)}
            </span>
          ) : null}
        </button>

        {filePath && onOpenFile && (
          <button
            type="button"
            onClick={() => onOpenFile(filePath)}
            title={`在工作区打开 ${filePath}`}
            className="p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer shrink-0"
          >
            <ArrowUpRight className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* Inline image preview even before expanding */}
      {!open && node.result?.contentBlocks && images.length > 0 && (
        <div className="pl-2 pb-1">
          <ImageGallery blocks={node.result.contentBlocks} />
        </div>
      )}

      {/* Semantic Expanded Detail — zero duplicate border-l rail, human-readable first */}
      {open && (
        <div className="mt-1 mb-2.5 ml-1.5 rounded-[8px] border border-[var(--hh-border)] bg-[var(--hh-code-bg)] overflow-hidden text-[12px] hh-animate-in">
          {node.recordedOnly && (
            <p data-trace-only className="m-0 px-3 py-2 text-[var(--hh-text-secondary)]">
              这里只能核对运行状态。当前快照没有这次子调用的原始参数和回执。
            </p>
          )}
          {proposed && (
            <p className="m-0 px-3 py-2 text-[var(--hh-text-secondary)] border-b border-[var(--hh-border)]">
              以下是模型提议的参数。工具实际执行时可能使用了不同的参数。
            </p>
          )}
          {hasSemanticPreview && (
            <div className="border-b border-[var(--hh-border)]">
              <div className="flex items-center justify-between px-3 py-1.5 bg-[var(--hh-code-header)] text-[11px] text-[var(--hh-text-tertiary)]">
                <span className="font-mono truncate">
                  {info.previewKind === 'terminal'
                    ? '终端命令'
                    : info.filePath || (info.previewKind === 'patch' ? '变更预览' : '执行脚本')}
                </span>
                <button
                  type="button"
                  onClick={() => setShowRawJson(v => !v)}
                  className="inline-flex items-center gap-1 hover:text-[var(--hh-text-primary)] cursor-pointer shrink-0"
                >
                  <Code2 className="w-3 h-3" />
                  <span>{showRawJson ? '收起原始参数' : '原始参数'}</span>
                </button>
              </div>
              {info.previewKind === 'patch' ? (
                <DiffView diff={info.contentPreview!} maxHeight="max-h-56" />
              ) : info.previewKind === 'terminal' ? (
                <pre className="m-0 px-3 py-2.5 overflow-x-auto max-h-56 text-[12px] leading-relaxed font-mono text-[var(--hh-text-primary)] whitespace-pre-wrap break-words">
                  <span className="text-[var(--hh-text-tertiary)] select-none">$ </span>
                  {info.contentPreview}
                </pre>
              ) : (
                <pre className="m-0 px-3 py-2.5 overflow-x-auto max-h-56 text-[12px] leading-relaxed font-mono text-[var(--hh-text-primary)] whitespace-pre-wrap break-words">
                  {info.contentPreview}
                </pre>
              )}
            </div>
          )}

          {input !== undefined && (!hasSemanticPreview || showRawJson) && (
            <div className={clsx(node.result && 'border-b border-[var(--hh-border)]')}>
              <div className="flex items-center justify-between px-3 py-1.5 bg-[var(--hh-code-header)] text-[11px] text-[var(--hh-text-tertiary)]">
                <span>{proposed ? '提议参数' : '执行参数'}</span>
                <span className="font-mono">{node.name}</span>
              </div>
              <pre className="m-0 px-3 py-2.5 overflow-x-auto max-h-48 text-[12px] leading-relaxed font-mono text-[var(--hh-text-secondary)] whitespace-pre-wrap break-all">
                {prettyJson(input)}
              </pre>
            </div>
          )}

          {node.result && (
            <div>
              <div className="flex items-center justify-between px-3 py-1.5 bg-[var(--hh-code-header)] text-[11px]">
                <span className={node.result.isError ? 'text-[var(--hh-err)] font-medium' : 'text-[var(--hh-text-tertiary)]'}>
                  {node.result.isError ? '错误输出' : '输出结果'}
                </span>
                <span className="inline-flex items-center gap-2 text-[var(--hh-text-tertiary)] tabular-nums">
                  正文 {node.result.content.length.toLocaleString()} 字符
                  <button
                    type="button"
                    data-tool-raw-receipt
                    aria-pressed={showReceipt}
                    onClick={() => setShowReceipt(value => !value)}
                    className="inline-flex items-center gap-1 hover:text-[var(--hh-text-primary)] cursor-pointer"
                  >
                    <Code2 className="w-3 h-3" />
                    {showReceipt ? '返回正文' : '原始回执'}
                  </button>
                </span>
              </div>
              <pre
                data-tool-output
                className={clsx(
                  'm-0 px-3 py-2.5 overflow-x-auto max-h-60 text-[12px] leading-relaxed font-mono whitespace-pre-wrap break-words',
                  node.result.isError
                    ? 'bg-[var(--hh-err-bg)] text-[var(--hh-err)]'
                    : 'text-[var(--hh-text-primary)]',
                )}
              >
                {showReceipt ? prettyJson(node.result) : node.result.content || '(无输出)'}
              </pre>
              {node.result.contentBlocks && images.length > 0 && (
                <div className="px-3 pb-2.5">
                  <ImageGallery blocks={node.result.contentBlocks} />
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Nested Code Mode Subcalls */}
      {node.incompleteChildren && (
        <p className="m-0 pl-2 text-[11px] text-[var(--hh-text-secondary)]">
          {node.reportedSubcalls && <>编排回执记录 {node.reportedSubcalls.calls} 项子调用请求，其中 {node.reportedSubcalls.failedCalls} 项报错。</>}
          子调用明细不全或与回执不符，无法逐项核对。
        </p>
      )}
      {node.subcalls.length > 0 && (
        <div data-tool-subcalls className="ml-2 mt-1 pl-3 border-l border-[var(--hh-border-strong)] space-y-0.5">
          <div className="flex items-center gap-1 text-[11px] text-[var(--hh-text-tertiary)] py-0.5">
            <GitBranch className="w-3 h-3" />
            <span>子调用 · {node.subcalls.length}</span>
          </div>
          {node.subcalls.map(sub => (
            <ToolRow
              key={sub.toolCallId}
              onOpenFile={onOpenFile}
              node={{
                id: sub.toolCallId,
                name: sub.toolName,
                input: sub.input,
                status: sub.status,
                recordedOnly: sub.recordedOnly,
                reason: sub.reason,
                startedAt: sub.startedAt,
                durationMs: sub.durationMs !== undefined ? sub.durationMs
                  : sub.finishedAt !== null && sub.startedAt !== null ? Math.max(0, sub.finishedAt - sub.startedAt) : null,
                result: sub.message,
                subcalls: [],
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function ToolTimeline({
  nodes,
  onOpenFile,
  disableAutoCollapse = false,
}: {
  readonly nodes: readonly ToolTimelineNode[];
  readonly onOpenFile?: (relPath: string) => void;
  readonly disableAutoCollapse?: boolean;
}) {
  const canAutoCollapse =
    !disableAutoCollapse &&
    nodes.length >= 4 &&
    nodes.every(n => n.status === 'done' && !n.subcalls.length && !n.incompleteChildren
      && !(n.result?.contentBlocks?.some(b => b.type === 'image')));
  const [groupExpanded, setGroupExpanded] = useState(!canAutoCollapse);

  if (nodes.length === 0) return null;

  if (canAutoCollapse && !groupExpanded) {
    return (
      <div className="my-1.5" data-tool-timeline>
        <button
          type="button"
          onClick={() => setGroupExpanded(true)}
          className="inline-flex items-center gap-1.5 py-1 px-1.5 rounded-[6px] text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] transition-colors cursor-pointer"
        >
          <ChevronRight className="w-3 h-3 text-[var(--hh-text-tertiary)]" />
          <Check className="w-3 h-3 text-[var(--hh-text-tertiary)]" strokeWidth={2.2} />
          <span>工具请求成功 {nodes.length} 项</span>
        </button>
      </div>
    );
  }

  return (
    <div className="relative my-2 pl-0.5" data-tool-timeline>
      {canAutoCollapse && (
        <button
          type="button"
          onClick={() => setGroupExpanded(false)}
          className="mb-1 inline-flex items-center gap-1.5 py-0.5 px-1.5 rounded-[5px] text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-secondary)] cursor-pointer"
        >
          <ChevronRight className="w-3 h-3 rotate-90" />
          <span>收起 {nodes.length} 项操作</span>
        </button>
      )}
      <div className="relative">
        {/* Only render connecting rail when 2+ nodes exist (eliminates dangling tail on single node!) */}
        {nodes.length > 1 && (
          <div
            aria-hidden="true"
            className="absolute left-[6.5px] top-3.5 bottom-3.5 w-px bg-[var(--hh-border-strong)]"
          />
        )}
        <div className="space-y-0.5">
          {nodes.map((node, index) => (
            <ToolRow key={`${node.id}:${index}`} node={node} onOpenFile={onOpenFile} />
          ))}
        </div>
      </div>
    </div>
  );
}
