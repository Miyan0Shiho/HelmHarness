import { useCallback, useEffect, useState } from 'react';
import {
  Folder,
  FolderOpen,
  FileCode,
  FileText,
  Image as ImageIcon,
  Search,
  RefreshCw,
  AtSign,
  Eye,
  EyeOff,
  ChevronRight,
  ChevronDown,
  GitBranch,
} from 'lucide-react';
import {
  fetchWorkspaceGit,
  fetchWorkspaceTree,
  grepWorkspaceFiles,
  searchWorkspaceFiles,
} from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type { WorkspaceGitView, WorkspaceGrepResult, WorkspaceTreeEntry } from '../../api/types.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { formatBytes } from '../../lib/format.ts';
import { Badge } from '../ui/primitives.tsx';
import { DiffView } from '../ui/DiffView.tsx';
import { WorkspacePreview } from './WorkspacePreview.tsx';

export function WorkspaceTab({
  sessionId,
  revision,
}: {
  readonly sessionId: string;
  readonly revision: number;
}) {
  const selection = useUiStore(s => s.workspacePreviewBySession[sessionId]);
  const openWorkspaceFile = useUiStore(s => s.openWorkspaceFile);
  const queueComposerInsert = useUiStore(s => s.queueComposerInsert);

  const [mode, setMode] = useState<'files' | 'grep' | 'git'>('files');
  const [showHidden, setShowHidden] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [childrenByDir, setChildrenByDir] = useState<Record<string, readonly WorkspaceTreeEntry[]>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState<{ relPath: string; name: string; kind: 'dir' | 'file' }[] | null>(null);
  const [grepQuery, setGrepQuery] = useState('');
  const [grepResult, setGrepResult] = useState<WorkspaceGrepResult | null>(null);
  const [grepLoading, setGrepLoading] = useState(false);
  const [gitView, setGitView] = useState<WorkspaceGitView | null>(null);
  const [gitSelectedPath, setGitSelectedPath] = useState<string | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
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
    setSearchQuery('');
    setSearchMatches(null);
    void loadDir('', showHidden);
  }, [sessionId, showHidden, loadDir]);

  const loadGit = useCallback(async (diffPath?: string, signal?: AbortSignal) => {
    setGitLoading(true);
    try {
      const res = await fetchWorkspaceGit(sessionId, diffPath, signal);
      if (!signal?.aborted) {
        setGitView(res);
        setError(null);
      }
    } catch (err) {
      if (!signal?.aborted) setError(describeError(err));
    } finally {
      if (!signal?.aborted) setGitLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    if (revision > 0) {
      void loadDir('', showHidden);
      for (const [dir, isOpen] of Object.entries(expanded)) {
        if (isOpen) void loadDir(dir, showHidden);
      }
      if (mode === 'git') void loadGit(gitSelectedPath ?? undefined);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision, showHidden, loadDir]);

  useEffect(() => {
    if (mode !== 'git') return;
    const abort = new AbortController();
    void loadGit(gitSelectedPath ?? undefined, abort.signal);
    return () => abort.abort();
  }, [mode, gitSelectedPath, loadGit]);

  useEffect(() => {
    if (mode !== 'grep') return;
    const q = grepQuery.trim();
    if (!q) { setGrepResult(null); return; }
    const abort = new AbortController();
    setGrepLoading(true);
    const timer = setTimeout(() => {
      void grepWorkspaceFiles(sessionId, q, { limit: 100, signal: abort.signal })
        .then(res => { if (!abort.signal.aborted) setGrepResult(res); })
        .catch(() => {})
        .finally(() => { if (!abort.signal.aborted) setGrepLoading(false); });
    }, 180);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [mode, grepQuery, sessionId]);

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
      return <div className="px-3 py-10 text-center text-[12px] text-[var(--hh-text-tertiary)]">当前工作区为空</div>;
    }
    return entries.map(entry => {
      const isDir = entry.kind === 'dir';
      const isOpen = Boolean(expanded[entry.relPath]);
      return (
        <div key={entry.relPath}>
          <div
            className="group flex items-center rounded-[6px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] transition-colors"
          >
            <button
              type="button"
              data-workspace-entry={entry.relPath}
              onClick={() => (isDir ? toggleDir(entry.relPath) : openWorkspaceFile(sessionId, entry.relPath))}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              className="flex-1 min-w-0 flex items-center gap-1.5 pr-1.5 py-1.5 text-left text-[12px] cursor-pointer"
            >
              {isDir ? (
                <>
                  {isOpen ? (
                    <ChevronDown className="w-3 h-3 text-[var(--hh-text-tertiary)] shrink-0" />
                  ) : (
                    <ChevronRight className="w-3 h-3 text-[var(--hh-text-tertiary)] shrink-0" />
                  )}
                  {isOpen ? (
                    <FolderOpen className="w-3.5 h-3.5 text-[var(--hh-text-secondary)] shrink-0" />
                  ) : (
                    <Folder className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                  )}
                </>
              ) : (
                <>
                  <span className="w-3 shrink-0" />
                  {entry.name.match(/\.(png|jpe?g|webp|gif|svg)$/i) ? (
                    <ImageIcon className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                  ) : entry.name.endsWith('.md') ? (
                    <FileText className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                  ) : (
                    <FileCode className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                  )}
                </>
              )}
              <span className="truncate flex-1 font-mono">{entry.name}</span>
              {entry.sizeBytes !== undefined && (
                <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums shrink-0 group-hover:hidden">
                  {formatBytes(entry.sizeBytes)}
                </span>
              )}
            </button>
            {!isDir && (
              <button
                type="button"
                onClick={() => queueComposerInsert(sessionId, `@${entry.relPath}`)}
                title={`引用 @${entry.relPath} 到输入框`}
                aria-label={`引用 ${entry.relPath}`}
                className="hidden group-hover:inline-flex items-center justify-center p-1 mr-1 rounded-[4px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-muted)] cursor-pointer shrink-0"
              >
                <AtSign className="w-3 h-3" />
              </button>
            )}
          </div>
          {isDir && isOpen && (
            <div>
              {loadingDirs[entry.relPath] ? (
                <div style={{ paddingLeft: `${26 + depth * 14}px` }} className="py-1.5 space-y-1.5 pr-4">
                  <div className="hh-skeleton h-3 w-2/3" />
                  <div className="hh-skeleton h-3 w-1/2" />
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

  if (selection) {
    return (
      <WorkspacePreview
        key={JSON.stringify([sessionId, selection.path])}
        sessionId={sessionId}
        path={selection.path}
        line={selection.line}
        revision={revision}
      />
    );
  }

  return (
    <div className="h-full flex flex-col" data-workspace-tab>
      {/* Mode Switcher: Files / Full-Text Grep / Git Changes */}
      <div className="px-2.5 pt-2 pb-1.5 border-b border-[var(--hh-border)] flex items-center gap-1 shrink-0">
        {([
          { id: 'files', label: '文件' },
          { id: 'grep', label: '全文搜索' },
          { id: 'git', label: gitView?.files.length ? `Git (${gitView.files.length})` : 'Git' },
        ] as const).map(tab => (
          <button
            key={tab.id}
            type="button"
            data-workspace-mode={tab.id}
            onClick={() => setMode(tab.id)}
            className={`px-2 py-1 rounded-[5px] text-[11.5px] font-medium cursor-pointer transition-colors ${
              mode === tab.id
                ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)]'
                : 'text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {mode === 'grep' ? (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="p-2.5 border-b border-[var(--hh-border)] shrink-0">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={grepQuery}
                onChange={e => setGrepQuery(e.target.value)}
                placeholder="在工作区代码中搜索文本或正则…"
                data-workspace-grep
                className="w-full h-7 pl-7 pr-2 rounded-[6px] text-[12px] bg-[var(--hh-bg-surface)] border border-[var(--hh-border)] text-[var(--hh-text-primary)] placeholder:text-[var(--hh-text-tertiary)] focus:outline-none focus:border-[var(--hh-border-strong)]"
              />
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-1.5 space-y-1">
            {grepLoading && <div className="px-3 py-6 text-center text-[12px] text-[var(--hh-text-tertiary)]">检索中…</div>}
            {!grepLoading && grepResult && grepResult.matches.length === 0 && (
              <div className="px-3 py-8 text-center text-[12px] text-[var(--hh-text-tertiary)]">未找到匹配内容</div>
            )}
            {!grepLoading && grepResult?.matches.map((m, idx) => (
              <button
                key={`${m.path}:${m.line}:${idx}`}
                type="button"
                onClick={() => openWorkspaceFile(sessionId, m.path, m.line)}
                className="w-full text-left px-2.5 py-1.5 rounded-[6px] hover:bg-[var(--hh-bg-hover)] cursor-pointer space-y-0.5"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-[var(--hh-link)]">
                  <span className="truncate">{m.path}</span>
                  <span className="shrink-0 tabular-nums opacity-75">:{m.line}</span>
                </div>
                <div className="font-mono text-[11.5px] text-[var(--hh-text-secondary)] truncate">{m.text}</div>
              </button>
            ))}
          </div>
        </div>
      ) : mode === 'git' ? (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="px-3 py-2 border-b border-[var(--hh-border)] flex items-center justify-between gap-2 shrink-0 text-[12px]">
            <span className="inline-flex items-center gap-1.5 text-[var(--hh-text-secondary)] truncate">
              <GitBranch className="w-3.5 h-3.5 shrink-0" />
              <span className="font-mono truncate">{gitView?.branch ?? (gitView?.isGitRepo ? 'HEAD' : '非 Git 仓库')}</span>
            </span>
            <button
              type="button"
              onClick={() => { void loadGit(gitSelectedPath ?? undefined); }}
              className="p-1 rounded hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-2">
            {gitLoading && !gitView && <div className="py-8 text-center text-[12px] text-[var(--hh-text-tertiary)]">加载 Git 状态…</div>}
            {gitView && !gitView.isGitRepo && (
              <div className="py-8 text-center text-[12px] text-[var(--hh-text-tertiary)]">当前工作区不是 Git 仓库</div>
            )}
            {gitView && gitView.isGitRepo && gitView.files.length === 0 && (
              <div className="py-8 text-center text-[12px] text-[var(--hh-text-tertiary)]">工作区干净，暂无未提交改动</div>
            )}
            {gitView && gitView.files.length > 0 && (
              <div className="space-y-1">
                {gitView.files.map(f => (
                  <div
                    key={f.path}
                    className={`flex items-center justify-between gap-2 px-2 py-1.5 rounded-[6px] text-[12px] cursor-pointer ${
                      gitSelectedPath === f.path ? 'bg-[var(--hh-bg-active)]' : 'hover:bg-[var(--hh-bg-hover)]'
                    }`}
                    onClick={() => setGitSelectedPath(prev => (prev === f.path ? null : f.path))}
                  >
                    <span className="font-mono truncate text-[var(--hh-text-primary)]">{f.path}</span>
                    <Badge tone={f.status === 'deleted' ? 'err' : f.status === 'added' || f.status === 'untracked' ? 'ok' : 'warn'}>
                      {f.status}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
            {gitView?.diff && gitSelectedPath && (
              <div className="rounded-[6px] border border-[var(--hh-border)] overflow-hidden">
                <DiffView diff={gitView.diff} maxHeight="max-h-[48vh]" />
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="p-2.5 border-b border-[var(--hh-border)] flex items-center gap-1.5 shrink-0">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder="按文件名筛选…"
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
                  <div
                    key={m.relPath}
                    className="group flex items-center rounded-[6px] hover:bg-[var(--hh-bg-hover)] transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => m.kind === 'file' && openWorkspaceFile(sessionId, m.relPath)}
                      className="flex-1 min-w-0 flex items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-[var(--hh-text-primary)] cursor-pointer"
                    >
                      {m.kind === 'dir' ? (
                        <Folder className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                      ) : (
                        <FileCode className="w-3.5 h-3.5 text-[var(--hh-text-secondary)] shrink-0" />
                      )}
                      <span className="font-mono truncate">{m.relPath}</span>
                    </button>
                    {m.kind === 'file' && (
                      <button
                        type="button"
                        onClick={() => queueComposerInsert(sessionId, `@${m.relPath}`)}
                        title={`引用 @${m.relPath}`}
                        className="hidden group-hover:inline-flex p-1 mr-1 rounded-[4px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-muted)] cursor-pointer shrink-0"
                      >
                        <AtSign className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                ))
              )
            ) : (
              renderTree('', 0)
            )}
          </div>
        </>
      )}
    </div>
  );
}
