import { EvidencePanel } from './EvidencePanel.tsx';
import { useMemo, useState } from 'react';
import {
  Globe,
  FileCode,
  FileText,
  ExternalLink,
  Paperclip,
  Plus,
  Trash2,
  ArrowUpRight,
  Copy,
  Check,
  Download,
  Eye,
} from 'lucide-react';
import { deleteSessionFile, sessionFileContentUrl } from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type { HistoryMessage, SessionFileRecord } from '../../api/types.ts';
import { EMPTY_DRAFT, useComposerDrafts } from '../../stores/composer-drafts.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { toast } from '../../stores/toast-store.ts';
import { formatBytes } from '../../lib/format.ts';
import { Badge, ModalDialog } from '../ui/primitives.tsx';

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

const FILE_READ_TOOLS = new Set([
  'read_file', 'read_image', 'doc_inspect', 'doc_read',
  'lsp_definition', 'lsp_references', 'lsp_implementation', 'lsp_hover',
]);
const FILE_WRITE_TOOLS = new Set([
  'write_file', 'edit', 'edit_file', 'apply_patch', 'delete_file', 'move_file',
  'doc_edit', 'doc_generate',
]);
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
  const draft = useComposerDrafts(s => s.bySession[sessionId] ?? EMPTY_DRAFT);
  const openWorkspaceFile = useUiStore(s => s.openWorkspaceFile);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<SessionFileRecord | null>(null);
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
    if (useSessionsStore.getState().activeSessionId !== sessionId
      || useComposerDrafts.getState().bySession[sessionId]?.files.some(f => f.fileId === file.fileId)) return;
    setBusyId(file.fileId);
    setError(null);
    try {
      await deleteSessionFile(sessionId, file.fileId);
      if (useSessionsStore.getState().activeSessionId !== sessionId) return;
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
      <EvidencePanel sessionId={sessionId} suggestions={workspaceSources
        .filter(file => file.actions.has('ref') || file.actions.has('read')).map(file => file.relPath)} />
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

          {/* 3. Session Attachments (preview + download + remove) */}
          {attachments.length > 0 && (
            <section>
              <div className="px-4 py-2.5 flex items-center justify-between text-[12px]">
                <span className="font-medium text-[var(--hh-text-secondary)]">会话附件</span>
                <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">{attachments.length}</span>
              </div>
              <div className="divide-y divide-[var(--hh-border)]">
                {attachments.map(file => {
                  const isImage = file.mimeType.startsWith('image/');
                  const contentUrl = sessionFileContentUrl(sessionId, file.fileId);
                  const pending = draft.files.some(f => f.fileId === file.fileId);
                  const removing = busyId === file.fileId;
                  return (
                    <div
                      key={file.fileId}
                      data-session-file={file.fileId}
                      className="px-4 py-2.5 flex items-center justify-between gap-2 hover:bg-[var(--hh-bg-hover)] transition-colors"
                    >
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        {isImage ? (
                          <button
                            type="button"
                            onClick={() => setPreviewFile(file)}
                            title="查看大图"
                            className="w-8 h-8 rounded-[5px] overflow-hidden border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] shrink-0 cursor-pointer"
                          >
                            <img src={contentUrl} alt={file.originalName} className="w-full h-full object-cover" />
                          </button>
                        ) : (
                          <Paperclip className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="text-[12px] font-medium text-[var(--hh-text-primary)] truncate" title={file.originalName}>
                            {file.originalName}
                          </div>
                          <div className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                            {file.source === 'paste' ? '粘贴' : '上传'} · {formatBytes(file.sizeBytes)}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          disabled={pending || removing}
                          title={pending ? '已添加到待发消息' : '添加到待发消息'}
                          aria-label={`添加到消息 ${file.originalName}`}
                          onClick={() => {
                            if (useSessionsStore.getState().activeSessionId !== sessionId) return;
                            if (useComposerDrafts.getState().attach(sessionId, file)) setError(null);
                            else setError('每条消息最多 20 个附件。');
                          }}
                          className="p-1 rounded hover:bg-[var(--hh-bg-muted)] text-[var(--hh-text-tertiary)] disabled:opacity-50 cursor-pointer disabled:cursor-default"
                        >
                          {pending ? <Check className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                        </button>
                        {isImage && (
                          <button
                            type="button"
                            onClick={() => setPreviewFile(file)}
                            title="预览图片"
                            className="p-1 rounded-[5px] hover:bg-[var(--hh-bg-muted)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer"
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <a
                          href={contentUrl}
                          download={file.originalName}
                          title="下载附件"
                          className="p-1 rounded-[5px] hover:bg-[var(--hh-bg-muted)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)]"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </a>
                        <button
                          type="button"
                          disabled={busyId !== null || pending}
                          title={pending ? '请先从待发消息移除附件' : '从会话中删除附件'}
                          onClick={() => { void handleRemoveAttachment(file); }}
                          aria-label={`从会话删除 ${file.originalName}`}
                          className="p-1 rounded hover:bg-[var(--hh-err-bg)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-err)] disabled:opacity-50 cursor-pointer disabled:cursor-default"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      )}

      <ModalDialog
        open={previewFile !== null}
        onOpenChange={open => { if (!open) setPreviewFile(null); }}
        title={previewFile?.originalName ?? '附件预览'}
        maxWidth="max-w-3xl"
      >
        {previewFile && (
          <div className="space-y-3">
            <div className="flex items-center justify-center bg-[var(--hh-bg-subtle)] rounded-[8px] border border-[var(--hh-border)] p-2 max-h-[70vh] overflow-auto">
              <img
                src={sessionFileContentUrl(sessionId, previewFile.fileId)}
                alt={previewFile.originalName}
                className="max-w-full max-h-[65vh] object-contain rounded-[4px]"
              />
            </div>
            <div className="flex items-center justify-between text-[12px] text-[var(--hh-text-tertiary)]">
              <span>{previewFile.mimeType} · {formatBytes(previewFile.sizeBytes)}</span>
              <a
                href={sessionFileContentUrl(sessionId, previewFile.fileId)}
                download={previewFile.originalName}
                className="inline-flex items-center gap-1 text-[var(--hh-text-primary)] hover:underline"
              >
                <Download className="w-3.5 h-3.5" /> 下载原文件
              </a>
            </div>
          </div>
        )}
      </ModalDialog>
    </div>
  );
}
