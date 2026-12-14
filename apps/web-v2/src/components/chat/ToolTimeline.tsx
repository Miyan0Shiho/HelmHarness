import { useState } from 'react';
import { ChevronRight, CheckCircle2, AlertCircle, Loader2, GitBranch, Image as ImageIcon } from 'lucide-react';
import { clsx } from 'clsx';
import type { HistoryMessage, ToolCall, ToolContentBlock } from '../../api/types.ts';
import type { LiveSubcall, LiveToolEntry } from '../../stores/sessions-store.ts';
import { formatDuration, friendlyToolName, prettyJson, summarizeToolInput } from '../../lib/format.ts';
import { ModalDialog } from '../ui/primitives.tsx';

export interface ToolTimelineNode {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  readonly status: 'running' | 'done' | 'error' | 'pending';
  readonly durationMs: number | null;
  readonly result?: Extract<HistoryMessage, { role: 'tool' }>;
  readonly subcalls: readonly LiveSubcall[];
}

export function buildToolNodes(
  calls: readonly ToolCall[],
  toolResultMap: Map<string, Extract<HistoryMessage, { role: 'tool' }>>,
  liveTools: Record<string, LiveToolEntry>,
): ToolTimelineNode[] {
  return calls.map(call => {
    const result = toolResultMap.get(call.id);
    const live = liveTools[call.id];
    let parsedInput: unknown = call.argumentsJson;
    try { parsedInput = JSON.parse(call.argumentsJson); } catch { /* keep raw */ }

    const effectiveResult = result ?? live?.message;
    const status: ToolTimelineNode['status'] = effectiveResult
      ? effectiveResult.isError ? 'error' : 'done'
      : live?.status ?? 'pending';
    const durationMs = live && live.finishedAt !== null ? live.finishedAt - live.startedAt : null;

    return {
      id: call.id,
      name: call.name,
      input: live?.input ?? parsedInput,
      status,
      durationMs,
      result: effectiveResult,
      subcalls: live?.subcalls ?? [],
    };
  });
}

function ImageGallery({ blocks }: { readonly blocks: readonly ToolContentBlock[] }) {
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
              className="group relative rounded-lg border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] p-1 hover:border-[var(--hh-accent)] transition-colors cursor-pointer"
            >
              <img
                src={src}
                alt={label}
                className="max-h-36 max-w-[240px] rounded object-contain block"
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
          <div className="flex items-center justify-center bg-[var(--hh-bg-subtle)] rounded-lg p-3">
            <img src={zoomSrc.src} alt={zoomSrc.name} className="max-h-[70vh] max-w-full object-contain rounded" />
          </div>
        )}
      </ModalDialog>
    </>
  );
}

function ToolRow({ node, isNested = false }: { readonly node: ToolTimelineNode; readonly isNested?: boolean }) {
  const [open, setOpen] = useState(false);
  const summary = summarizeToolInput(node.name, node.input);
  const images = node.result?.contentBlocks?.filter(b => b.type === 'image') ?? [];

  return (
    <div className={clsx('relative', isNested ? 'pl-5' : 'pl-5')}>
      {/* Status Node on the Vertical Rail */}
      <span
        className={clsx(
          'absolute left-0 top-[9px] flex items-center justify-center w-3.5 h-3.5 rounded-full bg-[var(--hh-bg-canvas)]',
        )}
      >
        {node.status === 'running' ? (
          <Loader2 className="w-3.5 h-3.5 text-[var(--hh-accent)] animate-spin" />
        ) : node.status === 'error' ? (
          <AlertCircle className="w-3.5 h-3.5 text-[var(--hh-err)]" />
        ) : node.status === 'done' ? (
          <CheckCircle2 className="w-3.5 h-3.5 text-[var(--hh-ok)]" />
        ) : (
          <span className="w-2 h-2 rounded-full bg-[var(--hh-border-strong)]" />
        )}
      </span>

      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        data-tool-row={node.name}
        className={clsx(
          'w-full flex items-center gap-2 py-1 px-2 rounded-md text-left text-[12.5px] cursor-pointer',
          'hover:bg-[var(--hh-bg-hover)] transition-colors duration-[var(--hh-dur-fast)]',
        )}
      >
        <ChevronRight
          className={clsx(
            'w-3.5 h-3.5 shrink-0 text-[var(--hh-text-tertiary)] transition-transform duration-[var(--hh-dur-fast)] ease-[var(--hh-ease)]',
            open && 'rotate-90',
          )}
        />
        <span className="font-medium text-[var(--hh-text-primary)] shrink-0">
          {friendlyToolName(node.name)}
        </span>
        <span className="font-mono text-[11px] text-[var(--hh-text-tertiary)] shrink-0">
          {node.name}
        </span>
        {summary && (
          <span className="font-mono text-[11.5px] text-[var(--hh-text-secondary)] truncate flex-1 min-w-0">
            {summary}
          </span>
        )}
        {!summary && <span className="flex-1" />}
        {images.length > 0 && (
          <span className="inline-flex items-center gap-0.5 text-[11px] text-[var(--hh-accent)] shrink-0">
            <ImageIcon className="w-3 h-3" />
            {images.length}
          </span>
        )}
        {node.durationMs !== null && (
          <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums shrink-0">
            {formatDuration(node.durationMs)}
          </span>
        )}
      </button>

      {/* Inline image preview even before expanding if result has images */}
      {!open && node.result?.contentBlocks && images.length > 0 && (
        <div className="pl-2 pb-1">
          <ImageGallery blocks={node.result.contentBlocks} />
        </div>
      )}

      {open && (
        <div className="mt-1 mb-2 ml-2 p-2.5 rounded-lg border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] text-xs space-y-2 hh-animate-in">
          <div>
            <div className="text-[11px] font-medium text-[var(--hh-text-tertiary)] mb-1">参数输入</div>
            <pre className="m-0 p-2 rounded bg-[var(--hh-code-bg)] border border-[var(--hh-border)] overflow-x-auto max-h-48 text-[11.5px] font-mono text-[var(--hh-text-primary)] whitespace-pre-wrap break-all">
              {prettyJson(node.input)}
            </pre>
          </div>
          {node.result && (
            <div>
              <div className="flex items-center justify-between text-[11px] font-medium mb-1">
                <span className={node.result.isError ? 'text-[var(--hh-err)]' : 'text-[var(--hh-text-tertiary)]'}>
                  {node.result.isError ? '执行错误' : '返回结果'}
                </span>
                <span className="text-[var(--hh-text-tertiary)] tabular-nums">
                  {node.result.content.length.toLocaleString()} 字符
                </span>
              </div>
              <pre
                className={clsx(
                  'm-0 p-2 rounded border overflow-x-auto max-h-60 text-[11.5px] font-mono whitespace-pre-wrap break-words',
                  node.result.isError
                    ? 'bg-[var(--hh-err-bg)] border-[var(--hh-err-border)] text-[var(--hh-err)]'
                    : 'bg-[var(--hh-code-bg)] border-[var(--hh-border)] text-[var(--hh-text-primary)]',
                )}
              >
                {node.result.content || '(空输出)'}
              </pre>
              {node.result.contentBlocks && <ImageGallery blocks={node.result.contentBlocks} />}
            </div>
          )}
        </div>
      )}

      {/* Nested Code Mode Subcalls Branch */}
      {node.subcalls.length > 0 && (
        <div className="ml-3 mt-1 pl-3 border-l border-dashed border-[var(--hh-accent-border)] space-y-0.5">
          <div className="flex items-center gap-1 text-[10.5px] text-[var(--hh-accent)] font-medium py-0.5">
            <GitBranch className="w-3 h-3" />
            <span>子调用 ({node.subcalls.length})</span>
          </div>
          {node.subcalls.map(sub => (
            <ToolRow
              key={sub.toolCallId}
              isNested
              node={{
                id: sub.toolCallId,
                name: sub.toolName,
                input: sub.input,
                status: sub.status,
                durationMs: sub.finishedAt !== null ? sub.finishedAt - sub.startedAt : null,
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

export function ToolTimeline({ nodes }: { readonly nodes: readonly ToolTimelineNode[] }) {
  if (nodes.length === 0) return null;
  return (
    <div className="relative my-2 pl-0.5" data-tool-timeline>
      {/* Signature 1.5px Vertical Trace Rail */}
      <div
        aria-hidden="true"
        className="absolute left-[6.5px] top-3 bottom-3 w-[1.5px] bg-[var(--hh-border-strong)]"
      />
      <div className="space-y-0.5">
        {nodes.map(node => (
          <ToolRow key={node.id} node={node} />
        ))}
      </div>
    </div>
  );
}
