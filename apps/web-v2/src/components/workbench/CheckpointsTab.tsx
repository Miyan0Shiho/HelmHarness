import { useCallback, useEffect, useState } from 'react';
import { History, RotateCcw, AlertTriangle, RefreshCw, ChevronDown, ChevronRight } from 'lucide-react';
import { fetchCheckpoints, restoreCheckpoint } from '../../api/endpoints.ts';
import { ApiError, describeError } from '../../api/client.ts';
import type { StageCheckpointView } from '../../api/types.ts';
import { formatDateTime } from '../../lib/format.ts';
import { Badge, Button } from '../ui/primitives.tsx';

export function CheckpointsTab({
  sessionId,
  revision,
}: {
  readonly sessionId: string;
  readonly revision: number;
}) {
  const [stages, setStages] = useState<StageCheckpointView[]>([]);
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<readonly { readonly relPath: string; readonly reason: string }[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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
    setNotice(null);
    setConflicts(null);
    void load(abort.signal);
    return () => abort.abort();
  }, [sessionId, revision, load]);

  const doRestore = async (checkpointId: string, scope: 'stage' | 'file', path?: string) => {
    setBusy(true);
    setError(null);
    setConflicts(null);
    setNotice(null);
    try {
      const res = await restoreCheckpoint(
        sessionId,
        checkpointId,
        scope === 'file' ? { scope: 'file', path: path! } : { scope: 'stage' },
      );
      setNotice(`已恢复 ${res.restored.length} 个文件：${res.restored.join(', ')}`);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.conflicts?.length) {
        setConflicts(err.conflicts);
      }
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto p-3 space-y-3" data-checkpoints-tab>
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-[var(--hh-text-secondary)]">
          文件恢复点 ({stages.length})
        </span>
        <button
          type="button"
          onClick={() => { void load(); }}
          title="刷新恢复点"
          className="p-1.5 rounded-md text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      <p className="m-0 text-[11.5px] text-[var(--hh-text-tertiary)]">
        每次文件写入前自动保存磁盘原始字节，保护未提交修改；若检测到外部并发编辑将返回 409 冲突并拒绝静默覆盖。
      </p>

      {notice && (
        <div role="status" className="p-2.5 rounded-lg border border-[var(--hh-ok-border)] bg-[var(--hh-ok-bg)] text-xs text-[var(--hh-ok)]">
          {notice}
        </div>
      )}

      {error && (
        <div role="alert" className="p-2.5 rounded-lg border border-[var(--hh-err-border)] bg-[var(--hh-err-bg)] text-xs text-[var(--hh-err)] space-y-1.5">
          <div>{error}</div>
          {conflicts && conflicts.length > 0 && (
            <ul className="m-0 pl-4 space-y-0.5 font-mono text-[11px]">
              {conflicts.map((c, i) => (
                <li key={i}>{c.relPath} — {c.reason}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {stages.length === 0 ? (
        <div className="py-10 text-center space-y-2">
          <History className="w-7 h-7 text-[var(--hh-text-tertiary)] mx-auto opacity-55" />
          <div className="text-xs text-[var(--hh-text-tertiary)]">
            当前会话尚未产生可恢复的文件变更快照。
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          {stages.map(stage => (
            <div
              key={stage.checkpointId}
              data-checkpoint-stage={stage.checkpointId}
              className="p-3 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] space-y-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--hh-text-primary)] tabular-nums">
                    {formatDateTime(stage.createdAt)}
                  </div>
                  <div className="text-[11px] font-mono text-[var(--hh-text-tertiary)] truncate">
                    run {stage.runId.slice(0, 12)} · {stage.files.length} 个文件
                  </div>
                </div>
                {stage.files.length > 0 && (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => { void doRestore(stage.checkpointId, 'stage'); }}
                  >
                    <RotateCcw className="w-3 h-3" />
                    恢复整轮
                  </Button>
                )}
              </div>

              {stage.files.length > 0 && (
                <div className="space-y-1.5">
                  {stage.files.map(file => {
                    const diffOpen = Boolean(expandedDiffs[file.entryId]);
                    return (
                      <div key={file.entryId} className="rounded-lg border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)]/50 p-2 space-y-1.5">
                        <div className="flex items-center justify-between gap-1.5">
                          <button
                            type="button"
                            onClick={() => setExpandedDiffs(prev => ({ ...prev, [file.entryId]: !diffOpen }))}
                            className="flex items-center gap-1 min-w-0 text-left text-xs font-mono text-[var(--hh-text-primary)] cursor-pointer"
                          >
                            {diffOpen ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />}
                            <span className="truncate">{file.relPath}</span>
                          </button>
                          <div className="flex items-center gap-1 shrink-0">
                            {file.externallyModified && <Badge tone="warn">外部已改</Badge>}
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => { void doRestore(stage.checkpointId, 'file', file.relPath); }}
                            >
                              恢复
                            </Button>
                          </div>
                        </div>
                        {diffOpen && file.diffPreview && (
                          <pre className="m-0 p-2 rounded bg-[var(--hh-code-bg)] border border-[var(--hh-border)] max-h-40 overflow-auto text-[11px] font-mono whitespace-pre-wrap break-all">
                            {file.diffPreview}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {stage.nonRecoverableOps.length > 0 && (
                <div className="p-2 rounded-lg border border-[var(--hh-warn-border)] bg-[var(--hh-warn-bg)] text-[11.5px] text-[var(--hh-warn)] space-y-1">
                  <div className="flex items-center gap-1.5 font-medium">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>不可恢复的外部副作用 ({stage.nonRecoverableOps.length})</span>
                  </div>
                  {stage.nonRecoverableOps.map(op => (
                    <div key={op.opId} className="font-mono text-[11px] opacity-90 truncate">
                      {op.toolName}: {op.summary}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
