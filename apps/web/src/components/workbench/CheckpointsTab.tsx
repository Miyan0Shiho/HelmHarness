import { useCallback, useEffect, useRef, useState } from 'react';
import { RotateCcw, AlertTriangle, RefreshCw, ChevronDown, ChevronRight } from 'lucide-react';
import { describeError } from '../../api/client.ts';
import { beginRestore, STALE_RESTORE, type RestoreIntent } from '../../stores/checkpoint-restore.ts';
import { useSessionsStore, watchSelection } from '../../stores/sessions-store.ts';
import { toast } from '../../stores/toast-store.ts';
import { formatDateTime } from '../../lib/format.ts';
import { Badge, Button } from '../ui/primitives.tsx';
import { DiffView } from '../ui/DiffView.tsx';
import { CheckpointRestoreDialog } from '../CheckpointRestoreDialog.tsx';

export function CheckpointsTab({
  sessionId,
  active,
}: {
  readonly sessionId: string;
  readonly active: boolean;
}) {
  const refresh = useSessionsStore(s => s.refreshCheckpoints);
  const stages = useSessionsStore(s => s.sessionCheckpoints);
  const running = useSessionsStore(s => s.activity.kind !== 'idle');
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState<RestoreIntent | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const revision = useRef(0);

  const load = useCallback(async () => {
    const current = watchSelection(sessionId);
    const request = ++revision.current;
    if (!current()) return;
    setLoading(true);
    setError(null);
    try {
      await refresh('view');
    } catch (err) {
      if (current() && request === revision.current) setError(describeError(err));
    } finally {
      if (current() && request === revision.current) setLoading(false);
    }
  }, [sessionId, refresh]);

  useEffect(() => {
    if (active) void load();
    return () => { revision.current++; };
  }, [active, load]);

  const busy = running || loading || !!error;
  const open = (target: RestoreIntent['target']) => {
    const intent = beginRestore(sessionId, target);
    if (intent) setPending(intent);
    else toast.error(STALE_RESTORE);
  };

  return (
    <div className="h-full overflow-y-auto" data-checkpoints-tab>
      <div className="px-4 py-3 border-b border-[var(--hh-border)] flex items-center justify-between">
        <span className="text-[12px] font-medium text-[var(--hh-text-secondary)]">
          文件快照 · {stages.length}
        </span>
        <button
          type="button"
          onClick={() => { void load(); }}
          disabled={loading}
          title="刷新"
          className="p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      {error && (
        <div role="alert" className="px-4 py-2.5 bg-[var(--hh-err-bg)] text-[12px] text-[var(--hh-err)]">
          恢复点刷新失败，请重试。{error}
        </div>
      )}
      {loading && <div role="status" className="px-4 py-2 text-[12px] text-[var(--hh-text-tertiary)]">正在更新恢复点…</div>}
      {stages.length === 0 ? !loading && !error && (
        <div className="px-4 py-12 text-center text-[12px] text-[var(--hh-text-tertiary)]">
          文件修改前会自动生成快照，可随时恢复
        </div>
      ) : (
        <div className="divide-y divide-[var(--hh-border)]">
          {stages.map(stage => (
            <div key={stage.checkpointId} data-checkpoint-stage={stage.checkpointId} className="px-4 py-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--hh-text-primary)] tabular-nums">
                    {formatDateTime(stage.createdAt)}
                  </div>
                  <div className="text-[11px] text-[var(--hh-text-tertiary)]">
                    变更 {stage.files.length} 个文件
                  </div>
                </div>
                {stage.files.length > 0 && (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    title="恢复该轮及之后各轮的文件"
                    onClick={() => open({ checkpointId: stage.checkpointId, runId: stage.runId, scope: 'stage' })}
                  >
                    <RotateCcw className="w-3 h-3" /> 恢复整轮及之后
                  </Button>
                )}
              </div>

              {stage.files.length > 0 && (
                <div className="space-y-1">
                  {stage.files.map(file => {
                    const diffOpen = Boolean(expandedDiffs[file.entryId]);
                    return (
                      <div key={file.entryId} className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2 py-1">
                          <button
                            type="button"
                            onClick={() => setExpandedDiffs(prev => ({ ...prev, [file.entryId]: !diffOpen }))}
                            className="flex items-center gap-1.5 min-w-0 text-left text-[12px] font-mono text-[var(--hh-text-primary)] hover:text-[var(--hh-text-secondary)] cursor-pointer"
                          >
                            {diffOpen ? <ChevronDown className="w-3 h-3 shrink-0 text-[var(--hh-text-tertiary)]" /> : <ChevronRight className="w-3 h-3 shrink-0 text-[var(--hh-text-tertiary)]" />}
                            <span className="truncate">{file.relPath}</span>
                          </button>
                          <div className="flex items-center gap-2 shrink-0">
                            {file.externallyModified && <Badge tone="warn">外部已改</Badge>}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => open({
                                checkpointId: stage.checkpointId, runId: stage.runId, scope: 'file', path: file.relPath,
                              })}
                              className="text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] disabled:opacity-40 cursor-pointer"
                            >
                              恢复
                            </button>
                          </div>
                        </div>
                        {diffOpen && file.diffPreview && (
                          <div className="ml-4 rounded-[6px] border border-[var(--hh-border)] overflow-hidden">
                            <DiffView diff={file.diffPreview} maxHeight="max-h-48" />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {stage.nonRecoverableOps.length > 0 && (
                <div className="pl-2.5 border-l-2 border-[var(--hh-warn)] text-[12px] text-[var(--hh-warn)] space-y-0.5">
                  <div className="flex items-center gap-1.5 font-medium">
                    <AlertTriangle className="w-3 h-3 shrink-0" />
                    <span>包含不可回滚操作（{stage.nonRecoverableOps.length}）</span>
                  </div>
                  {stage.nonRecoverableOps.map(op => (
                    <div key={op.opId} className="font-mono text-[11px] opacity-85 truncate">
                      {op.summary}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {pending && pending.sessionId === sessionId && (
        <CheckpointRestoreDialog intent={pending} close={() => setPending(null)} />
      )}
    </div>
  );
}
