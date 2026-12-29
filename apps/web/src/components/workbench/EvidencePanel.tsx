import { useEffect, useId, useState } from 'react';
import { ChevronDown, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  EVIDENCE_LIMITS, isEvidencePath, type EvidenceMutation, type EvidenceView,
} from '@helmharness/contracts/evidence';
import { ApiError } from '../../api/client.ts';
import { changeEvidence, fetchEvidence, previewEvidence } from '../../api/evidence.ts';
import { formatBytes } from '../../lib/format.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { Badge, Button, Input, ModalDialog } from '../ui/primitives.tsx';
import { HandoverCheck } from './HandoverCheck.tsx';

const unavailable = {
  demo: '演示模式下无法授权原件。',
  unauthenticated: '请先为本地服务启用身份验证。',
  host: '当前服务由宿主管理原件策略，未开放手动授权。',
};
const labels = { waiting: '待完整读取', ready: '已完整读取，可供检索', stale: '已失效' };
const limits = '撤回仅停止后续补回，无法收回已发请求、删除历史或禁止普通文件读取。';

function changeError(error: unknown, action: EvidenceMutation['action']) {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'EVIDENCE_CONFLICT': return '文件版本或授权列表已变化，请核对最新列表后重试。';
      case 'EVIDENCE_DENIED': return '此文件不能授权。请选取可直接读取的公开原件，避开链接、受保护文件和任务产物。';
      case 'EVIDENCE_DISABLED': return '当前服务未开放原件授权。';
      case 'EVIDENCE_LIMIT': return '原件数量或读取回执总长度已达上限，请先撤回不再需要的原件。';
      case 'SESSION_BUSY': return '请等当前任务结束后重新核对原件。';
    }
  }
  return `${action === 'grant' ? '授权' : '撤回'}结果未确认，请核对刷新后的列表。`;
}

interface Props {
  readonly sessionId: string;
  readonly suggestions: readonly string[];
}

function current(sessionId: string, evidenceRevision: number) {
  const state = useSessionsStore.getState();
  return state.activeSessionId === sessionId && state.evidenceRevision === evidenceRevision;
}

// RightWorkbench hides visited tabs with CSS. Discard the full file preview
// on exit and always ask the service again when the user returns.
export function EvidencePanel(props: Props) {
  const visible = useUiStore(s => s.workbenchBySession[props.sessionId]?.tab === 'sources');
  const active = useSessionsStore(s => s.activeSession?.sessionId === props.sessionId);
  return visible && active ? <SessionEvidence key={props.sessionId} {...props} /> : null;
}

function SessionEvidence({ sessionId, suggestions }: Props) {
  const id = useId();
  // A tool-heavy run changes workbenchRevision on every receipt. Rechecking
  // history for each one can keep revocation disabled for the whole run.
  const revision = useSessionsStore(s => s.activity.kind === 'idle' ? s.workbenchRevision : null);
  const idle = revision !== null;
  const permissions = useSessionsStore(s => s.sessionPermissions);
  const evidenceRevision = useSessionsStore(s => s.evidenceRevision);
  const session = useSessionsStore(s => s.activeSession);
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<{ epoch: number; view: EvidenceView | null } | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [path, setPath] = useState('');
  const [inspection, setInspection] = useState<{
    epoch: number; file?: Awaited<ReturnType<typeof previewEvidence>>;
  } | null>(null);
  const [changing, setChanging] = useState<EvidenceMutation['action'] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Hide stale files and unmount comparisons in the same render as the SSE
  // notification, without waiting for an effect or a replacement response.
  const view = snapshot?.epoch === evidenceRevision ? snapshot.view : null;
  const loading = loadingList || snapshot?.epoch !== evidenceRevision;
  const checking = inspection?.epoch === evidenceRevision && !inspection.file;
  const preview = inspection?.epoch === evidenceRevision ? inspection.file ?? null : null;

  useEffect(() => { setInspection(null); }, [evidenceRevision]);

  useEffect(() => {
    const onFocus = () => {
      setSnapshot(null);
      setRefresh(n => n + 1);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  useEffect(() => {
    if (changing) return;
    const abort = new AbortController();
    setLoadingList(true);
    const accept = (data: EvidenceView | null) => {
      if (abort.signal.aborted || !current(sessionId, evidenceRevision)) return;
      setSnapshot({ epoch: evidenceRevision, view: data });
      setLoadingList(false);
    };
    void fetchEvidence(sessionId, AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]))
      .then(accept, () => accept(null));
    return () => abort.abort();
  }, [sessionId, changing, permissions, revision, refresh, evidenceRevision]);

  const sources = view?.sources ?? [];
  const full = sources.length >= EVIDENCE_LIMITS.files;
  const busy = loading || checking || changing !== null;
  const canInspect = view?.enabled && !busy && idle && !full;
  const outdated = preview && !loading && preview.change.expectedRevision !== view?.revision;

  async function inspect() {
    if (!canInspect || !view || !current(sessionId, evidenceRevision)) return;
    if (sources.some(file => file.path.toLowerCase() === path.toLowerCase())) {
      setError('该路径已有授权记录，请先撤回旧版本。');
      return;
    }
    setInspection({ epoch: evidenceRevision });
    setError(null);
    try {
      const file = await previewEvidence(sessionId, path, view.revision);
      if (current(sessionId, evidenceRevision)) setInspection({ epoch: evidenceRevision, file });
    } catch (err) {
      if (!current(sessionId, evidenceRevision)) return;
      setInspection(null);
      setError(err instanceof Error && !(err instanceof ApiError) && !(err instanceof TypeError)
        ? err.message : '无法预览原件，请核对相对路径和读取权限。');
    }
  }

  async function apply(change: EvidenceMutation) {
    if (busy || !view?.enabled || !current(sessionId, evidenceRevision)
      || change.expectedRevision !== view.revision
      || (change.action === 'grant' && useSessionsStore.getState().activity.kind !== 'idle')) return;
    setInspection(null);
    setSnapshot(null);
    setChanging(change.action);
    setError(null);
    try {
      // A newer action in another window may already have won. Read the
      // authoritative list after settling instead of publishing the POST body.
      await changeEvidence(sessionId, change);
      if (change.action === 'grant') setPath('');
    } catch (err) {
      setError(changeError(err, change.action));
    } finally {
      setChanging(null);
      setRefresh(n => n + 1);
    }
  }

  const summary = changing ? (changing === 'grant' ? '正在授权' : '正在撤回')
    : loading ? '核对中' : !view ? '状态未知' : !view.enabled ? '不可用'
      : !sources.length ? '未授权' : `${sources.length} 份记录${sources.some(s => s.status === 'stale') ? ' · 有失效项' : ''}`;
  return (
    <section data-evidence-panel aria-label="原件授权" className="px-4 py-2 border-b border-[var(--hh-border)] text-[12px] text-[var(--hh-text-secondary)]">
      <div className="flex items-center gap-1">
        <button type="button" aria-expanded={open} aria-controls={id}
          onClick={() => setOpen(!open)}
          className="flex items-center gap-2 flex-1 min-w-0 cursor-pointer text-left py-1 hover:text-[var(--hh-text-primary)]">
          <ShieldCheck aria-hidden="true" className="size-4 shrink-0" />
          <span className="font-medium">原件授权</span>
          <span role="status" className="ml-auto text-[11px]">{summary}</span>
          <ChevronDown aria-hidden="true" className={open ? 'size-3 rotate-180' : 'size-3'} />
        </button>
        <Button size="xs" variant="ghost" aria-label="刷新原件授权" disabled={busy}
          onClick={() => { setError(null); setRefresh(n => n + 1); }}>
          <RefreshCw aria-hidden="true" className="size-3.5" />
        </Button>
      </div>
      {!view && !busy && <p role="alert">无法核对授权状态，请刷新原件授权。</p>}
      {error && <p role="alert" className="py-1 text-[var(--hh-err)]">{error}</p>}
      <div id={id} hidden={!open} className="pt-2 pb-1 space-y-3 leading-relaxed">
        {view?.reason && <p>{unavailable[view.reason]}</p>}
        {view?.enabled && <>
          <p>允许在压缩后将已读原文片段再次发给模型。授权仅限本会话，不锁定文件或授予写权限。重启服务或更改模型服务地址后需重新授权。</p>
          {sources.length > 0 && (
            <p>系统按匹配情况和上下文预算补入原文行，有时只提供位置或不补入。检索记录无法证明模型采信了原件。</p>
          )}
          {sources.length > 0 && (
            <ul className="space-y-2">
              {sources.map(source => (
                <li key={source.path} data-evidence-file={source.path} className="flex items-start gap-1">
                  <div className="flex-1 min-w-0 space-y-1">
                    <div className="font-mono break-all text-[var(--hh-text-primary)]">{source.path}</div>
                    <Badge tone={source.status === 'stale' ? 'warn' : source.status === 'ready' ? 'ok' : 'neutral'}>
                      {labels[source.status]}
                    </Badge>
                    <details>
                      <summary className="cursor-pointer">版本 <code>{source.sha256.slice(0, 12)}</code></summary>
                      <code className="text-[11px] break-all select-all">SHA-256 {source.sha256}</code>
                    </details>
                    {idle && source.status !== 'stale' && (
                      <HandoverCheck key={view.revision + ':' + revision + ':' + evidenceRevision} sessionId={sessionId}
                        source={source} revision={view.revision} disabled={busy} />
                    )}
                  </div>
                  <Button size="xs" disabled={busy} aria-label={`撤回 ${source.path}`}
                    onClick={() => void apply({ action: 'revoke', path: source.path,
                      expectedVersion: source.sha256, expectedRevision: view.revision })}>
                    撤回
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {sources.length > 0 && <p>{limits}</p>}
          {full ? <p>已达 {EVIDENCE_LIMITS.files} 份上限，请先撤回旧授权。</p>
            : !idle ? <p>任务进行中，可撤回已有授权。可手动刷新状态，任务结束后自动核对。</p>
              : <form onSubmit={event => { event.preventDefault(); void inspect(); }} className="space-y-1.5">
                  <label htmlFor={id + '-path'}>公开原件的工作区相对路径</label>
                  <div className="flex gap-2 items-center">
                    <Input id={id + '-path'} list={id + '-paths'} placeholder="sources/order.txt"
                      spellCheck={false} autoComplete="off" className="min-w-0" disabled={checking || !!changing}
                      value={path} onChange={event => { setPath(event.target.value); setError(null); }} />
                    <datalist id={id + '-paths'}>
                      {suggestions.filter(isEvidencePath).map(p => <option value={p} key={p} />)}
                    </datalist>
                    <Button type="submit" disabled={!canInspect || !path}>{checking ? '读取中' : '核对原件'}</Button>
                  </div>
                  <p>仅限公开的 UTF-8 文本，最多 {EVIDENCE_LIMITS.bytes / 1024} KiB、{EVIDENCE_LIMITS.lines} 行。</p>
                </form>}
        </>}
      </div>
      <ModalDialog open={preview !== null} onOpenChange={value => { if (!value) setInspection(null); }}
        title="核对原件与版本" description="确认后，Agent 仍须完整读取此版本，才能在压缩后将相关原文再次发送给模型。"
        footer={<>
          <Button onClick={() => setInspection(null)}>取消</Button>
          <Button variant="primary" disabled={!canInspect || !!outdated}
            onClick={() => { if (preview) void apply(preview.change); }}>仅授权此版本</Button>
        </>}>
        {preview && <div className="space-y-3 text-[13px] leading-relaxed break-all">
          <div>{session?.title || '当前会话'} · {session?.cwd}</div>
          <div className="font-medium">{preview.change.path} · {formatBytes(preview.size)}</div>
          <div className="font-mono text-[12px]">SHA-256 <code className="select-all">{preview.change.expectedVersion}</code></div>
          <pre tabIndex={0} aria-label="原件全文" className="max-h-[32vh] overflow-auto p-3 rounded-md bg-[var(--hh-bg-subtle)] whitespace-pre-wrap text-[12px]">{preview.content}</pre>
          <p>请确认全文可公开。文件变更或更换模型服务地址后授权失效。{limits}</p>
          {outdated && <p role="alert">授权状态已变化，请返回并重新核对原件。</p>}
          {!idle && <p role="status">任务进行中，请等待会话空闲。</p>}
        </div>}
      </ModalDialog>
    </section>
  );
}
