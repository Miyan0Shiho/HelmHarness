import { useState } from 'react';
import { Check, X, Code2 } from 'lucide-react';
import type { ApprovalRequest } from '../../api/types.ts';
import { describeToolCall, formatElapsed, prettyJson } from '../../lib/format.ts';
import { useElapsedMs } from '../../lib/use-elapsed.ts';
import { describeError } from '../../api/client.ts';
import { Button } from '../ui/primitives.tsx';
import { DiffView } from '../ui/DiffView.tsx';

export function ApprovalBar({
  approvals,
  onDecide,
}: {
  readonly approvals: readonly ApprovalRequest[];
  readonly onDecide: (approvalId: string, decision: 'approve' | 'deny') => Promise<void>;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = approvals[0] ?? null;
  const waitingMs = useElapsedMs(current?.createdAt ?? null, current !== null);

  if (!current) return null;
  const info = describeToolCall(current.toolName, current.input);
  const hasPreview = info.previewKind !== 'none' && Boolean(info.contentPreview);

  const act = async (decision: 'approve' | 'deny') => {
    setBusyId(current.approvalId);
    setError(null);
    try {
      await onDecide(current.approvalId, decision);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      data-approval-bar
      data-approval-id={current.approvalId}
      className="mx-auto w-full max-w-[800px] mb-2.5 rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-md)] overflow-hidden hh-animate-in"
    >
      <div className="flex">
        {/* Quiet 2px Amber Detent Edge */}
        <div className="w-[2px] shrink-0 bg-[var(--hh-warn)]" />
        <div className="flex-1 min-w-0 px-4 py-3 space-y-2.5">
          {/* Plain Human-Readable Decision Prompt */}
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[13px] font-semibold text-[var(--hh-text-primary)] shrink-0">
                允许{info.verb}
              </span>
              {info.target && (
                <span className="font-mono text-[12px] text-[var(--hh-text-secondary)] truncate">
                  {info.target}
                </span>
              )}
              {approvals.length > 1 && (
                <span className="text-[11px] text-[var(--hh-text-tertiary)] shrink-0">
                  +{approvals.length - 1} 项待审
                </span>
              )}
            </div>
            {hasPreview && (
              <button
                type="button"
                onClick={() => setShowRaw(v => !v)}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer shrink-0"
              >
                <Code2 className="w-3 h-3" />
                <span>{showRaw ? '可读预览' : '原始参数'}</span>
              </button>
            )}
          </div>

          {/* Readable Content / Diff / Command Preview */}
          {!showRaw && hasPreview ? (
            info.previewKind === 'patch' ? (
              <div data-approval-input className="rounded-[6px] border border-[var(--hh-border)] overflow-hidden">
                <DiffView diff={info.contentPreview!} maxHeight="max-h-44" />
              </div>
            ) : (
              <pre
                data-approval-input
                className="m-0 px-3 py-2.5 rounded-[6px] border border-[var(--hh-border)] bg-[var(--hh-code-bg)] max-h-44 overflow-auto text-[12px] leading-relaxed font-mono text-[var(--hh-text-primary)] whitespace-pre-wrap break-words"
              >
                {info.previewKind === 'terminal' && <span className="text-[var(--hh-text-tertiary)] select-none">$ </span>}
                {info.contentPreview}
              </pre>
            )
          ) : (
            <pre
              data-approval-input
              className="m-0 px-3 py-2.5 rounded-[6px] border border-[var(--hh-border)] bg-[var(--hh-code-bg)] max-h-40 overflow-auto text-[12px] leading-relaxed font-mono text-[var(--hh-text-secondary)] whitespace-pre-wrap break-all"
            >
              {prettyJson(current.input)}
            </pre>
          )}

          {error && (
            <div role="alert" className="text-[12px] text-[var(--hh-err)]">
              {error}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-0.5">
            <span
              data-approval-elapsed
              className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums"
            >
              {waitingMs !== null && waitingMs >= 3000 ? `等待确认 · ${formatElapsed(waitingMs)}` : '等待确认'}
            </span>
            <div className="flex items-center gap-2">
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
              <Button
                size="xs"
                variant="primary"
                data-approval-approve
                disabled={busyId !== null}
                onClick={() => { void act('approve'); }}
              >
                <Check className="w-3.5 h-3.5" />
                {busyId === current.approvalId ? '提交中…' : '允许一次'}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
