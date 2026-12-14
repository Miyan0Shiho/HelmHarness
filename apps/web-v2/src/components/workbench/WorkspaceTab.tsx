import { useCallback, useEffect, useState } from 'react';
import {
  Folder,
  FolderOpen,
  FileCode,
  FileText,
  Image as ImageIcon,
  Search,
  RefreshCw,
  ArrowLeft,
  AtSign,
  Eye,
  EyeOff,
} from 'lucide-react';
import { fetchWorkspaceFile, fetchWorkspaceTree, searchWorkspaceFiles } from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type { WorkspaceFilePreview, WorkspaceTreeEntry } from '../../api/types.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { formatBytes } from '../../lib/format.ts';
import { Badge, Button } from '../ui/primitives.tsx';
import { CodeBlock, MarkdownView } from '../chat/MarkdownView.tsx';

export function WorkspaceTab({
  sessionId,
  revision,
}: {
  readonly sessionId: string;
  readonly revision: number;
}) {
  const previewPath = useUiStore(s => s.workspacePreviewPath);
  const openWorkspaceFile = useUiStore(s => s.openWorkspaceFile);
  const queueComposerInsert = useUiStore(s => s.queueComposerInsert);

  const [showHidden, setShowHidden] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [childrenByDir, setChildrenByDir] = useState<Record<string, readonly WorkspaceTreeEntry[]>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState<{ relPath: string; name: string; kind: 'dir' | 'file' }[] | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(previewPath);
  const [preview, setPreview] = useState<WorkspaceFilePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDir = useCallback(async (dirPath: string, hidden: boolean) => {
    setLoadingDirs(prev => ({ ...prev, [dirPath]: true }));
    try {
      const res = await fetchWorkspaceTree(sessionId, dirPath, hidden);
      setChildrenByDir(prev => ({ ...prev, [dirPath]: res.entries }));
      setError(null);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setLoadingDirs(prev => ({ ...prev, [dirPath]: false }));
    }
  }, [sessionId]);

  useEffect(() => {
    setChildrenByDir({});
    setExpanded({});
    setSelectedFile(null);
    setPreview(null);
    setSearchQuery('');
    setSearchMatches(null);
    void loadDir('', showHidden);
  }, [sessionId, showHidden, loadDir]);

  useEffect(() => {
    if (revision > 0) void loadDir('', showHidden);
  }, [revision, showHidden, loadDir]);

  useEffect(() => {
    if (previewPath) setSelectedFile(previewPath);
  }, [previewPath]);

  useEffect(() => {
    if (!selectedFile) {
      setPreview(null);
      return;
    }
    const abort = new AbortController();
    setPreviewLoading(true);
    setError(null);
    void fetchWorkspaceFile(sessionId, selectedFile, abort.signal)
      .then(data => {
        if (!abort.signal.aborted) setPreview(data);
      })
      .catch(err => {
        if (!abort.signal.aborted) setError(describeError(err));
      })
      .finally(() => {
        if (!abort.signal.aborted) setPreviewLoading(false);
      });
    return () => abort.abort();
  }, [sessionId, selectedFile]);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setSearchMatches(null);
      return;
    }
    const abort = new AbortController();
    const timer = setTimeout(() => {
      void searchWorkspaceFiles(sessionId, trimmed, 50, abort.signal)
        .then(res => {
          if (!abort.signal.aborted) setSearchMatches([...res.matches]);
        })
        .catch(() => {});
    }, 150);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [sessionId, searchQuery]);

  const toggleDir = (relPath: string) => {
    const nextOpen = !expanded[relPath];
    setExpanded(prev => ({ ...prev, [relPath]: nextOpen }));
    if (nextOpen && !childrenByDir[relPath]) {
      void loadDir(relPath, showHidden);
    }
  };

  const renderTree = (dirPath: string, depth: number) => {
    const entries = childrenByDir[dirPath];
    if (!entries) return null;
    if (entries.length === 0 && depth === 0) {
      return <div className="px-3 py-8 text-center text-[12px] text-[var(--hh-text-tertiary)]">当前工作区为空</div>;
    }
    return entries.map(entry => {
      const isDir = entry.kind === 'dir';
      const isOpen = Boolean(expanded[entry.relPath]);
      const isSelected = selectedFile === entry.relPath;
      return (
        <div key={entry.relPath}>
          <button
            type="button"
            data-workspace-entry={entry.relPath}
            onClick={() => (isDir ? toggleDir(entry.relPath) : openWorkspaceFile(sessionId, entry.relPath))}
            style={{ paddingLeft: `${10 + depth * 14}px` }}
            className={`w-full flex items-center gap-1.5 pr-2 py-1 text-left text-[12px] rounded-[6px] cursor-pointer transition-colors ${
              isSelected
                ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] font-medium'
                : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]'
            }`}
          >
            {isDir ? (
              isOpen ? (
                <FolderOpen className="w-3.5 h-3.5 text-[var(--hh-text-secondary)] shrink-0" />
              ) : (
                <Folder className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
              )
            ) : entry.name.match(/\.(png|jpe?g|webp|gif|svg)$/i) ? (
              <ImageIcon className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
            ) : entry.name.endsWith('.md') ? (
              <FileText className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
            ) : (
              <FileCode className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
            )}
            <span className="truncate flex-1 font-mono">{entry.name}</span>
            {entry.sizeBytes !== undefined && (
              <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums shrink-0">
                {formatBytes(entry.sizeBytes)}
              </span>
            )}
          </button>
          {isDir && isOpen && (
            <div>
              {loadingDirs[entry.relPath] ? (
                <div style={{ paddingLeft: `${26 + depth * 14}px` }} className="py-1 text-[11px] text-[var(--hh-text-tertiary)]">
                  加载中…
                </div>
              ) : (
                renderTree(entry.relPath, depth + 1)
              )}
            </div>
          )}
        </div>
      );
    });
  };

  if (selectedFile) {
    return (
      <div className="h-full flex flex-col" data-workspace-preview>
        <div className="px-3 py-2 border-b border-[var(--hh-border)] flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setSelectedFile(null)}
            className="inline-flex items-center gap-1 text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] cursor-pointer shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>目录</span>
          </button>
          <span className="font-mono text-[12px] text-[var(--hh-text-primary)] truncate flex-1" title={selectedFile}>
            {selectedFile}
          </span>
          <Button
            size="xs"
            variant="secondary"
            onClick={() => queueComposerInsert(`@${selectedFile}`)}
            title="引用到输入框"
          >
            <AtSign className="w-3 h-3" />
            引用
          </Button>
        </div>

        <div className="flex-1 overflow-auto p-3.5">
          {previewLoading && <div className="text-[12px] text-[var(--hh-text-tertiary)]">正在读取…</div>}
          {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}
          {!previewLoading && preview && (
            <div className="space-y-2.5">
              <div className="flex items-center gap-2 flex-wrap text-[11px] text-[var(--hh-text-tertiary)] font-mono">
                <span>{formatBytes(preview.sizeBytes)}</span>
                {preview.language && <><span>·</span><span>{preview.language}</span></>}
                {preview.truncated && <Badge tone="warn">仅显示前部</Badge>}
              </div>

              {preview.kind === 'image' && preview.dataUrl && (
                <div className="p-3 rounded-[8px] bg-[var(--hh-bg-subtle)] flex justify-center">
                  <img src={preview.dataUrl} alt={preview.name} className="max-w-full max-h-[60vh] object-contain rounded" />
                </div>
              )}

              {preview.kind === 'binary_unsupported' && (
                <div className="py-4 text-[12px] text-[var(--hh-text-secondary)]">
                  二进制文件暂不支持文本预览。
                </div>
              )}

              {preview.kind === 'text' && preview.content !== undefined && (
                preview.language === 'markdown' ? (
                  <div className="py-1">
                    <MarkdownView content={preview.content} />
                  </div>
                ) : (
                  <CodeBlock code={preview.content} language={preview.language ?? 'text'} />
                )
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col" data-workspace-tab>
      <div className="p-2.5 border-b border-[var(--hh-border)] flex items-center gap-1.5 shrink-0">
        <div className="relative flex-1">
          <Search className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            placeholder="搜索文件…"
            data-workspace-search
            className="w-full h-7 pl-7 pr-2 rounded-[6px] text-[12px] bg-[var(--hh-bg-surface)] border border-[var(--hh-border)] text-[var(--hh-text-primary)] placeholder:text-[var(--hh-text-tertiary)] focus:outline-none focus:border-[var(--hh-border-strong)] transition-colors"
          />
        </div>
        <button
          type="button"
          onClick={() => setShowHidden(v => !v)}
          title={showHidden ? '隐藏点文件' : '显示隐藏文件'}
          className="p-1.5 rounded-[6px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
        >
          {showHidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
        </button>
        <button
          type="button"
          onClick={() => { void loadDir('', showHidden); }}
          title="刷新目录"
          className="p-1.5 rounded-[6px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      {error && <div role="alert" className="px-3 py-2 text-[12px] text-[var(--hh-err)]">{error}</div>}

      <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
        {searchMatches !== null ? (
          searchMatches.length === 0 ? (
            <div className="px-3 py-8 text-center text-[12px] text-[var(--hh-text-tertiary)]">未找到匹配文件</div>
          ) : (
            searchMatches.map(m => (
              <button
                key={m.relPath}
                type="button"
                onClick={() => m.kind === 'file' && setSelectedFile(m.relPath)}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[6px] text-left text-[12px] text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
              >
                {m.kind === 'dir' ? (
                  <Folder className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                ) : (
                  <FileCode className="w-3.5 h-3.5 text-[var(--hh-text-secondary)] shrink-0" />
                )}
                <span className="font-mono truncate">{m.relPath}</span>
              </button>
            ))
          )
        ) : (
          renderTree('', 0)
        )}
      </div>
    </div>
  );
}
