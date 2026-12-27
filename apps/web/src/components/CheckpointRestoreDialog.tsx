import { useEffect, useRef, useState } from 'react';
import { ApiError, describeError } from '../api/client.ts';
import {
  reviewRestore, STALE_RESTORE, submitRestore, type RestoreIntent, type ReviewedRestore,
} from '../stores/checkpoint-restore.ts';
import { useSessionsStore } from '../stores/sessions-store.ts';
import { toast } from '../stores/toast-store.ts';
import { useUiStore } from '../stores/ui-store.ts';
import { Badge, Button, ModalDialog } from './ui/primitives.tsx';

export function CheckpointRestoreDialog({
  intent, close,
}: {
  readonly intent: RestoreIntent;
  readonly close: () => void;
}) {
  const current = useSessionsStore(intent.current);
  const [preview, setPreview] = useState<ReviewedRestore | null>(null);
  const [rewind, setRewind] = useState(false);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<readonly string[]>([]);
  const [override, setOverride] = useState(false);
  const inline = !!intent.turn;
  const stage = intent.target.scope === 'stage';
  const force = conflicts.length > 0;

  useEffect(() => {
    const abort = new AbortController();
    void reviewRestore(intent, abort.signal).then(setPreview, err => {
      if (!abort.signal.aborted) setError(describeError(err));
    });
    return () => abort.abort();
  }, [intent]);

  const execute = async () => {
    if (sending.current || !preview || !intent.current() || (force && !override)) return;
    sending.current = true;
    setBusy(true);
    try {
      const result = await submitRestore(preview, { force, rewind });
      close();
      if (result && (intent.selected() || result.rewoundSession?.sessionId === useSessionsStore.getState().activeSessionId)) {
        const suffix = result.rewoundSession ? '，已创建回退分支' : '';
        toast.success(`已恢复 ${result.restored.length} 个文件${suffix}`);
      }
    } catch (err) {
      if (!intent.current()) return;
      setOverride(false);
      if (!force && err instanceof ApiError && err.code === 'CHECKPOINT_CONFLICT' && err.conflicts?.length) {
        setConflicts(err.conflicts.map(file => file.relPath));
      } else {
        // A changed preview, path failure or unknown POST outcome must not
        // leave a force or blind retry action behind.
        setConflicts([]);
        setError(describeError(err));
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const openDetails = (path?: string) => {
    if (sending.current || !intent.selected()) return;
    close();
    const ui = useUiStore.getState();
    if (path) ui.openWorkspaceFile(intent.sessionId, path);
    else ui.openWorkbenchTab(intent.sessionId, 'checkpoints');
  };

  const warning = current ? error : STALE_RESTORE;
  const title = inline ? '回退本轮及之后各轮的文件修改？'
    : stage ? '恢复该轮及之后各轮的文件？' : '恢复这个文件？';
  return (
    <ModalDialog
      open
      onOpenChange={open => { if (!open && !sending.current) close(); }}
      title={title}
      description={stage
        ? '每个文件将恢复为它在所选范围内第一次修改前的状态。'
        : '只恢复下面这个文件，其他文件保持不变。'}
      maxWidth="max-w-lg"
      footer={(
        <div className="flex flex-wrap gap-2 items-center justify-end w-full">
          {inline && (
            <Button className="mr-auto" variant="ghost" disabled={busy} onClick={() => openDetails()}>
              查看 Diff 详情
            </Button>
          )}
          <Button variant="ghost" disabled={busy} onClick={close}>取消</Button>
          {!warning && preview && (
            <Button
              key={force ? 'override' : 'confirm'}
              variant={force ? 'danger' : 'primary'}
              disabled={busy || (force && !override)}
              data-confirm-rewind={inline && !force ? '' : undefined}
              data-confirm-rewind-force={inline && force ? '' : undefined}
              data-checkpoint-force-restore={!inline && force ? '' : undefined}
              onClick={() => { void execute(); }}
            >
              {busy ? '恢复中…' : force ? '强制覆盖恢复' : inline ? '确认回退' : '确认恢复'}
            </Button>
          )}
        </div>
      )}
    >
      <div className="space-y-3 text-[12px] text-[var(--hh-text-secondary)]">
        {!preview && !warning && <div role="status">正在核对文件范围…</div>}
        {warning && <div data-restore-error role="alert" className="text-[var(--hh-err)]">{warning}</div>}
        {preview && (
          <div data-restore-preview data-turn-rewind-modal={inline ? '' : undefined} className="space-y-3">
            {stage && (
              <div className="font-medium text-[var(--hh-text-primary)]">
                所选恢复点及后续 {preview.stageCount - 1} 个恢复点，共影响 {preview.files.length} 个文件
              </div>
            )}
            <div className="rounded-[8px] border border-[var(--hh-border)] divide-y divide-[var(--hh-border)]">
              {preview.files.map(file => (
                <div key={file.relPath} className="flex flex-wrap items-center gap-2 px-3 py-2">
                  <button
                    type="button"
                    disabled={busy}
                    data-restore-path={file.relPath}
                    onClick={() => openDetails(file.relPath)}
                    className="mr-auto font-mono text-left break-all text-[var(--hh-link)] hover:underline cursor-pointer"
                  >
                    {file.relPath}
                  </button>
                  {file.externallyModified && <Badge tone="warn">外部已改</Badge>}
                  <span>{file.beforeExists ? '还原原文' : file.currentSha256 === null ? '保持不存在' : '将删除'}</span>
                </div>
              ))}
            </div>
            {inline && (
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  data-restore-conversation
                  checked={rewind}
                  disabled={busy || force || !!warning}
                  onChange={event => setRewind(event.target.checked)}
                  className="mt-0.5 accent-[var(--hh-primary)]"
                />
                <span>
                  <span className="font-medium text-[var(--hh-text-primary)]">同步回退对话上下文</span>
                  <span className="block">从所选轮次之前创建新分支，原分支记录保留。</span>
                </span>
              </label>
            )}
            {preview.nonRecoverableOps.length > 0 && (
              <div className="border-l-2 border-[var(--hh-warn)] pl-2.5 text-[var(--hh-warn)]">
                <div>以下 {preview.nonRecoverableOps.length} 项操作无法撤销</div>
                {preview.nonRecoverableOps.map(op => <div className="font-mono break-all" key={op.opId}>{op.summary}</div>)}
              </div>
            )}
            {force && !warning && (
              <div role="alert" className="space-y-2 rounded-[8px] p-3 bg-[var(--hh-err-bg)] text-[var(--hh-err)]">
                <div>以下文件有外部修改，恢复会覆盖这些修改。</div>
                {conflicts.map(path => <div className="font-mono break-all" key={path}>{path}</div>)}
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    data-restore-confirm-overwrite
                    disabled={busy}
                    checked={override}
                    onChange={event => setOverride(event.target.checked)}
                  />
                  我确认覆盖这些外部修改
                </label>
              </div>
            )}
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
