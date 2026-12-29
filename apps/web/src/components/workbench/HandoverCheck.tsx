import { useId, useMemo, useRef, useState } from 'react';
import { Columns2 } from 'lucide-react';
import type { EvidenceSourceView } from '@helmharness/contracts/evidence';
import { fetchWorkspaceFile } from '../../api/endpoints.ts';
import { fetchEvidence, previewEvidence } from '../../api/evidence.ts';
import { compareHandover, isHandoverColumnPair, isHandoverKey, type ReferenceLine } from '../../lib/handover.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { Button, Input, ModalDialog, SelectField } from '../ui/primitives.tsx';

type Props = {
  sessionId: string;
  source: EvidenceSourceView;
  revision: string;
  disabled: boolean;
};

export function HandoverCheck(props: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <Button size="xs" variant="ghost" disabled={props.disabled} onClick={() => setOpen(true)}>
      <Columns2 aria-hidden="true" className="size-3.5" />核对交接
    </Button>
    {open && <Comparison {...props} close={() => setOpen(false)} />}
  </>;
}

const verdict = {
  different: '同一编号的行出现了不同版本，请复核交接内容。',
  same: '匹配行的版本标注相同。仍需核对正文和适用范围。',
  unknown: '无法确定唯一版本。请检查编号、缺失标注或多条记录。',
};

function Lines({ title, rows }: { title: string; rows: readonly ReferenceLine[] }) {
  return <section className="min-w-0 rounded-lg border border-[var(--hh-border)] p-3">
    <h4 className="font-medium break-all">{title} · {rows.length} 行</h4>
    {!rows.length && <p className="py-2">没有完全匹配的编号</p>}
    {rows.slice(0, 20).map(row =>
      <div key={row.number} className="mt-2 border-t border-[var(--hh-border)] pt-2">
        <div className="text-[11px] text-[var(--hh-text-secondary)]">
          第 {row.number} 行 · {row.versions.length ? '版本 ' + row.versions.join('、') : '未识别版本'}
        </div>
        <pre className="mt-1 whitespace-pre-wrap break-all font-mono text-[12px]">{row.text}</pre>
      </div>)}
    {rows.length > 20 && <p>仅显示前 20 行，版本核对涵盖全部匹配行。</p>}
  </section>;
}

// Render only for the lifetime of the open modal and this grant revision.
// An explicit comparison reads current files over local HTTP. No message,
// local storage, tool event or model call contains the comparison.
function Comparison({ sessionId, source, revision, disabled, close }: Props & { close: () => void }) {
  const id = useId();
  const stages = useSessionsStore(s => s.sessionCheckpoints);
  const workspace = useSessionsStore(s => s.workbenchRevision);
  const last = useSessionsStore(s => s.messages.at(-1));
  const reply = last?.role === 'assistant' && last.finishReason === 'stop' && last.toolCalls.length === 0
    ? last.content : '';
  const options = useMemo(() => {
    const paths = new Set(stages.flatMap(stage => stage.files
      .filter(f => f.currentSha256 && f.relPath !== source.path).map(f => f.relPath)));
    return [
      ...(reply ? [{ label: '会话末尾的完整回复', value: '@reply' }] : []),
      ...Array.from(paths, path => ({ label: path, value: 'file:' + path })),
    ];
  }, [reply, stages, source.path]);
  const [target, setTarget] = useState(options[0]?.value ?? '');
  const [query, setQuery] = useState('');
  const [column, setColumn] = useState('');
  const [keyColumn, setKeyColumn] = useState('1');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState(false);
  const [snapshot, setResult] = useState<{
    comparison: ReturnType<typeof compareHandover>;
    last: typeof last;
    version: string | null;
    external: boolean;
  } | null>(null);
  const result = snapshot?.last === last ? snapshot?.comparison : null;
  const current = useRef(0);
  const choice = options.find(item => item.value === target);
  const key = query.trim();
  const validKey = isHandoverKey(key);
  const validColumns = column === '' || (/^[1-9]\d?$/.test(column) && /^[1-9]\d?$/.test(keyColumn)
    && isHandoverColumnPair(Number(column), Number(keyColumn)));
  const valid = validKey && validColumns;
  const reset = () => { current.current++; setResult(null); setError(false); setWorking(false); };

  async function compare() {
    if (!valid || !choice || disabled || working) return;
    reset();
    const attempt = current.current;
    setWorking(true);
    try {
      const preview = await previewEvidence(sessionId, source.path, revision);
      if (preview.change.expectedVersion !== source.sha256) throw new Error();
      let text = reply;
      let version: string | null = null;
      let external = false;
      if (target !== '@reply') {
        const file = await fetchWorkspaceFile(sessionId, choice.label, AbortSignal.timeout(15_000));
        if (file.relPath !== choice.label || file.kind !== 'text' || file.truncated !== false ||
            typeof file.content !== 'string' || file.sizeBytes > 256 * 1024 || !file.version) throw new Error();
        const entries = stages.flatMap(s => s.files).filter(f => f.relPath === file.relPath);
        if (!entries.length || entries.some(f => f.currentSha256 !== file.version)) throw new Error();
        version = file.version;
        external = entries.some(f => f.externallyModified);
        text = file.content;
      }
      const latest = await fetchEvidence(sessionId, AbortSignal.timeout(15_000));
      const session = useSessionsStore.getState();
      if (!latest.enabled || latest.revision !== revision || session.activeSessionId !== sessionId ||
          session.activity.kind !== 'idle' || session.messages.at(-1) !== last || session.workbenchRevision !== workspace ||
          !latest.sources.some(s => s.path === source.path && s.sha256 === source.sha256 && s.status !== 'stale')) {
        throw new Error();
      }
      if (version && !session.sessionCheckpoints.some(s =>
        s.files.some(f => f.relPath === choice.label && f.currentSha256 === version))) throw new Error();
      if (current.current === attempt) {
        const comparison = column === '' ? compareHandover(preview.content, text, key)
          : compareHandover(preview.content, text, key, Number(column), Number(keyColumn));
        setResult({ comparison, last, version, external });
      }
    } catch {
      if (current.current === attempt) setError(true);
    } finally {
      if (current.current === attempt) setWorking(false);
    }
  }

  return <ModalDialog open onOpenChange={open => { if (!open) { reset(); close(); } }}
    title="核对交接版本" maxWidth="max-w-3xl"
    description="只在本地对照原件和回复或工作区文件，不会发送给模型。结果反映本次读取的内容。">
    <form className="space-y-3 text-[13px] leading-relaxed"
      onSubmit={event => { event.preventDefault(); void compare(); }}>
      <p className="break-all">原件 · {source.path} · <code>{source.sha256.slice(0, 12)}</code></p>
      {!options.length ? <p>当前没有可核对的完整回复或文件变更。</p> : <>
        <div className="space-y-1">
          <label htmlFor={id}>交接内容</label>
          <SelectField id={id} value={target} options={options}
            onValueChange={v => { reset(); setTarget(v); }} />
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <label>完整编号（区分大小写）
            <Input autoFocus value={query} maxLength={64} placeholder="例如 RV35"
              onChange={event => { reset(); setQuery(event.target.value); }} />
          </label>
          <label>原件的版本列（可选）
            <Input value={column} inputMode="numeric" placeholder="留空按文字标注比对"
              aria-invalid={!validColumns} aria-describedby={validColumns ? undefined : id + '-columns'}
              onChange={event => { reset(); setColumn(event.target.value); }} />
          </label>
          <label>原件的编号列
            <Input value={keyColumn} inputMode="numeric" disabled={column === ''}
              aria-invalid={!validColumns} aria-describedby={validColumns ? undefined : id + '-columns'}
              onChange={event => { reset(); setKeyColumn(event.target.value); }} />
          </label>
        </div>
        <p className="text-[12px] text-[var(--hh-text-secondary)]">默认识别同一行的“第 4 版”“版本 4”“v4”等标注。制表符分隔的原件可指定版本列，编号列默认为第 1 列。编号须独占一格且在该行只出现一次。交接文件需为预览完整的文本，最多 256 KiB。</p>
        {query && !validKey && <p role="alert">请用 2 至 64 位英文、数字或带连接符的编号。</p>}
        {!validColumns && <p id={id + '-columns'} role="alert">版本列和编号列须为 1 至 64 的不同整数。</p>}
        <Button disabled={!valid || !choice || working || disabled} type="submit" size="sm" variant="primary">
          {working ? '正在读取…' : '比对版本'}
        </Button>
        {error && <p role="alert">未能取得完整内容或确认授权版本。请刷新原件列表，检查会话和文件后重新比对。</p>}
        {result && choice && snapshot && <div className="space-y-3">
          <p className="text-[12px] text-[var(--hh-text-secondary)]">{snapshot.version
            ? <>仅核对工作区文件 <code>{snapshot.version.slice(0, 12)}</code>。{snapshot.external && '检测到外部修改，请确认文件来源。'}</>
            : '仅核对会话回复，未检查交接文件。'}</p>
          <p role="status" className={result.status === 'different'
            ? 'rounded-md border border-[var(--hh-warn-border)] bg-[var(--hh-warn-bg)] px-3 py-2 font-medium text-[var(--hh-warn)]'
            : 'font-medium'}>{verdict[result.status]}</p>
          <p className="text-[12px] text-[var(--hh-text-secondary)]">核验码和引用行均未验证。手动比对无法证明模型采信了原件。</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Lines title={source.path} rows={result.source} />
            <Lines title={choice.label} rows={result.target} />
          </div>
        </div>}
      </>}
    </form>
  </ModalDialog>;
}
