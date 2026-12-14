import { useState } from 'react';
import { ShieldAlert, ChevronDown, ChevronRight, Check, X } from 'lucide-react';
import type { ApprovalRequest } from '../../api/types.ts';
import { friendlyToolName, prettyJson, summarizeToolInput } from '../../lib/format.ts';
import { describeError } from '../../api/client.ts';
import { Button, Badge } from '../ui/primitives.tsx';

export function ApprovalBar({
  approvals,
  onDecide,
}: {
  readonly approvals: readonly ApprovalRequest[];
  readonly onDecide: (approvalId: string, decision: 'approve' | 'deny') => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (approvals.length === 0) return null;
  const current = approvals[0]!;
  const target = summarizeToolInput(current.toolName, current.input);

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
      className="mx-auto w-full max-w-[820px] mb-2.5 rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-md)] overflow-hidden hh-animate-in"
    >
      <div className="flex">
        {/* Precision 3px Amber Accent Rail */}
        <div className="w-[3px] shrink-0 bg-[var(--hh-warn)]" />
        <div className="flex-1 min-w-0 px-3.5 py-3 space-y-2">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 min-w-0">
              <ShieldAlert className="w-3.5 h-3.5 text-[var(--hh-warn)] shrink-0" />
              <span className="text-[13px] font-semibold text-[var(--hh-text-primary)]">
                等待授权
              </span>
              <Badge tone="warn">{friendlyToolName(current.toolName)}</Badge>
              <span className="font-mono text-[11.5px] text-[var(--hh-text-tertiary)] truncate">
                {current.toolName}
              </span>
              {approvals.length > 1 && (
                <span className="text-[11px] text-[var(--hh-text-tertiary)]">+{approvals.length - 1} 待审</span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setExpanded(v => !v)}
              className="inline-flex items-center gap-1 text-xs text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer"
            >
              {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              <span>{expanded ? '收起参数' : '参数'}</span>
            </button>
          </div>

          {target && (
            <div className="px-2.5 py-1.5 rounded-[6px] bg-[var(--hh-warn-bg)] font-mono text-xs text-[var(--hh-text-primary)] break-all">
              {target}
            </div>
          )}

          {expanded && (
            <pre
              data-approval-input
              className="m-0 p-2.5 rounded-[6px] bg-[var(--hh-code-bg)] max-h-40 overflow-auto text-[11.5px] font-mono text-[var(--hh-text-primary)] whitespace-pre-wrap break-all"
            >
              {prettyJson(current.input)}
            </pre>
          )}

          {error && (
            <div role="alert" className="text-xs text-[var(--hh-err)]">
              {error}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-0.5 flex-wrap">
            <span className="text-[11.5px] text-[var(--hh-text-tertiary)]">
              审批仅针对本次调用；离开或刷新页面不会自动放行。
            </span>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                data-approval-deny
                disabled={busyId !== null}
                onClick={() => { void act('deny'); }}
              >
                <X className="w-3.5 h-3.5" />
                拒绝
              </Button>
              <Button
                size="sm"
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
