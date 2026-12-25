import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Download, ScanLine } from 'lucide-react';
import type { TraceEvidence, TraceOverview, TracePage, TraceQuery, TraceRow } from '@helmharness/contracts';
import { describeError } from '../../api/client.ts';
import { fetchTraceBundle, fetchTraceOverview, fetchTracePage } from '../../api/endpoints.ts';
import type { RunObservabilityTrace } from '../../api/types.ts';
import { comparison, gapLabel, numberText, purposes, rowSummary, sections } from '../../lib/trace-labels.ts';
import { collectTraceArchive } from '../../lib/trace-archive.ts';
import './TracePanel.css';

type Selection = { runId: string; step: string; section: NonNullable<TraceQuery['section']> | '' };
const initial: Selection = { runId: '', step: '', section: '' };

function Ledger({ view }: { view: TraceOverview }) {
  const m = view.overall;
  const have = (n: number, suffix: string) => n ? numberText(n) + suffix : '';
  const unknown = [
    have(m.provisionalTokens, ' Token 待核销'), have(m.provisional && !m.provisionalTokens ? m.provisional : 0, ' 次待核销'),
    have(m.missing, ' 次缺用量'), have(m.conflicting, ' 次用量冲突'), have(m.pending, ' 次未收口'),
    have(m.unresolvedDispatches, ' 次早期派发未核销'), have(m.unobservedTransports, ' 次传输不可见'),
  ].filter(Boolean);
  return (
    <>
      <div className="hh-trace-totals">
        <div><b>{numberText(m.totalTokens)}</b> 已核算 Token</div>
        <div>{numberText(m.promptTokens)} 输入 · {numberText(m.completionTokens)} 输出</div>
      </div>
      <div className="hh-trace-grid">
        <div className="hh-trace-head"><span>用途</span><span>逻辑</span><span>尝试</span><span>SDK 派发</span><span>终态</span><span>核算</span></div>
        {(Object.keys(purposes) as (keyof typeof purposes)[]).map(key => {
          const a = view.purposes[key];
          return <div key={key} title={numberText(a.totalTokens) + ' Token'}>
            <span>{purposes[key]}</span><span>{a.modelCalls}</span><span>{a.attempts}</span>
            <span>{a.dispatches}</span><span>{a.terminals}</span><span>{a.settled}</span>
          </div>;
        })}
      </div>
      {(m.forwardedDispatches > 0 || m.blockedDispatches > 0) &&
        <p>已观测转交 {m.forwardedDispatches} 次，含本地回放 {m.replayedDispatches} 次。转交前拦截 {m.blockedDispatches} 次。</p>}
      {m.replayedDispatches > 0 && <p className="hh-trace-muted">回放的用量和估价仅供对照，未产生 API 费用。</p>}
      <p>已计价 {m.priced ?? 0} / {m.settled} 次　{comparison(m)}</p>
      {m.priced > 0 && <p className="hh-trace-muted">按派发时段的公开价估算{m.injectedPrices ? '，含自定义传输' : ''}。实际费用以账单为准。</p>}
      {unknown.length > 0 && <p className="hh-trace-warning" role="status">{unknown.join(' · ')}。已知用量无法确定总费用。</p>}
      {(m.retries + m.sdkRetries + m.notDispatched + m.nonStopFinishes > 0) &&
        <p>运行重试 {m.retries} · SDK 重发 {m.sdkRetries} · 发送前拦截 {m.notDispatched} · 非常规终态 {m.nonStopFinishes}</p>}
      {view.gaps.length > 0 && <p className="hh-trace-warning">记录范围有限　{view.gaps.map(g => gapLabel[g] ?? g).join(' · ')}
        {view.dropped ? ' · 丢失 ' + view.dropped : ''}{view.removed ? ' · 移除 ' + view.removed : ''}</p>}
    </>
  );
}

function RecordLine({ row, evidence }: { row: TraceRow; evidence: readonly TraceEvidence[] }) {
  const [expanded, setExpanded] = useState(false);
  const { name, brief, alert } = rowSummary(row);
  const details = expanded ? JSON.stringify(row, null, 2) : '';
  const refs = expanded ? evidence.filter(entry => !entry.markers && details.includes(entry.version)) : [];
  const catalog = expanded ? evidence.find(entry => entry.markers && details.includes(entry.version)) : null;
  return (
    <div className="hh-trace-event" data-cursor={row.traceSeq}>
      <button type="button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
        <span className={alert ? 'hh-trace-danger' : 'hh-trace-muted'}>#{row.traceSeq}</span>
        <span><strong>{name}</strong>
          {row.step != null && <small>第 {row.step + 1} 步</small>}
          {row.purpose && <small>{purposes[row.purpose]}</small>}
          {brief && <span className={alert ? 'hh-trace-danger' : ''}>{brief}</span>}
        </span>
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {expanded && <div>
        <p>{new Date(row.recordedAt).toLocaleString('zh-CN', { hour12: false })} · 业务序号 {row.journalSeq ?? '—'}</p>
        {catalog?.markers?.length ? <details>
          <summary>本条已检查 {catalog.markers.length} 个指定标记</summary>
          <p>{catalog.markers.map(m => m.label).join(' · ')}</p>
        </details> : null}
        {refs.map(ref => <div key={ref.version} className="hh-trace-tags">
          {ref.tags.map((tag, i) => <span key={i}>{tag.label} [{tag.start}, {tag.end})</span>)}
          {ref.clipped && <span>标记过多，已截断</span>}
          {ref.publicText && <pre>{ref.publicText}</pre>}
        </div>)}
        <pre tabIndex={0}>{details}</pre>
      </div>}
    </div>
  );
}

function Timeline({ page, after, busy, onPage, previous }: {
  page: TracePage | null; after: number; busy: boolean;
  onPage: (cursor: number | null) => void; previous: boolean;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0; }, [page]);
  return (
    <>
      <div className="hh-trace-row">
        <button type="button" disabled={!previous || busy} onClick={() => onPage(null)}>上一页</button>
        <span aria-live="polite">{busy ? '读取中…' : page?.events.length
          ? '#' + page.events[0]!.traceSeq + ' – #' + page.events.at(-1)!.traceSeq : '当前范围无记录'}</span>
        <button type="button" disabled={page?.next == null || busy} onClick={() => onPage(page?.next ?? after)}>下一页</button>
      </div>
      {page?.gaps.length ? <span className="hh-trace-muted">本页　{page.gaps.map(x => gapLabel[x] ?? x).join(' · ')}</span> : null}
      <div ref={scroll} className="hh-trace-list" aria-busy={busy}>
        {page?.events.map(row => <RecordLine row={row} evidence={page.evidence} key={row.eventId} />)}
      </div>
    </>
  );
}

interface PanelProps {
  sessionId: string;
  overview: TraceOverview;
  runs: readonly RunObservabilityTrace[];
  hookPreview: number;
}
export function TracePanel({ sessionId, overview, runs, hookPreview }: PanelProps) {
  const [frozen, setFrozen] = useState<TraceOverview | null>(null);
  const [selection, setSelection] = useState<Selection>(initial);
  const [history, setHistory] = useState<number[]>([0]);
  const [page, setPage] = useState<TracePage | null>(null);
  const [ledger, setLedger] = useState<TraceOverview | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const download = useRef<AbortController>();
  useEffect(() => () => download.current?.abort(), []);
  const filter = frozen ? selection : initial;
  const after = history.at(-1) ?? 0;
  const base = frozen ?? overview;
  const view = filter.runId ? ledger : base;

  function choose(patch: Partial<Selection>) {
    setSelection(current => ({ ...current, ...patch }));
    setHistory([0]);
    if (patch.runId !== undefined) setLedger(null);
  }
  function reset(next: TraceOverview | null) {
    choose(initial);
    setFrozen(next);
    setPage(null);
    setError('');
  }
  useEffect(() => {
    if (!frozen) return;
    const abort = new AbortController();
    const scope = { sessionId, through: frozen.through, ...(filter.runId ? { runId: filter.runId } : {}) };
    const signal = abort.signal;
    setBusy(true);
    setError('');
    setPage(null);
    void Promise.all([
      fetchTracePage({
        ...scope, after, limit: 32,
        ...(filter.step !== '' ? { step: Number(filter.step) - 1 } : {}),
        ...(filter.section ? { section: filter.section } : {}),
      }, signal),
      filter.runId ? fetchTraceOverview(scope, signal) : Promise.resolve(null),
    ]).then(([part, top]) => {
      if (!signal.aborted) { setPage(part); setLedger(top); }
    }).catch(reason => { if (!signal.aborted) setError(describeError(reason)); })
      .finally(() => { if (!signal.aborted) setBusy(false); });
    return () => abort.abort();
  }, [sessionId, frozen, filter, after]);

  const large = (view?.eventBytes ?? 0) > 48 * 1024 ** 2;
  async function save(parts: boolean) {
    if (!view || !view.rows || saving) return;
    setSaving(true);
    setError('');
    const abort = new AbortController();
    download.current = abort;
    try {
      const scope = { sessionId, through: base.through, ...(filter.runId ? { runId: filter.runId } : {}) };
      const blob = parts
        ? await collectTraceArchive(view, after => fetchTraceBundle({ ...scope, after }, abort.signal), abort.signal)
        : new Blob([JSON.stringify(await fetchTraceBundle(scope, abort.signal))], { type: 'application/json' });
      if (abort.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'helmharness-' + (filter.runId ? 'run' : 'session') + '-' + scope.through + (parts ? '.jsonl.gz' : '.json');
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (reason) { if (!abort.signal.aborted) setError(describeError(reason)); }
    finally { if (!abort.signal.aborted) setSaving(false); }
  }

  return (
    <section className="hh-trace" data-trace-panel>
      <div className="hh-trace-row">
        <h3>请求与执行记录</h3>
        <span className="hh-trace-muted">{base.mode === 'off' ? '停采' : base.mode === 'review' ? '指定材料' : '元数据'} · {numberText(view?.rows ?? 0)} 条</span>
      </div>
      {view && <Ledger view={view} />}
      {base.mode !== 'off' && /^[a-z0-9][a-z0-9_.:-]{0,199}$/i.test(sessionId) &&
        <details className="hh-trace-recording">
          <summary>如何在本机保留 DeepSeek 返回的推理原文</summary>
          <p>普通诊断导出只含推理计数和长度。若要记录本会话的新请求，先停止当前服务，在项目目录用相同的数据目录和工作区重新启动。</p>
          <code>pnpm trace:record --session {sessionId} --minutes 60</code>
          <p>若还需逐步核对请求中的指令、旧消息和工具回执，可在末尾加 <code>--include-inputs</code>。仅限纯文本请求，可能包含录制开始前的历史内容。</p>
          <p>终端会显示私人报告的路径。报告含明文和工具参数，可能涉及文件内容，请勿分享。到期停止采集，文件需自行保管或删除。以前未采集的内容无法补录。</p>
        </details>}
      {!filter.runId && base.hookRecords > hookPreview && <p className="hh-trace-warning">
        Hook 记录 {base.hookRecords} 条，旧列表仅返回 {hookPreview} 条
      </p>}
      {base.rows > 0 && <>
        <div className="hh-trace-row">
          <button type="button" aria-expanded={!!frozen} className="hh-trace-primary"
            onClick={() => reset(frozen ? null : overview)}>
            <ScanLine size={14} />{frozen ? '收起时间线' : '展开时间线'}
          </button>
          {!large && <button type="button" disabled={saving || !view?.rows} onClick={() => { void save(false); }}>
            <Download size={13} />{filter.runId ? '导出本轮 JSON' : '导出会话 JSON'}
          </button>}
          <button type="button" disabled={saving || !view?.rows} onClick={() => { void save(true); }}
            title="压缩为单个 .jsonl.gz 文件，使用 scripts/trace/unpack.mjs 拆分查看">
            <Download size={13} />{filter.runId ? '本轮分卷' : '会话分卷'}
          </button>
          {saving && <span role="status">导出中…</span>}
        </div>
        {large && <p className="hh-trace-muted">长记录将压缩为一个文件。用 scripts/trace/unpack.mjs 校验并拆开各卷。</p>}
        <p className="hh-trace-muted">仅在本机查看。导出含所选范围内的全部事件{base.disclosure.reviewedItems ? '及获准材料' : ''}，另存文件需自行保管。</p>
      </>}
      {error && <div role="alert" className="hh-trace-danger">{error}</div>}
      {frozen && <>
        <div className="hh-trace-row">
          <span>固定到 #{frozen.through} · 筛选仅影响列表</span>
          {overview.through !== frozen.through && <button type="button" onClick={() => reset(overview)}>查看最新</button>}
        </div>
        <div className="hh-trace-filters">
          <select aria-label="选择运行" value={selection.runId} onChange={e => choose({ runId: e.target.value, step: '' })}>
            <option value="">整个会话</option>
            {runs.map((r, i) => <option value={r.runId} key={r.runId} disabled={r.inherited}>
              第 {i + 1} 轮{r.inherited ? '（继承）' : ''}
            </option>)}
          </select>
          <select aria-label="筛选事件" value={selection.section}
            onChange={e => choose({ section: e.target.value as Selection['section'] })}>
            <option value="">全部事件</option>
            {Object.entries(sections).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
          <input aria-label="步骤编号" type="number" min={1} placeholder="步骤" value={selection.step}
            onChange={e => {
              const n = e.target.value;
              if (!n || /^[1-9]\d{0,6}$/.test(n)) choose({ step: n });
            }} />
        </div>
        <Timeline page={page} busy={busy} after={after} previous={history.length > 1}
          onPage={cursor => setHistory(list => cursor == null ? list.slice(0, -1) : [...list, cursor])} />
      </>}
    </section>
  );
}
