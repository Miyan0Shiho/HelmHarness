import { useEffect, useState } from 'react';
import { ArrowLeft, AtSign, Check, Copy, Pencil, Save, X } from 'lucide-react';
import { fetchWorkspaceFile } from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type { WorkspaceFilePreview } from '../../api/types.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import {
  beginWorkspaceEdit, discardWorkspaceEdit, saveWorkspaceEdit, updateWorkspaceEdit,
  useWorkspaceDrafts, workspaceDraftKey,
} from '../../stores/workspace-drafts.ts';
import { formatBytes } from '../../lib/format.ts';
import { Badge, Button } from '../ui/primitives.tsx';
import { CodeBlock, MarkdownView } from '../chat/MarkdownView.tsx';

const iconButton = 'p-1.5 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer shrink-0 disabled:opacity-40';

export function WorkspacePreview({ sessionId, path, line, revision, active }: {
  readonly sessionId: string;
  readonly path: string;
  readonly line: number | null;
  readonly revision: number;
  readonly active: boolean;
}) {
  const clear = useUiStore(s => s.clearWorkspacePreview);
  const insert = useUiStore(s => s.queueComposerInsert);
  const key = workspaceDraftKey(sessionId, path);
  const draft = useWorkspaceDrafts(s => s.drafts.get(key));
  const editing = draft !== undefined;
  const saving = draft?.status === 'saving';
  const [preview, setPreview] = useState<WorkspaceFilePreview | null>(null);
  const [svgSourceMode, setSvgSourceMode] = useState(false);
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!active) return;
    // An open editor owns the original version until the user saves or discards
    // it. A background refresh must never silently rebase its write.
    setPreview(null);
    setError(null);
    if (editing) return;
    const abort = new AbortController();
    void fetchWorkspaceFile(sessionId, path, abort.signal)
      .then(data => { if (!abort.signal.aborted) setPreview(data); })
      .catch(err => { if (!abort.signal.aborted) setError(describeError(err)); });
    return () => abort.abort();
  }, [sessionId, path, revision, editing, retry, active]);

  useEffect(() => {
    if (!copied && !saved) return;
    const timer = setTimeout(() => { setCopied(false); setSaved(false); }, 2200);
    return () => clearTimeout(timer);
  }, [copied, saved]);

  const copy = async () => {
    const text = draft?.text ?? preview?.content;
    if (text === undefined) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch { setError('复制失败，请手动选择并复制内容。'); }
  };

  const discard = () => {
    if (!draft || saving) return;
    if (draft.text !== draft.initialText && !window.confirm('放弃未保存的草稿并重新加载文件？')) return;
    discardWorkspaceEdit(key);
  };

  return (
    <div className="h-full flex flex-col" data-workspace-preview>
      <div className="px-3 py-2 border-b border-[var(--hh-border)] flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={() => clear(sessionId)}
          className="inline-flex items-center gap-1 text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] cursor-pointer shrink-0 transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>目录</span>
        </button>
        <span className="text-[var(--hh-border-strong)] select-none">/</span>
        <span className="font-mono text-[12px] text-[var(--hh-text-primary)] truncate flex-1" title={path}>{path}</span>
        {preview && (
          <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums shrink-0 hidden sm:inline">
            {formatBytes(preview.sizeBytes)}
          </span>
        )}
        {preview?.truncated && <Badge tone="warn">截断</Badge>}
        {preview?.kind === 'text' && preview.version && !preview.truncated && !editing && (
          <button
            type="button"
            onClick={() => { setSaved(false); beginWorkspaceEdit(sessionId, path, preview); }}
            title="在线编辑并保存" aria-label="编辑" className={iconButton}
          >
            <Pencil className="w-3.5 h-3.5" />
          </button>
        )}
        {draft && draft.status !== 'conflict' && (
          <>
            <Button size="xs" variant="primary" disabled={saving}
              onClick={() => { void saveWorkspaceEdit(key).then(ok => { if (ok) setSaved(true); }); }}>
              <Save className="w-3 h-3" /> {saving ? '保存中…' : '保存'}
            </Button>
            <button type="button" disabled={saving} onClick={discard} title="取消编辑" className={iconButton}>
              <X className="w-3.5 h-3.5" />
            </button>
          </>
        )}
        {(draft || preview?.content !== undefined) && (
          <button type="button" onClick={() => { void copy(); }} title={draft ? '复制草稿' : '复制文件内容'} className={iconButton}>
            {copied ? <Check className="w-3.5 h-3.5 text-[var(--hh-ok)]" /> : <Copy className="w-3.5 h-3.5" />}
          </button>
        )}
        <Button size="xs" variant="secondary" onClick={() => insert(sessionId, `@${path}`)}
          title={draft ? '引用磁盘中的文件，不含未保存的编辑' : '引用到输入框'}>
          <AtSign className="w-3 h-3" />
          引用
        </Button>
      </div>
      {saved && <div role="status" className="px-3 py-2 text-[12px] text-[var(--hh-ok)] truncate">已保存 {path}</div>}
      {draft?.error && (
        <div role="alert" className="px-3 py-2 space-y-1 text-[12px] text-[var(--hh-err)] break-words">
          <div>{draft.error}</div>
          {draft.status === 'conflict' && (
            <Button size="xs" variant="secondary" onClick={discard}>放弃草稿并重载</Button>
          )}
        </div>
      )}
      {error && (
        <div role="alert" className="p-3 text-[12px] text-[var(--hh-err)]">
          {error}
          {!editing && !preview && <Button size="xs" variant="ghost" onClick={() => setRetry(n => n + 1)}>重试</Button>}
        </div>
      )}
      {draft ? (
        <textarea
          aria-label="文件草稿" value={draft.text} readOnly={saving}
          onChange={e => { setCopied(false); updateWorkspaceEdit(key, e.target.value); }}
          spellCheck={false}
          className="w-full flex-1 min-h-0 p-3.5 bg-[var(--hh-bg-canvas)] font-mono text-[12px] leading-[1.6] text-[var(--hh-text-primary)] focus:outline-none resize-none"
        />
      ) : (
        <div className="flex-1 overflow-auto">
          {!preview && !error && (
            <div className="p-4 space-y-2.5">
              <div className="hh-skeleton h-3.5 w-3/4" />
              <div className="hh-skeleton h-3.5 w-full" />
              <div className="hh-skeleton h-3.5 w-5/6" />
              <div className="hh-skeleton h-3.5 w-2/3" />
            </div>
          )}
          {preview && (
            <>
              {preview.kind === 'image' && preview.dataUrl && (
                <div className="p-4 flex justify-center">
                  <img src={preview.dataUrl} alt={preview.name} className="max-w-full max-h-[65vh] object-contain rounded-[6px] border border-[var(--hh-border)]" />
                </div>
              )}

              {preview.kind === 'binary_unsupported' && (
                <div className="p-6 text-center text-[12px] text-[var(--hh-text-tertiary)]">
                  二进制文件暂不支持文本预览
                </div>
              )}

              {preview.kind === 'text' && preview.content !== undefined && (
                preview.mimeType === 'image/svg+xml' && preview.dataUrl && !svgSourceMode ? (
                  <div className="p-4 space-y-3">
                    <div className="flex justify-end">
                      <Button size="xs" variant="ghost" onClick={() => setSvgSourceMode(true)}>查看 XML 源码</Button>
                    </div>
                    <div className="flex justify-center p-4 rounded-[8px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)]">
                      <img src={preview.dataUrl} alt={preview.name} className="max-w-full max-h-[55vh] object-contain" />
                    </div>
                  </div>
                ) : preview.language === 'markdown' ? (
                  <div className="p-4">
                    <MarkdownView content={preview.content} />
                  </div>
                ) : (
                  <div className="h-full">
                    {preview.mimeType === 'image/svg+xml' && preview.dataUrl && (
                      <div className="px-3 pt-2 flex justify-end">
                        <Button size="xs" variant="ghost" onClick={() => setSvgSourceMode(false)}>预览矢量图</Button>
                      </div>
                    )}
                    <CodeBlock
                      bare
                      showLineNumbers
                      highlightLine={line}
                      code={preview.content}
                      language={preview.language ?? 'text'}
                    />
                  </div>
                )
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
