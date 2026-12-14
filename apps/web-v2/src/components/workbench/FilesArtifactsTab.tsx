import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Upload,
  FileText,
  Download,
  Trash2,
  Eye,
  Link2,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
} from 'lucide-react';
import {
  artifactDownloadUrl,
  artifactPreviewPageUrl,
  artifactPreviewPdfUrl,
  deleteSessionFile,
  fetchFileCapabilities,
  fetchSessionArtifacts,
  fetchSessionFiles,
  uploadSessionFile,
} from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type { FileCapabilitiesView, SessionArtifactRecord, SessionFileRecord } from '../../api/types.ts';
import { fileToBase64, formatBytes } from '../../lib/format.ts';
import { Badge, Button, Input } from '../ui/primitives.tsx';

export function FilesArtifactsTab({
  sessionId,
  revision,
  onFilesMutated,
}: {
  readonly sessionId: string;
  readonly revision: number;
  readonly onFilesMutated: () => Promise<void>;
}) {
  const [files, setFiles] = useState<SessionFileRecord[]>([]);
  const [artifacts, setArtifacts] = useState<SessionArtifactRecord[]>([]);
  const [caps, setCaps] = useState<FileCapabilitiesView | null>(null);
  const [refPath, setRefPath] = useState('');
  const [selectedArtifact, setSelectedArtifact] = useState<SessionArtifactRecord | null>(null);
  const [previewPage, setPreviewPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const [fRes, aRes, cRes] = await Promise.all([
        fetchSessionFiles(sessionId, signal),
        fetchSessionArtifacts(sessionId, signal),
        fetchFileCapabilities(signal),
      ]);
      setFiles(fRes.files);
      setArtifacts(aRes.artifacts);
      setCaps(cRes);
      setError(null);
    } catch (err) {
      if (signal?.aborted) return;
      setError(describeError(err));
    }
  }, [sessionId]);

  useEffect(() => {
    const abort = new AbortController();
    setSelectedArtifact(null);
    setPreviewPage(0);
    setNotice(null);
    void load(abort.signal);
    return () => abort.abort();
  }, [sessionId, revision, load]);

  const handleUpload = async (fileList: FileList) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      for (const file of Array.from(fileList)) {
        const dataBase64 = await fileToBase64(file);
        await uploadSessionFile(sessionId, {
          kind: 'upload',
          name: file.name,
          ...(file.type ? { mimeType: file.type } : {}),
          dataBase64,
        });
      }
      setNotice(`已上传 ${fileList.length} 个文件`);
      await load();
      await onFilesMutated();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleWorkspaceRef = async () => {
    const rel = refPath.trim();
    if (!rel) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await uploadSessionFile(sessionId, { kind: 'workspace_ref', path: rel });
      setRefPath('');
      setNotice(`已引用工作区文件：${rel}`);
      await load();
      await onFilesMutated();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (fileId: string) => {
    setBusy(true);
    setError(null);
    try {
      await deleteSessionFile(sessionId, fileId);
      await load();
      await onFilesMutated();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto p-3 space-y-4" data-files-artifacts-tab>
      {/* Top Controls */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={e => {
              if (e.target.files?.length) void handleUpload(e.target.files);
              e.target.value = '';
            }}
          />
          <Button size="xs" variant="primary" disabled={busy} onClick={() => fileInputRef.current?.click()}>
            <Upload className="w-3.5 h-3.5" />
            上传文件
          </Button>
          {caps && (
            <Badge tone={caps.modelSupportsVision ? 'ok' : 'neutral'}>
              {caps.modelSupportsVision ? '视觉支持' : '纯文本模型'}
            </Badge>
          )}
        </div>
        <button
          type="button"
          onClick={() => { void load(); }}
          title="刷新"
          className="p-1.5 rounded-md text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Quick workspace ref input */}
      <div className="flex items-center gap-1.5">
        <Input
          value={refPath}
          onChange={e => setRefPath(e.target.value)}
          placeholder="引用工作区相对路径，如 docs/paper.docx"
          className="h-8 text-xs font-mono"
          onKeyDown={e => { if (e.key === 'Enter') void handleWorkspaceRef(); }}
        />
        <Button size="xs" variant="secondary" disabled={busy || !refPath.trim()} onClick={() => { void handleWorkspaceRef(); }}>
          <Link2 className="w-3.5 h-3.5" />
          引用
        </Button>
      </div>

      {error && <div role="alert" className="text-xs text-[var(--hh-err)]">{error}</div>}
      {notice && <div role="status" className="text-xs text-[var(--hh-ok)]">{notice}</div>}

      {/* Inline Artifact Previewer */}
      {selectedArtifact && (
        <div
          data-artifact-preview
          className="rounded-xl border border-[var(--hh-accent-border)] bg-[var(--hh-bg-surface)] overflow-hidden space-y-2 p-3"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-[var(--hh-text-primary)] truncate">
                {selectedArtifact.title}
              </div>
              <div className="text-[11px] font-mono text-[var(--hh-text-tertiary)] truncate">
                {selectedArtifact.fileName} · {formatBytes(selectedArtifact.sizeBytes)}
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {selectedArtifact.previewPdfPath && (
                <a
                  href={artifactPreviewPdfUrl(sessionId, selectedArtifact.artifactId)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[var(--hh-border)] text-[11px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)]"
                >
                  <ExternalLink className="w-3 h-3" /> PDF
                </a>
              )}
              <Button size="xs" variant="ghost" onClick={() => setSelectedArtifact(null)}>收起</Button>
            </div>
          </div>

          {selectedArtifact.previewPages.length > 0 ? (
            <div className="space-y-2">
              <div className="rounded-lg border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] p-2 flex justify-center">
                <img
                  data-artifact-preview-img
                  src={artifactPreviewPageUrl(sessionId, selectedArtifact.artifactId, previewPage)}
                  alt={`${selectedArtifact.title} 第 ${previewPage + 1} 页`}
                  className="max-w-full max-h-[380px] object-contain rounded"
                />
              </div>
              {selectedArtifact.previewPages.length > 1 && (
                <div className="flex items-center justify-center gap-2 text-xs">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={previewPage <= 0}
                    onClick={() => setPreviewPage(p => Math.max(0, p - 1))}
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </Button>
                  <span className="tabular-nums text-[var(--hh-text-secondary)]">
                    {previewPage + 1} / {selectedArtifact.previewPages.length} 页
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={previewPage >= selectedArtifact.previewPages.length - 1}
                    onClick={() => setPreviewPage(p => Math.min(selectedArtifact.previewPages.length - 1, p + 1))}
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="text-xs text-[var(--hh-text-tertiary)] py-2">
              该成果暂无渲染预览页，请点击下方下载查看原文件。
            </div>
          )}
        </div>
      )}

      {/* Deliverables / Artifacts Section */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold text-[var(--hh-text-secondary)] uppercase tracking-wider m-0">
            交付成果 ({artifacts.length})
          </h3>
        </div>
        {artifacts.length === 0 ? (
          <div className="p-3.5 rounded-xl border border-dashed border-[var(--hh-border)] text-center text-xs text-[var(--hh-text-tertiary)]">
            Agent 生成文档、图表或修订稿后将自动汇集于此，支持多页预览与导出。
          </div>
        ) : (
          <div className="space-y-2">
            {artifacts.map(art => (
              <div
                key={art.artifactId}
                data-artifact-item={art.artifactId}
                className="p-3 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] space-y-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--hh-text-primary)] truncate">{art.title}</div>
                    <div className="text-[11px] font-mono text-[var(--hh-text-tertiary)] truncate">
                      {art.fileName} · {formatBytes(art.sizeBytes)}
                    </div>
                  </div>
                  <Badge tone="accent">{art.format.toUpperCase()}</Badge>
                </div>
                {art.changeSummary && (
                  <p className="m-0 text-xs text-[var(--hh-text-secondary)] line-clamp-3">{art.changeSummary}</p>
                )}
                <div className="flex items-center gap-1.5 flex-wrap">
                  {art.previewPages.length > 0 && (
                    <Button
                      size="xs"
                      variant="secondary"
                      data-artifact-preview-btn={art.artifactId}
                      onClick={() => {
                        setSelectedArtifact(art);
                        setPreviewPage(0);
                      }}
                    >
                      <Eye className="w-3 h-3" />
                      预览 ({art.previewPages.length} 页)
                    </Button>
                  )}
                  <a
                    href={artifactDownloadUrl(sessionId, art.artifactId)}
                    download={art.fileName}
                    className="inline-flex items-center gap-1 h-7 px-2 rounded-lg border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] text-xs text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-muted)]"
                  >
                    <Download className="w-3 h-3" />
                    导出
                  </a>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Session Input Files Section */}
      <section className="space-y-2">
        <h3 className="text-xs font-semibold text-[var(--hh-text-secondary)] uppercase tracking-wider m-0">
          会话输入文件 ({files.length})
        </h3>
        {files.length === 0 ? (
          <div className="p-3 rounded-xl border border-dashed border-[var(--hh-border)] text-center text-xs text-[var(--hh-text-tertiary)]">
            暂无输入文件，可在输入框直接拖拽/粘贴或点击上方上传。
          </div>
        ) : (
          <div className="space-y-1.5">
            {files.map(file => (
              <div
                key={file.fileId}
                data-session-file={file.fileId}
                className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border border-[var(--hh-border)] bg-[var(--hh-bg-surface)]"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <FileText className="w-3.5 h-3.5 text-[var(--hh-accent)] shrink-0" />
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-[var(--hh-text-primary)] truncate">{file.originalName}</div>
                    <div className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums truncate">
                      {file.source === 'workspace_ref' ? '工作区引用' : file.source === 'paste' ? '剪贴板粘贴' : '上传'} · {formatBytes(file.sizeBytes)}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => { void handleDelete(file.fileId); }}
                  aria-label="删除文件"
                  className="p-1 rounded hover:bg-[var(--hh-err-bg)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-err)] cursor-pointer shrink-0"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
