import { useCallback, useEffect, useState } from 'react';
import { RotateCcw, AlertTriangle, RefreshCw, ChevronDown, ChevronRight } from 'lucide-react';
import { fetchCheckpoints, restoreCheckpoint } from '../../api/endpoints.ts';
import { ApiError, describeError } from '../../api/client.ts';
import type { StageCheckpointView } from '../../api/types.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { toast } from '../../stores/toast-store.ts';
import { formatDateTime } from '../../lib/format.ts';
import { Badge, Button, ModalDialog } from '../ui/primitives.tsx';
import { DiffView } from '../ui/DiffView.tsx';

interface PendingRestore {
  readonly checkpointId: string;
  readonly scope: 'stage' | 'file';
  readonly path?: string;
  readonly filePaths: readonly string[];
}

export function CheckpointsTab({
  sessionId,
  revision,
}: {
  readonly sessionId: string;
  readonly revision: number;
}) {
  const refreshStoreCheckpoints = useSessionsStore(s => s.refreshCheckpoints);
  const [stages, setStages] = useState<StageCheckpointView[]>([]);
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>({});
  const [confirmRestore, setConfirmRestore] = useState<PendingRestore | null>(null);
  const [conflictTarget, setConflictTarget] = useState<PendingRestore | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<readonly { readonly relPath: string; readonly reason: string }[] | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetchCheckpoints(sessionId, signal);
      setStages(res.checkpoints);
      setError(null);
    } catch (err) {
      if (signal?.aborted) return;
      setError(describeError(err));
    }
  }, [sessionId]);

  useEffect(() => {
    const abort = new AbortController();
    setConflicts(null);
    setConfirmRestore(null);
    void load(abort.signal);
    return () => abort.abort();
  }, [sessionId, revision, load]);

  const executeRestore = async (target: PendingRestore, force = false) => {
    setBusy(true); setError(null); setConflicts(null); setConflictTarget(null);
    try {
      const res = await restoreCheckpoint(
        sessionId,
        target.checkpointId,
        target.scope === 'file' ? { scope: 'file', path: target.path!, force } : { scope: 'stage', force },
      );
      setConfirmRestore(null);
      toast.success(`已恢复 ${res.restored.length} 个文件`);
      await Promise.all([load(), refreshStoreCheckpoints()]);
    } catch (err) {
      setConfirmRestore(null);
      if (err instanceof ApiError && err.status === 409 && err.conflicts?.length) {
        setConflicts(err.conflicts);
        setConflictTarget(target);
      }
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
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
          title="刷新"
          className="p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      {error && (
        <div role="alert" className="px-4 py-2.5 border-b border-[var(--hh-border)] bg-[var(--hh-err-bg)] text-[12px] text-[var(--hh-err)] space-y-1">
          <div className="font-medium">{error}</div>
          {conflicts && conflicts.length > 0 && (
            <div className="space-y-2 pt-1">
              <ul className="m-0 pl-4 space-y-0.5 font-mono text-[11px]">
                {conflicts.map((c, i) => (
                  <li key={i}>{c.relPath} — {c.reason}</li>
                ))}
              </ul>
              {conflictTarget && (
                <Button
                  size="xs"
                  variant="danger"
                  disabled={busy}
                  data-checkpoint-force-restore
                  onClick={() => { void executeRestore(conflictTarget, true); }}
                >
                  {busy ? '恢复中…' : '强制覆盖恢复'}
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {stages.length === 0 ? (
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
                    onClick={() =>
                      setConfirmRestore({
                        checkpointId: stage.checkpointId,
                        scope: 'stage',
                        filePaths: stage.files.map(f => f.relPath),
                      })
                    }
                  >
                    <RotateCcw className="w-3 h-3" /> 恢复整轮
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
                              onClick={() =>
                                setConfirmRestore({
                                  checkpointId: stage.checkpointId,
                                  scope: 'file',
                                  path: file.relPath,
                                  filePaths: [file.relPath],
                                })
                              }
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

      {/* Restore Confirmation Dialog */}
      <ModalDialog
        open={confirmRestore !== null}
        onOpenChange={open => { if (!open) setConfirmRestore(null); }}
        title={confirmRestore?.scope === 'stage' ? '恢复整轮文件快照？' : '恢复该文件快照？'}
        description="将工作区中的以下文件还原为本次修改前的状态。"
        maxWidth="max-w-md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmRestore(null)}>取消</Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => { if (confirmRestore) void executeRestore(confirmRestore); }}
            >
              {busy ? '恢复中…' : '确认恢复'}
            </Button>
          </>
        }
      >
        {confirmRestore && (
          <ul className="m-0 pl-4 space-y-1 text-[12px] font-mono text-[var(--hh-text-primary)]">
            {confirmRestore.filePaths.map(p => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
      </ModalDialog>
    </div>
  );
}
