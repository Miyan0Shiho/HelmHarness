import { useEffect, useState } from 'react';
import type { PermissionRule } from '../../api/types.ts';
import { describeError } from '../../api/client.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { Button, ModalDialog } from '../ui/primitives.tsx';

export function PermissionRulesDialog({ sessionId, onClose }: {
  readonly sessionId: string;
  readonly onClose: () => void;
}) {
  const policy = useSessionsStore(s => s.sessionPermissions);
  const refresh = useSessionsStore(s => s.refreshPermissions);
  const remove = useSessionsStore(s => s.removePermissionRule);
  const [selected, setSelected] = useState<PermissionRule | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setSelected(null);
    void refresh(true)
      .catch(err => { if (active) setError(describeError(err)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [sessionId, revision, refresh]);

  const revoke = async () => {
    if (!selected || saving) return;
    setSaving(true);
    try {
      await remove(sessionId, selected);
      setSelected(null);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setSaving(false);
    }
  };

  const rules = policy ? [...policy.sessionRules, ...policy.persistentRules] : [];
  return (
    <ModalDialog
      open
      title="工具权限规则"
      description="撤销只影响后续调用。已执行的操作、当前权限模式和其他规则保持不变。"
      onOpenChange={open => { if (!open) onClose(); }}
      footer={(
        <>
          <Button variant="ghost" disabled={loading || saving} onClick={() => setRevision(n => n + 1)}>刷新</Button>
          <Button variant="secondary" onClick={onClose} data-permission-rules-close>完成</Button>
        </>
      )}
    >
      {loading ? (
        <p className="text-[13px] text-[var(--hh-text-tertiary)]">正在读取权限规则…</p>
      ) : error || !policy ? (
        <p role="alert" className="text-[13px] text-[var(--hh-err)]">{error ?? '暂时无法读取规则，请刷新。'}</p>
      ) : rules.length === 0 ? (
        <p className="text-[13px] text-[var(--hh-text-secondary)]" data-permission-rules-empty>没有单独配置的规则。</p>
      ) : (
        <ul className="list-none m-0 p-0 divide-y divide-[var(--hh-border)] text-[13px]">
          {rules.map(rule => (
            <li key={rule.id} data-permission-rule={rule.id} className="py-2.5 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <code className="font-mono break-all">{rule.tool}</code>
                <span className="shrink-0 text-[12px] text-[var(--hh-text-secondary)]">
                  {rule.scope === 'persistent' ? '所有会话 · 长期有效' : '仅本会话'} · {rule.effect === 'allow' ? '允许' : '拒绝'}
                </span>
              </div>
              <div className="font-mono whitespace-pre-wrap break-all text-[12px] text-[var(--hh-text-secondary)]">
                {rule.pattern ?? '整个工具'}
              </div>
              {rule.note && <p className="break-words text-[12px] text-[var(--hh-text-tertiary)]">{rule.note}</p>}
              {rule.effect === 'allow' && (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {selected?.id === rule.id ? (
                    <>
                      <Button variant="ghost" size="xs" disabled={saving} onClick={() => setSelected(null)}>取消</Button>
                      <Button variant="danger" size="xs" disabled={saving} data-permission-rule-confirm
                        onClick={() => { void revoke(); }}>
                        {rule.scope === 'persistent' ? '确认撤销所有会话中的此项授权' : '确认撤销本会话授权'}
                      </Button>
                    </>
                  ) : (
                    <Button variant="outline" size="xs" disabled={saving} data-permission-rule-revoke
                      onClick={() => setSelected(rule)}>撤销</Button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </ModalDialog>
  );
}
