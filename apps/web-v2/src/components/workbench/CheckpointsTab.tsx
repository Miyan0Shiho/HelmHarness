import { useCallback, useEffect, useState } from 'react';
import { RotateCcw, AlertTriangle, RefreshCw, ChevronDown, ChevronRight } from 'lucide-react';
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
    setNotice(null); setConflicts(null);
    void load(abort.signal);
    return () => abort.abort();
  }, [sessionId, revision, load]);

  const doRestore = async (checkpointId: string, scope: 'stage' | 'file', path?: string) => {
    setBusy(true); setError(null); setConflicts(null); setNotice(null);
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
    <div className="h-full overflow-y-auto" data-checkpoints-tab>
      <div className="px-4 py-2.5 border-b border-[var(--hh-border)] flex items-center justify-between">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--hh-text-tertiary)]">
          文件快照 ({stages.length})
        </span>
        <button
          type="button"
          onClick={() => { void load(); }}
          title="刷新恢复点"
          className="p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      <p className="px-4 py-2.5 m-0 text-[11.5px] text-[var(--hh-text-tertiary)] border-b border-[var(--hh-border)]">
        写前落盘原始字节，保护未提交修改；若磁盘被外部并发编辑将返回 409 冲突并拒绝静默覆盖。
      </p>

      {notice && (
        <div role="status" className="px-4 py-2.5 border-b border-[var(--hh-border)] bg-[var(--hh-ok-bg)] text-xs text-[var(--hh-ok)]">
          {notice}
        </div>
      )}

      {error && (
        <div role="alert" className="px-4 py-2.5 border-b border-[var(--hh-border)] bg-[var(--hh-err-bg)] text-xs text-[var(--hh-err)] space-y-1">
          <div className="font-medium">{error}</div>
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
        <div className="px-4 py-10 text-center text-xs text-[var(--hh-text-tertiary)]">
          当前会话尚未产生可恢复的文件变更快照。
        </div>
      ) : (
        <div className="divide-y divide-[var(--hh-border)]">
          {stages.map(stage => (
            <div key={stage.checkpointId} data-checkpoint-stage={stage.checkpointId} className="px-4 py-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--hh-text-primary)] tabular-nums">
                    {formatDateTime(stage.createdAt)}
                  </div>
                  <div className="text-[11px] font-mono text-[var(--hh-text-tertiary)] truncate">
                    {stage.runId.slice(0, 12)} · {stage.files.length} 个文件
                  </div>
                </div>
                {stage.files.length > 0 && (
                  <Button size="xs" variant="ghost" disabled={busy} onClick={() => { void doRestore(stage.checkpointId, 'stage'); }}>
                    <RotateCcw className="w-3 h-3" /> 恢复整轮
                  </Button>
                )}
              </div>

              {stage.files.length > 0 && (
                <div className="space-y-1">
                  {stage.files.map(file => {
                    const diffOpen = Boolean(expandedDiffs[file.entryId]);
                    return (
                      <div key={file.entryId} className="space-y-1">
                        <div className="flex items-center justify-between gap-2 py-1">
                          <button
                            type="button"
                            onClick={() => setExpandedDiffs(prev => ({ ...prev, [file.entryId]: !diffOpen }))}
                            className="flex items-center gap-1.5 min-w-0 text-left text-xs font-mono text-[var(--hh-text-primary)] hover:text-[var(--hh-accent)] cursor-pointer"
                          >
                            {diffOpen ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />}
                            <span className="truncate">{file.relPath}</span>
                          </button>
                          <div className="flex items-center gap-2 shrink-0">
                            {file.externallyModified && <Badge tone="warn">外部已改</Badge>}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => { void doRestore(stage.checkpointId, 'file', file.relPath); }}
                              className="text-xs text-[var(--hh-accent)] hover:underline disabled:opacity-40 cursor-pointer"
                            >
                              恢复
                            </button>
                          </div>
                        </div>
                        {diffOpen && file.diffPreview && (
                          <pre className="m-0 ml-4 p-2.5 rounded-[6px] bg-[var(--hh-code-bg)] max-h-40 overflow-auto text-[11px] font-mono whitespace-pre-wrap break-all">
                            {file.diffPreview}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {stage.nonRecoverableOps.length > 0 && (
                <div className="pl-2.5 border-l-2 border-[var(--hh-warn)] text-[11.5px] text-[var(--hh-warn)] space-y-0.5">
                  <div className="flex items-center gap-1.5 font-medium">
                    <AlertTriangle className="w-3 h-3 shrink-0" />
                    <span>不可恢复副作用 ({stage.nonRecoverableOps.length})</span>
                  </div>
                  {stage.nonRecoverableOps.map(op => (
                    <div key={op.opId} className="font-mono text-[11px] opacity-85 truncate">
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
