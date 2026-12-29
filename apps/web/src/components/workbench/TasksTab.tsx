import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Send, Square, Terminal } from 'lucide-react';
import {
  fetchSessionTaskOutput,
  fetchSessionTasks,
  sendSessionTaskInput,
  stopSessionTask,
} from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type { ProcessTaskView } from '../../api/types.ts';
import { commandRestriction } from '../../lib/command-sandbox.ts';
import { useSystemStore } from '../../stores/system-store.ts';
import { formatBytes, formatDateTime, isImeComposing } from '../../lib/format.ts';
import { toast } from '../../stores/toast-store.ts';
import { Badge, Button } from '../ui/primitives.tsx';

export function TasksTab({
  sessionId,
  revision,
}: {
  readonly sessionId: string;
  readonly revision: number;
}) {
  const [tasks, setTasks] = useState<ProcessTaskView[]>([]);
  const restriction = commandRestriction(useSystemStore(s => s.info?.sandboxAvailable));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [output, setOutput] = useState('');
  const [drafts, setDrafts] = useState<Record<string, { text: string }>>({});
  const draft = selectedId ? drafts[selectedId] : undefined;
  const stdinText = draft?.text ?? '';
  const selected = useRef<string | null>(null);
  const pending = useRef(false);
  const listRequest = useRef(0);
  const outputRequest = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectTask = useCallback((id: string | null) => {
    if (id === selected.current) return;
    selected.current = id;
    outputRequest.current++;
    setOutput('');
    setError(null);
    setSelectedId(id);
  }, []);

  const loadTasks = useCallback(async (signal?: AbortSignal) => {
    const request = ++listRequest.current;
    try {
      const res = await fetchSessionTasks(sessionId, signal);
      if (signal?.aborted || request !== listRequest.current) return;
      setTasks(res.tasks);
      if (!res.tasks.some(t => t.id === selected.current)) selectTask(res.tasks[0]?.id ?? null);
      setError(null);
    } catch (err) {
      if (!signal?.aborted && request === listRequest.current) setError(describeError(err));
    }
  }, [sessionId, selectTask]);

  const loadOutput = useCallback(async (taskId: string, signal?: AbortSignal) => {
    if (selected.current !== taskId) return;
    const request = ++outputRequest.current;
    const current = () => !signal?.aborted && selected.current === taskId && request === outputRequest.current;
    try {
      const res = await fetchSessionTaskOutput(sessionId, taskId, {
        mode: 'tail',
        limit: 65_536,
        stripAnsi: true,
        signal,
      });
      if (current() && res.task.id === taskId) {
        setOutput(res.text);
        setTasks(prev => prev.map(t => (t.id === taskId ? res.task : t)));
      }
    } catch (err) {
      if (current()) setError(describeError(err));
    }
  }, [sessionId]);

  useEffect(() => {
    const abort = new AbortController();
    void loadTasks(abort.signal);
    return () => abort.abort();
  }, [sessionId, revision, loadTasks]);

  // Poll live tail while a task is running
  const activeTask = tasks.find(t => t.id === selectedId) ?? null;
  useEffect(() => {
    if (!selectedId) {
      setOutput('');
      return;
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      await loadOutput(selectedId, abort.signal);
      if (!abort.signal.aborted && activeTask?.status === 'running') timer = setTimeout(poll, 1200);
    };
    void poll();
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [selectedId, activeTask?.status, loadOutput]);

  const handleSendInput = async () => {
    if (pending.current || !selectedId || selected.current !== selectedId || !stdinText
      || activeTask?.status !== 'running' || activeTask.stdinClosed) return;
    pending.current = true;
    setBusy(true);
    try {
      await sendSessionTaskInput(sessionId, selectedId, stdinText + '\n', false);
      setDrafts(prev => {
        if (prev[selectedId] !== draft) return prev;
        const next = { ...prev };
        delete next[selectedId];
        return next;
      });
      await loadOutput(selectedId);
    } catch (err) {
      toast.error(describeError(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const handleStop = async (taskId: string) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      const stopped = await stopSessionTask(sessionId, taskId, 'SIGTERM');
      if (stopped.status === 'running') toast.info('停止请求已发出，任务仍在运行');
      else toast.success('后台任务已结束');
      await loadTasks();
      await loadOutput(taskId);
    } catch (err) {
      toast.error(describeError(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="h-full flex flex-col" data-tasks-tab>
      <div className="px-4 py-2.5 border-b border-[var(--hh-border)] flex items-center justify-between shrink-0">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--hh-text-secondary)]">
          <Terminal className="w-3.5 h-3.5" />
          <span>后台进程 · {tasks.length}</span>
        </span>
        <button
          type="button"
          onClick={() => { void loadTasks(); if (selectedId) void loadOutput(selectedId); }}
          title="刷新任务列表"
          className="p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      {error && <div role="alert" className="px-4 py-2 text-[12px] text-[var(--hh-err)]">{error}</div>}

      {tasks.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-[12px] text-[var(--hh-text-tertiary)]">
          <Terminal className="w-6 h-6 mb-2 opacity-40" />
          <p className="m-0">{restriction ?? '当前会话暂无后台进程'}</p>
          {!restriction && <p className="mt-1 text-[11px] opacity-75">Agent 启动开发服务器、监听构建或长跑测试时会显示在此处</p>}
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex flex-col">
          {/* Task list */}
          <div className="max-h-40 overflow-y-auto border-b border-[var(--hh-border)] divide-y divide-[var(--hh-border)] shrink-0">
            {tasks.map(task => {
              const isSelected = task.id === selectedId;
              const tone = task.status === 'running'
                ? 'accent'
                : task.status === 'completed'
                  ? 'ok'
                  : task.status === 'failed' || task.status === 'timed-out'
                    ? 'err'
                    : 'neutral';
              return (
                <div
                  key={task.id}
                  data-task-id={task.id}
                  onClick={() => selectTask(task.id)}
                  className={`px-3 py-2 flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                    isSelected ? 'bg-[var(--hh-bg-active)]' : 'hover:bg-[var(--hh-bg-hover)]'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-mono text-[12px] text-[var(--hh-text-primary)] truncate">{task.name}</div>
                    <div className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                      {formatDateTime(task.startedAt)} · {formatBytes(task.totalOutputBytes)}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Badge tone={tone}>{task.status}</Badge>
                    {task.status === 'running' && (
                      <Button
                        size="xs"
                        variant="danger"
                        disabled={busy}
                        aria-label={`停止任务 ${task.name}`}
                        onClick={e => {
                          e.stopPropagation();
                          void handleStop(task.id);
                        }}
                      >
                        <Square className="w-2.5 h-2.5 fill-current" />
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Live Tail Output */}
          <div className="flex-1 min-h-0 overflow-auto bg-[var(--hh-code-bg)] p-3 font-mono text-[11.5px] leading-relaxed text-[var(--hh-text-primary)] whitespace-pre-wrap break-all">
            {output || <span className="text-[var(--hh-text-tertiary)]">（暂无输出）</span>}
          </div>

          {/* Interactive Stdin */}
          {activeTask?.status === 'running' && !activeTask.stdinClosed && (
            <div className="p-2 border-t border-[var(--hh-border)] bg-[var(--hh-bg-surface)] flex items-center gap-1.5 shrink-0">
              <input
                key={activeTask.id}
                type="text"
                value={stdinText}
                onChange={e => {
                  const value = { text: e.currentTarget.value };
                  setDrafts(prev => ({ ...prev, [activeTask.id]: value }));
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !isImeComposing(e)) {
                    e.preventDefault();
                    void handleSendInput();
                  }
                }}
                placeholder="发送标准输入 (Enter)…"
                className="flex-1 h-7 px-2.5 rounded-[6px] border border-[var(--hh-border)] bg-[var(--hh-bg-canvas)] text-[12px] font-mono text-[var(--hh-text-primary)] focus:outline-none focus:border-[var(--hh-border-focus)]"
              />
              <Button size="xs" variant="primary" disabled={busy || !stdinText} onClick={() => { void handleSendInput(); }}>
                <Send className="w-3 h-3" />
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
