import React, { useCallback, useEffect, useRef, useState } from 'react';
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
  Maximize2,
} from 'lucide-react';
import { clsx } from 'clsx';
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
import { toast } from '../../stores/toast-store.ts';
import { fileToBase64, formatBytes } from '../../lib/format.ts';
import { Badge, Button, Input, ModalDialog } from '../ui/primitives.tsx';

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
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [previewPage, setPreviewPage] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
    setLightboxOpen(false);
    setPreviewPage(0);
    void load(abort.signal);
    return () => abort.abort();
  }, [sessionId, revision, load]);

  // Arrow keys step pages inside the artifact lightbox
  useEffect(() => {
    if (!lightboxOpen || !selectedArtifact || selectedArtifact.previewPages.length <= 1) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        setPreviewPage(p => Math.max(0, p - 1));
      } else if (e.key === 'ArrowRight') {
        setPreviewPage(p => Math.min(selectedArtifact.previewPages.length - 1, p + 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxOpen, selectedArtifact]);

  const handleUpload = async (fileList: FileList) => {
    if (fileList.length === 0) return;
    setBusy(true); setError(null);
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
      toast.success(`已上传 ${fileList.length} 个文件`);
      await load();
      await onFilesMutated();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length > 0) {
      void handleUpload(e.dataTransfer.files);
    }
  };

  const handleWorkspaceRef = async () => {
    const rel = refPath.trim();
    if (!rel) return;
    setBusy(true); setError(null);
    try {
      await uploadSessionFile(sessionId, { kind: 'workspace_ref', path: rel });
      setRefPath('');
      toast.success(`已引用 ${rel}`);
      await load();
      await onFilesMutated();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (file: SessionFileRecord) => {
    setBusy(true); setError(null);
    try {
      await deleteSessionFile(sessionId, file.fileId);
      toast.info(`已移除 ${file.originalName}`);
      await load();
      await onFilesMutated();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={clsx(
        'h-full overflow-y-auto relative transition-colors',
        dragging && 'bg-[var(--hh-bg-subtle)]',
      )}
      onDragOver={e => { e.preventDefault(); setDragging(true); }}
      onDragLeave={e => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDragging(false);
      }}
      onDrop={handleDrop}
      data-files-artifacts-tab
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-3 z-20 rounded-[10px] border-2 border-dashed border-[var(--hh-border-focus)] bg-[var(--hh-bg-canvas)]/90 flex flex-col items-center justify-center gap-2 text-[13px] font-medium text-[var(--hh-text-primary)]">
          <Upload className="w-5 h-5 text-[var(--hh-text-secondary)]" />
          <span>松开即可上传到当前会话</span>
        </div>
      )}

      {/* Action Header */}
      <div className="px-4 py-3 border-b border-[var(--hh-border)] space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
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
              <Upload className="w-3.5 h-3.5" /> 上传文件
            </Button>
            {caps && (
              <Badge tone="neutral">
                {caps.modelSupportsVision ? '支持图片' : '纯文本'}
              </Badge>
            )}
          </div>
          <button
            type="button"
            onClick={() => { void load(); }}
            title="刷新"
            className="p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <Input
            value={refPath}
            onChange={e => setRefPath(e.target.value)}
            placeholder="引用工作区路径，如 docs/report.md"
            className="h-7 text-[12px] font-mono"
            onKeyDown={e => { if (e.key === 'Enter') void handleWorkspaceRef(); }}
          />
          <Button size="xs" variant="secondary" disabled={busy || !refPath.trim()} onClick={() => { void handleWorkspaceRef(); }}>
            <Link2 className="w-3 h-3" /> 引用
          </Button>
        </div>

        {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}
      </div>

      {/* Inline Artifact Previewer with Lightbox Trigger */}
      {selectedArtifact && (
        <div data-artifact-preview className="px-4 py-3 border-b border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] space-y-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--hh-text-primary)] truncate">{selectedArtifact.title}</div>
              <div className="text-[11px] font-mono text-[var(--hh-text-tertiary)] truncate">
                {selectedArtifact.fileName} · {formatBytes(selectedArtifact.sizeBytes)}
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {selectedArtifact.previewPages.length > 0 && (
                <button
                  type="button"
                  onClick={() => setLightboxOpen(true)}
                  title="大图预览"
                  className="p-1 rounded-[5px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer"
                >
                  <Maximize2 className="w-3.5 h-3.5" />
                </button>
              )}
              {selectedArtifact.previewPdfPath && (
                <a
                  href={artifactPreviewPdfUrl(sessionId, selectedArtifact.artifactId)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]"
                >
                  <ExternalLink className="w-3 h-3" /> PDF
                </a>
              )}
              <button
                type="button"
                onClick={() => setSelectedArtifact(null)}
                className="text-[12px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer px-1"
              >
                收起
              </button>
            </div>
          </div>

          {selectedArtifact.previewPages.length > 0 ? (
            <div className="space-y-2">
              <button
                type="button"
                onClick={() => setLightboxOpen(true)}
                title="点击放大查看"
                className="w-full rounded-[6px] bg-[var(--hh-bg-surface)] border border-[var(--hh-border)] p-2 flex justify-center hover:border-[var(--hh-border-strong)] transition-colors cursor-zoom-in"
              >
                <img
                  data-artifact-preview-img
                  src={artifactPreviewPageUrl(sessionId, selectedArtifact.artifactId, previewPage)}
                  alt={`${selectedArtifact.title} 第 ${previewPage + 1} 页`}
                  className="max-w-full max-h-[340px] object-contain"
                />
              </button>
              {selectedArtifact.previewPages.length > 1 && (
                <div className="flex items-center justify-center gap-2 text-[12px]">
                  <Button size="xs" variant="ghost" disabled={previewPage <= 0} onClick={() => setPreviewPage(p => Math.max(0, p - 1))}>
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </Button>
                  <span className="tabular-nums text-[var(--hh-text-secondary)]">
                    {previewPage + 1} / {selectedArtifact.previewPages.length} 页
                  </span>
                  <Button size="xs" variant="ghost" disabled={previewPage >= selectedArtifact.previewPages.length - 1} onClick={() => setPreviewPage(p => Math.min(selectedArtifact.previewPages.length - 1, p + 1))}>
                    <ChevronRight className="w-3.5 h-3.5" />
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="text-[12px] text-[var(--hh-text-tertiary)]">暂无预览页，可直接导出原文件。</div>
          )}
        </div>
      )}

      {/* Deliverables */}
      <section className="border-b border-[var(--hh-border)]">
        <div className="px-4 py-2.5 text-[12px] font-medium text-[var(--hh-text-secondary)]">
          交付成果 · {artifacts.length}
        </div>
        {artifacts.length === 0 ? (
          <div className="px-4 pb-5 text-[12px] text-[var(--hh-text-tertiary)]">
            生成的文档、图表或报告会汇集在这里
          </div>
        ) : (
          <div className="divide-y divide-[var(--hh-border)]">
            {artifacts.map(art => (
              <div key={art.artifactId} data-artifact-item={art.artifactId} className="px-4 py-3 space-y-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-[13px] font-medium text-[var(--hh-text-primary)] truncate">{art.title}</span>
                  <Badge tone="neutral">{art.format.toUpperCase()}</Badge>
                </div>
                <div className="text-[11px] font-mono text-[var(--hh-text-tertiary)] truncate">
                  {art.fileName} · {formatBytes(art.sizeBytes)}
                </div>
                {art.changeSummary && (
                  <p className="m-0 text-[12px] text-[var(--hh-text-secondary)] line-clamp-2">{art.changeSummary}</p>
                )}
                <div className="flex items-center gap-3 pt-1 text-[12px]">
                  {art.previewPages.length > 0 && (
                    <button
                      type="button"
                      data-artifact-preview-btn={art.artifactId}
                      onClick={() => { setSelectedArtifact(art); setPreviewPage(0); }}
                      className="inline-flex items-center gap-1 text-[var(--hh-text-primary)] font-medium hover:underline cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5" /> 预览（{art.previewPages.length} 页）
                    </button>
                  )}
                  <a
                    href={artifactDownloadUrl(sessionId, art.artifactId)}
                    download={art.fileName}
                    className="inline-flex items-center gap-1 text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)]"
                  >
                    <Download className="w-3.5 h-3.5" /> 导出
                  </a>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Session Input Files */}
      <section>
        <div className="px-4 py-2.5 text-[12px] font-medium text-[var(--hh-text-secondary)]">
          输入文件 · {files.length}
        </div>
        {files.length === 0 ? (
          <div className="px-4 pb-5 text-[12px] text-[var(--hh-text-tertiary)]">
            拖拽文件到此面板，或在输入框粘贴上传
          </div>
        ) : (
          <div className="divide-y divide-[var(--hh-border)]">
            {files.map(file => (
              <div key={file.fileId} data-session-file={file.fileId} className="px-4 py-2.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <FileText className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                  <div className="min-w-0">
                    <div className="text-[12px] font-medium text-[var(--hh-text-primary)] truncate">{file.originalName}</div>
                    <div className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums truncate">
                      {file.source === 'workspace_ref' ? '工作区引用' : file.source === 'paste' ? '粘贴' : '上传'} · {formatBytes(file.sizeBytes)}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => { void handleDelete(file); }}
                  aria-label="移除文件"
                  className="p-1 rounded-[5px] hover:bg-[var(--hh-err-bg)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-err)] cursor-pointer shrink-0"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Full-Size Artifact Lightbox Modal */}
      <ModalDialog
        open={lightboxOpen && selectedArtifact !== null}
        onOpenChange={setLightboxOpen}
        title={selectedArtifact?.title ?? '成果预览'}
        description={
          selectedArtifact
            ? `${selectedArtifact.fileName} · ${formatBytes(selectedArtifact.sizeBytes)}`
            : undefined
        }
        maxWidth="max-w-4xl"
        footer={
          selectedArtifact && (
            <div className="w-full flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                {selectedArtifact.previewPages.length > 1 && (
                  <>
                    <Button size="xs" variant="outline" disabled={previewPage <= 0} onClick={() => setPreviewPage(p => Math.max(0, p - 1))}>
                      <ChevronLeft className="w-3.5 h-3.5" /> 上一页
                    </Button>
                    <span className="text-[12px] tabular-nums text-[var(--hh-text-secondary)]">
                      {previewPage + 1} / {selectedArtifact.previewPages.length}
                    </span>
                    <Button size="xs" variant="outline" disabled={previewPage >= selectedArtifact.previewPages.length - 1} onClick={() => setPreviewPage(p => Math.min(selectedArtifact.previewPages.length - 1, p + 1))}>
                      下一页 <ChevronRight className="w-3.5 h-3.5" />
                    </Button>
                  </>
                )}
              </div>
              <div className="flex items-center gap-2">
                {selectedArtifact.previewPdfPath && (
                  <a
                    href={artifactPreviewPdfUrl(sessionId, selectedArtifact.artifactId)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] border border-[var(--hh-border-strong)] text-[12px] text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]"
                  >
                    <ExternalLink className="w-3.5 h-3.5" /> 打开 PDF
                  </a>
                )}
                <a
                  href={artifactDownloadUrl(sessionId, selectedArtifact.artifactId)}
                  download={selectedArtifact.fileName}
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[6px] bg-[var(--hh-primary)] text-[var(--hh-primary-fg)] hover:bg-[var(--hh-primary-hover)] text-[12px] font-medium"
                >
                  <Download className="w-3.5 h-3.5" /> 导出原文件
                </a>
              </div>
            </div>
          )
        }
      >
        {selectedArtifact && selectedArtifact.previewPages.length > 0 && (
          <div className="flex items-center justify-center bg-[var(--hh-bg-subtle)] rounded-[8px] p-4 min-h-[320px]">
            <img
              src={artifactPreviewPageUrl(sessionId, selectedArtifact.artifactId, previewPage)}
              alt={`${selectedArtifact.title} 第 ${previewPage + 1} 页`}
              className="max-h-[68vh] max-w-full object-contain rounded shadow-[var(--hh-shadow-sm)]"
            />
          </div>
        )}
      </ModalDialog>
    </div>
  );
}
