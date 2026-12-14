import { useMemo, useState } from 'react';
import {
  Globe,
  FileCode,
  FileText,
  ExternalLink,
  Paperclip,
  Trash2,
  ArrowUpRight,
  Copy,
  Check,
} from 'lucide-react';
import { deleteSessionFile } from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type { HistoryMessage, SessionFileRecord } from '../../api/types.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { toast } from '../../stores/toast-store.ts';
import { formatBytes } from '../../lib/format.ts';
import { Badge } from '../ui/primitives.tsx';

interface WebSource {
  readonly url: string;
  readonly host: string;
  readonly title: string;
  readonly kind: 'search' | 'fetch' | 'browser';
}

interface WorkspaceSource {
  readonly relPath: string;
  readonly actions: Set<'read' | 'write' | 'ref'>;
}

const FILE_READ_TOOLS = new Set(['read_file', 'read_image', 'doc_inspect', 'doc_read', 'lsp_definition', 'lsp_references', 'lsp_implementation', 'lsp_hover']);
const FILE_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch', 'doc_edit', 'doc_generate']);
const WEB_TOOLS = new Set(['web_search', 'web_fetch', 'browser_navigate', 'browser_open_tab']);

function safeParse(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch { /* ignore */ }
  return null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function extractSources(
  messages: readonly HistoryMessage[],
  sessionFiles: readonly SessionFileRecord[],
): {
  readonly webSources: readonly WebSource[];
  readonly workspaceSources: readonly WorkspaceSource[];
  readonly attachments: readonly SessionFileRecord[];
} {
  const webMap = new Map<string, WebSource>();
  const wsMap = new Map<string, WorkspaceSource>();

  const addWeb = (url: string, title: string | undefined, kind: WebSource['kind']) => {
    const cleaned = url.trim().replace(/[),.;]+$/, '');
    if (!/^https?:\/\//i.test(cleaned)) return;
    if (!webMap.has(cleaned)) {
      webMap.set(cleaned, {
        url: cleaned,
        host: hostOf(cleaned),
        title: title?.trim() || hostOf(cleaned),
        kind,
      });
    }
  };

  const addWs = (path: string, action: 'read' | 'write' | 'ref') => {
    const cleaned = path.trim().replace(/^\.\//, '');
    if (!cleaned || cleaned.startsWith('/') || cleaned.includes('..')) return;
    const existing = wsMap.get(cleaned);
    if (existing) {
      existing.actions.add(action);
    } else {
      wsMap.set(cleaned, { relPath: cleaned, actions: new Set([action]) });
    }
  };

  // Map toolCallId -> toolName so we can inspect web_search / web_fetch tool results for returned URLs
  const callNameById = new Map<string, string>();

  for (const msg of messages) {
    if (msg.role === 'assistant') {
      for (const call of msg.toolCalls) {
        callNameById.set(call.id, call.name);
        const args = safeParse(call.argumentsJson);
        if (!args) continue;

        if (FILE_READ_TOOLS.has(call.name) || FILE_WRITE_TOOLS.has(call.name)) {
          const p = args.path ?? args.filePath ?? args.relPath;
          if (typeof p === 'string') {
            addWs(p, FILE_WRITE_TOOLS.has(call.name) ? 'write' : 'read');
          }
        }

        if (WEB_TOOLS.has(call.name)) {
          const url = args.url;
          if (typeof url === 'string') {
            addWeb(
              url,
              typeof args.title === 'string' ? args.title : undefined,
              call.name.startsWith('browser_') ? 'browser' : 'fetch',
            );
          }
        }
      }
    } else if (msg.role === 'tool') {
      const toolName = callNameById.get(msg.toolCallId);
      if (toolName === 'web_search' || toolName === 'web_fetch') {
        // Parse structured markdown links [title](https://...) first, then bare URLs
        const mdLinkRe = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
        let m: RegExpExecArray | null;
        while ((m = mdLinkRe.exec(msg.content)) !== null) {
          addWeb(m[2]!, m[1], toolName === 'web_search' ? 'search' : 'fetch');
        }
        const bareRe = /https?:\/\/[^\s"'<>)\]]+/g;
        while ((m = bareRe.exec(msg.content)) !== null) {
          addWeb(m[0], undefined, toolName === 'web_search' ? 'search' : 'fetch');
        }
      }
    }
  }

  const attachments: SessionFileRecord[] = [];
  for (const f of sessionFiles) {
    if (f.source === 'workspace_ref' && f.workspaceRelPath) {
      addWs(f.workspaceRelPath, 'ref');
    } else {
      attachments.push(f);
    }
  }

  return {
    webSources: [...webMap.values()],
    workspaceSources: [...wsMap.values()],
    attachments,
  };
}

export function SourcesTab({
  sessionId,
  onFilesMutated,
}: {
  readonly sessionId: string;
  readonly onFilesMutated: () => Promise<void>;
}) {
  const messages = useSessionsStore(s => s.messages);
  const sessionFiles = useSessionsStore(s => s.sessionFiles);
  const openWorkspaceFile = useUiStore(s => s.openWorkspaceFile);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { webSources, workspaceSources, attachments } = useMemo(
    () => extractSources(messages, sessionFiles),
    [messages, sessionFiles],
  );

  const totalCount = webSources.length + workspaceSources.length + attachments.length;

  const copyUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
      setTimeout(() => setCopiedUrl(prev => (prev === url ? null : prev)), 1500);
    } catch { /* ignore */ }
  };

  const handleRemoveAttachment = async (file: SessionFileRecord) => {
    setBusyId(file.fileId);
    setError(null);
    try {
      await deleteSessionFile(sessionId, file.fileId);
      toast.info(`已移除 ${file.originalName}`);
      await onFilesMutated();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto" data-sources-tab>
      {error && (
        <div role="alert" className="px-4 py-2 text-[12px] text-[var(--hh-err)] border-b border-[var(--hh-border)]">
          {error}
        </div>
      )}

      {totalCount === 0 ? (
        <div className="px-5 py-16 text-center space-y-2">
          <div className="text-[13px] font-medium text-[var(--hh-text-secondary)]">暂无来源记录</div>
          <p className="m-0 text-[12px] text-[var(--hh-text-tertiary)] leading-relaxed">
            本会话检索过的网页、读取或引用的工作区文件会自动汇集于此。
          </p>
        </div>
      ) : (
        <div className="divide-y divide-[var(--hh-border)]">
          {/* 1. Web Sources */}
          {webSources.length > 0 && (
            <section>
              <div className="px-4 py-2.5 flex items-center justify-between text-[12px]">
                <span className="font-medium text-[var(--hh-text-secondary)]">网页来源</span>
                <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">{webSources.length}</span>
              </div>
              <div className="divide-y divide-[var(--hh-border)]">
                {webSources.map(src => (
                  <div
                    key={src.url}
                    data-source-web
                    className="group px-4 py-2.5 flex items-start justify-between gap-2 hover:bg-[var(--hh-bg-hover)] transition-colors"
                  >
                    <a
                      href={src.url}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="flex items-start gap-2.5 min-w-0 flex-1"
                    >
                      <Globe className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] mt-0.5 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-[12px] font-medium text-[var(--hh-text-primary)] truncate group-hover:underline">
                          {src.title}
                        </div>
                        <div className="text-[11px] font-mono text-[var(--hh-text-tertiary)] truncate">
                          {src.host}
                        </div>
                      </div>
                    </a>
                    <div className="flex items-center gap-0.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => { void copyUrl(src.url); }}
                        title="复制链接"
                        className="opacity-0 group-hover:opacity-100 p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-muted)] cursor-pointer transition-opacity"
                      >
                        {copiedUrl === src.url ? <Check className="w-3 h-3 text-[var(--hh-ok)]" /> : <Copy className="w-3 h-3" />}
                      </button>
                      <a
                        href={src.url}
                        target="_blank"
                        rel="noreferrer noopener"
                        title="新标签打开"
                        className="p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)]"
                      >
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* 2. Workspace Files Referenced / Read / Modified */}
          {workspaceSources.length > 0 && (
            <section>
              <div className="px-4 py-2.5 flex items-center justify-between text-[12px]">
                <span className="font-medium text-[var(--hh-text-secondary)]">工作区文件</span>
                <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">{workspaceSources.length}</span>
              </div>
              <div className="divide-y divide-[var(--hh-border)]">
                {workspaceSources.map(item => {
                  const tag = item.actions.has('write')
                    ? '已修改'
                    : item.actions.has('ref')
                      ? '已引用'
                      : '已读取';
                  return (
                    <button
                      key={item.relPath}
                      type="button"
                      data-source-file={item.relPath}
                      onClick={() => openWorkspaceFile(sessionId, item.relPath)}
                      className="group w-full px-4 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-[var(--hh-bg-hover)] transition-colors cursor-pointer"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {item.relPath.endsWith('.md') ? (
                          <FileText className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                        ) : (
                          <FileCode className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                        )}
                        <span className="font-mono text-[12px] text-[var(--hh-text-primary)] truncate" title={item.relPath}>
                          {item.relPath}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Badge tone="neutral">{tag}</Badge>
                        <ArrowUpRight className="w-3 h-3 text-[var(--hh-text-tertiary)] opacity-0 group-hover:opacity-100 transition-opacity" />
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* 3. Session Attachments (read-only ledger + remove, zero upload form) */}
          {attachments.length > 0 && (
            <section>
              <div className="px-4 py-2.5 flex items-center justify-between text-[12px]">
                <span className="font-medium text-[var(--hh-text-secondary)]">会话附件</span>
                <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">{attachments.length}</span>
              </div>
              <div className="divide-y divide-[var(--hh-border)]">
                {attachments.map(file => (
                  <div
                    key={file.fileId}
                    data-session-file={file.fileId}
                    className="px-4 py-2.5 flex items-center justify-between gap-2"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Paperclip className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                      <div className="min-w-0">
                        <div className="text-[12px] font-medium text-[var(--hh-text-primary)] truncate">{file.originalName}</div>
                        <div className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                          {file.source === 'paste' ? '粘贴' : '上传'} · {formatBytes(file.sizeBytes)}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={busyId === file.fileId}
                      onClick={() => { void handleRemoveAttachment(file); }}
                      aria-label={`移除 ${file.originalName}`}
                      className="p-1 rounded-[5px] hover:bg-[var(--hh-err-bg)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-err)] cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
