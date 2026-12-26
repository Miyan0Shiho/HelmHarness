import { useEffect, useRef, useState } from 'react';
import { describeError } from '../../api/client.ts';
import { createSession, fetchSession } from '../../api/endpoints.ts';
import type { SessionRecord } from '../../api/types.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { Button, ModalDialog, SelectField } from '../ui/primitives.tsx';

export function FreshSessionDialog({
  initialSourceId,
  onClose,
}: {
  readonly initialSourceId: string;
  readonly onClose: () => void;
}) {
  const sessions = useSessionsStore(s => s.sessions);
  const [sourceId, setSourceId] = useState(initialSourceId);
  const [created, setCreated] = useState<SessionRecord | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const source = sessions.find(s => s.sessionId === sourceId);
  const opening = useRef<AbortController | null>(null);
  useEffect(() => () => opening.current?.abort(), []);

  async function create() {
    if (!source?.cwd.trim() || busy || created) return;
    setBusy(true);
    setError(null);
    try {
      // createNewSession also selects the new session. Keep creation and navigation separate here.
      const record = await createSession({ cwd: source.cwd });
      if (!record?.sessionId || record.cwd !== source.cwd || record.latestCheckpointId || sessions.some(s => s.sessionId === record.sessionId)) {
        throw new Error('无法确认新会话或工作目录，请先核对会话列表。');
      }
      setCreated(record);
      await useSessionsStore.getState().loadSessions(false);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  }

  async function openCreated() {
    if (busy || !created) return;
    setBusy(true);
    setError(null);
    const controller = new AbortController();
    opening.current = controller;
    try {
      // selectSession changes the active ID before loading. Validate first in case another client used or removed it.
      const view = await fetchSession(created.sessionId, controller.signal);
      if (controller.signal.aborted) return;
      if (view.session.sessionId !== created.sessionId || view.session.cwd !== created.cwd ||
          view.messages.length || view.checkpoint || view.activity.kind !== 'idle') {
        throw new Error('会话已变化，请从会话列表核对后再打开。');
      }
      void useSessionsStore.getState().selectSession(created.sessionId);
      useUiStore.getState().openView('chat');
    } catch (err) {
      if (!controller.signal.aborted) setError(describeError(err));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <ModalDialog
      open
      onOpenChange={open => { if (!open && !busy) onClose(); }}
      title="同目录新会话"
      description="只沿用所选会话的工作目录，不复制原对话、工具回执或历史推理。"
      footer={
        <>
          {created ? (
            <>
              <Button variant="primary" disabled={busy} onClick={() => { void openCreated(); }}>打开新会话</Button>
              <Button variant="ghost" disabled={busy} onClick={onClose}>留在设置</Button>
            </>
          ) : (
            <>
              <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
              <Button variant="primary" disabled={busy || !source?.cwd.trim()} onClick={() => { void create(); }}>
                {busy ? '创建中…' : '创建新会话'}
              </Button>
            </>
          )}
        </>
      }
    >
      <div className="space-y-3 text-[13px] leading-relaxed text-[var(--hh-text-secondary)]">
        {!created && (
          <div className="space-y-1.5">
            <label htmlFor="memory-source-session">来源会话</label>
            <SelectField
              id="memory-source-session"
              value={sourceId}
              disabled={busy}
              onValueChange={id => { setSourceId(id); setError(null); }}
              options={sessions.map(s => ({
                value: s.sessionId,
                label: `${s.sessionId.slice(-8)} · ${s.title?.trim() || '未命名会话'}`,
                description: s.cwd,
              }))}
              placeholder="选择来源会话"
            />
          </div>
        )}
        <div>
          工作目录
          <div className="font-mono text-[12px] break-all text-[var(--hh-text-primary)]">
            {created?.cwd ?? source?.cwd ?? '请先选择有效会话'}
          </div>
        </div>
        <p className="m-0">新会话仍遵循工作区规则，按全局设置使用有效记忆。原会话单独关闭的记忆开关不会沿用。文件内容或其他独立记忆仍可能提供相同信息。</p>
        <p className="m-0">创建后不会自动切换或发送消息，也不会停止原会话的任务。</p>
        {created && <div role="status" className="text-[var(--hh-text-primary)]">已创建新会话 · {created.sessionId.slice(-8)}</div>}
        {error && <div role="alert" className="break-words text-[var(--hh-err)]">{error}</div>}
      </div>
    </ModalDialog>
  );
}
