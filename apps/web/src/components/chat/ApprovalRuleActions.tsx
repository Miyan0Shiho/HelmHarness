import { useEffect, useState } from 'react';
import { CheckCheck, ShieldCheck } from 'lucide-react';
import type { getApprovalRuleScope } from '@helmharness/contracts';
import type { ApprovalRequest } from '../../api/types.ts';
import { Button, ModalDialog } from '../ui/primitives.tsx';

type Grant = 'approve_session' | 'approve_rule';

export function ApprovalRuleActions({ approval, disabled, onGrant }: {
  readonly approval: ApprovalRequest;
  readonly disabled: boolean;
  readonly onGrant: (decision: Grant) => void;
}) {
  const [pending, setPending] = useState<Grant | null>(null);
  const [resolveScope, setResolveScope] = useState<typeof getApprovalRuleScope | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  // Keep the contract validators out of the initial chat bundle. An unavailable
  // preview can never fall back to an unrestricted grant.
  useEffect(() => {
    let active = true;
    void import('@helmharness/contracts')
      .then(({ getApprovalRuleScope }) => { if (active) setResolveScope(() => getApprovalRuleScope); })
      .catch(() => { if (active) setUnavailable(true); });
    return () => { active = false; };
  }, []);

  const scope = resolveScope?.(approval.toolName, approval.input);
  if (unavailable || scope?.kind === 'unsupported') {
    return (
      <span data-approval-once-only className="text-[11.5px] text-[var(--hh-text-secondary)]">
        {unavailable ? '无法核对范围，仅可单次审批' : '此请求需要逐次审批'}
      </span>
    );
  }
  if (!scope) return null;

  const persistent = pending === 'approve_rule';
  return (
    <>
      <Button
        size="xs" variant="outline" data-approval-approve-session
        disabled={disabled} onClick={() => setPending('approve_session')}
        title="查看本会话内自动允许的范围"
      >
        <CheckCheck className="w-3.5 h-3.5 hidden md:inline" />
        本会话允许…
      </Button>
      <Button
        size="xs" variant="ghost" data-approval-approve-rule
        disabled={disabled} onClick={() => setPending('approve_rule')}
        title="查看跨会话生效的长期授权范围"
      >
        <ShieldCheck className="w-3.5 h-3.5 hidden md:inline" />
        跨会话允许…
      </Button>
      <ModalDialog
        open={pending !== null}
        onOpenChange={open => { if (!open) setPending(null); }}
        title={persistent ? '保存跨会话的允许规则？' : '允许本会话中的后续调用？'}
        description={persistent
          ? '确认后将允许当前请求。规则会应用于所有会话和工作区，服务重启后仍生效。'
          : '确认后将允许当前请求。规则只在本会话生效，服务重启后失效。'}
        footer={(
          <>
            <Button variant="ghost" data-approval-rule-cancel onClick={() => setPending(null)}>返回</Button>
            <Button
              variant={persistent ? 'danger' : 'primary'}
              data-approval-rule-confirm
              disabled={disabled}
              onKeyDown={event => {
                if ((event.key === 'Enter' || event.key === ' ')
                  && (event.repeat || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing)) event.preventDefault();
              }}
              onClick={() => {
                if (pending === null || disabled) return;
                setPending(null);
                onGrant(pending);
              }}
            >
              {persistent ? '允许并保存跨会话规则' : '仅本会话允许'}
            </Button>
          </>
        )}
      >
        <div data-approval-rule-scope={scope.kind} className="space-y-2.5 text-[13px] leading-relaxed break-words">
          <p className="m-0">匹配规则的 <code className="font-mono font-semibold">{approval.toolName}</code> 调用将自动获准。</p>
          {scope.kind === 'tool' ? (
            <p className="m-0 text-[var(--hh-warn)]">
              授权覆盖整个工具。后续调用可以使用其他文件、目标和参数。
            </p>
          ) : (
            <>
              <pre dir="auto" className="m-0 p-2.5 rounded-[6px] bg-[var(--hh-bg-muted)] font-mono whitespace-pre-wrap break-all">{scope.pattern}</pre>
              <p className="m-0 text-[var(--hh-warn)]">
                {scope.kind === 'command'
                  ? '按完整命令词匹配上面的前缀。后续参数可以不同，复合命令需单独审批。'
                  : '仅匹配上面的目标，其余参数可以不同。'}
              </p>
            </>
          )}
        </div>
      </ModalDialog>
    </>
  );
}
