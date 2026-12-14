import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, DragEvent, ClipboardEvent, ReactNode } from 'react'
import { Button, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'

interface SessionFileRecord {
  readonly fileId: string
  readonly source: 'upload' | 'paste' | 'workspace_ref'
  readonly originalName: string
  readonly workspaceRelPath: string | null
  readonly mimeType: string
  readonly format: string
  readonly sizeBytes: number
  readonly createdAt: number
}

interface SessionArtifactRecord {
  readonly artifactId: string
  readonly runId: string | null
  readonly title: string
  readonly fileName: string
  readonly format: string
  readonly mimeType: string
  readonly workspaceRelPath: string | null
  readonly sizeBytes: number
  readonly changeSummary: string
  readonly previewPages: readonly string[]
  readonly previewPdfPath: string | null
  readonly createdAt: number
}

interface CapabilitiesView {
  readonly modelSupportsVision: boolean
  readonly maxUploadBytes: number
  readonly dependencies: {
    readonly commands: Record<string, boolean>
    readonly pythonPackages: Record<string, boolean>
  }
}

const body: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
  width: 'min(760px, calc(100vw - 48px))',
  maxWidth: '100%',
  maxHeight: '78vh',
  overflowY: 'auto',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 13,
  lineHeight: 1.5,
}
const card: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
  padding: 12,
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 10,
  background: 'var(--dsw-alias-bg-layer-2)',
}
const row: CSSProperties = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }
const hint: CSSProperties = { margin: 0, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }
const mono: CSSProperties = { fontFamily: 'var(--ds-font-family-code)', fontSize: 12, overflowWrap: 'anywhere' }

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const idx = result.indexOf(',')
      resolve(idx >= 0 ? result.slice(idx + 1) : result)
    }
    reader.onerror = () => reject(new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

function formatBytes(n: number): string {
  if (n < 1024) return `${String(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`
}

export function FilesArtifactsControl({ sessionId }: { readonly sessionId: string }): ReactNode {
  const [open, setOpen] = useState(false)
  const [files, setFiles] = useState<SessionFileRecord[]>([])
  const [artifacts, setArtifacts] = useState<SessionArtifactRecord[]>([])
  const [caps, setCaps] = useState<CapabilitiesView>()
  const [workspaceRefPath, setWorkspaceRefPath] = useState('')
  const [previewArtifact, setPreviewArtifact] = useState<SessionArtifactRecord>()
  const [dragging, setDragging] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const inputRef = useRef<HTMLInputElement | null>(null)

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const [filesRes, artRes, capRes] = await Promise.all([
        fetch(`/api/sessions/${encodeURIComponent(sessionId)}/files`, { headers: { accept: 'application/json' }, signal }),
        fetch(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts`, { headers: { accept: 'application/json' }, signal }),
        fetch('/api/files/capabilities', { headers: { accept: 'application/json' }, signal }),
      ])
      if (filesRes.ok) setFiles(((await filesRes.json()) as { files: SessionFileRecord[] }).files)
      if (artRes.ok) setArtifacts(((await artRes.json()) as { artifacts: SessionArtifactRecord[] }).artifacts)
      if (capRes.ok) setCaps((await capRes.json()) as CapabilitiesView)
      setError(undefined)
    } catch (err) {
      if (signal?.aborted) return
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [sessionId])

  useEffect(() => {
    setOpen(false)
    setFiles([])
    setArtifacts([])
    setPreviewArtifact(undefined)
    setError(undefined)
    setNotice(undefined)
  }, [sessionId])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    void load(controller.signal)
    return () => { controller.abort() }
  }, [open, load])

  const uploadBrowserFiles = async (list: FileList | File[], kind: 'upload' | 'paste'): Promise<void> => {
    const arr = Array.from(list)
    if (arr.length === 0) return
    setBusy(true); setError(undefined); setNotice(undefined)
    try {
      const items = await Promise.all(arr.map(async file => ({
        kind,
        name: file.name || (kind === 'paste' ? `pasted-${String(Date.now())}.png` : 'upload.bin'),
        mimeType: file.type || undefined,
        dataBase64: await fileToBase64(file),
      })))
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/files`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ items }),
      })
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: { message?: string } }
        throw new Error(errBody.error?.message ?? `HTTP ${String(res.status)}`)
      }
      setNotice(`已添加 ${String(arr.length)} 个文件`)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const addWorkspaceRef = async (): Promise<void> => {
    if (workspaceRefPath.trim() === '') return
    setBusy(true); setError(undefined); setNotice(undefined)
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/files`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ items: [{ kind: 'workspace_ref', path: workspaceRefPath.trim() }] }),
      })
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: { message?: string } }
        throw new Error(errBody.error?.message ?? `HTTP ${String(res.status)}`)
      }
      setWorkspaceRefPath('')
      setNotice('已关联工作区文件')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const removeFile = async (fileId: string): Promise<void> => {
    setBusy(true); setError(undefined)
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' })
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    setDragging(false)
    if (event.dataTransfer.files.length > 0) {
      void uploadBrowserFiles(event.dataTransfer.files, 'upload')
    }
  }

  const onPaste = (event: ClipboardEvent<HTMLDivElement>): void => {
    const images: File[] = []
    for (const item of Array.from(event.clipboardData.items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile()
        if (f !== null) images.push(f)
      }
    }
    if (images.length > 0) {
      event.preventDefault()
      void uploadBrowserFiles(images, 'paste')
    }
  }

  return (
    <>
      <Button size="sm" variant="ghost" data-helm-files onClick={() => setOpen(true)} title="上传文件、关联工作区文件与查看交付成果">
        文件与成果
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title="文件输入与成果交付" closeLabel="关闭">
        <div style={body} data-helm-files-panel onPaste={onPaste}>
          {error && <p role="alert" style={{ margin: 0, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</p>}
          {notice && <p role="status" style={{ margin: 0, color: 'var(--dsw-alias-state-success-primary)' }}>{notice}</p>}

          <section
            style={{
              ...card,
              borderStyle: 'dashed',
              borderColor: dragging ? 'var(--dsw-alias-state-info-primary)' : 'var(--dsw-alias-border-l1)',
            }}
            data-helm-files-dropzone
            onDragOver={e => { e.preventDefault(); setDragging(true) }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            <div style={{ ...row, justifyContent: 'space-between' }}>
              <strong>上传 / 拖拽 / 粘贴图片 / 引用工作区文件</strong>
              <input
                ref={inputRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={e => {
                  if (e.target.files) void uploadBrowserFiles(e.target.files, 'upload')
                  e.target.value = ''
                }}
              />
              <Button size="sm" variant="primary" disabled={busy} onClick={() => inputRef.current?.click()}>
                选择多个文件
              </Button>
            </div>
            <p style={hint}>支持拖拽多文件到此区域、在此弹窗直接 Cmd+V 粘贴剪贴板图片，或按相对路径引用工作区文件。</p>
            <div style={row}>
              <Input
                placeholder="工作区相对路径（如 papers/draft.docx）"
                value={workspaceRefPath}
                onChange={e => setWorkspaceRefPath(e.target.value)}
              />
              <Button size="sm" variant="outline" disabled={busy || workspaceRefPath.trim() === ''} onClick={() => { void addWorkspaceRef() }}>
                引用工作区文件
              </Button>
            </div>
            {caps && (
              <div style={row}>
                <Tag tone={caps.modelSupportsVision ? 'success' : 'warning'}>
                  {caps.modelSupportsVision ? '当前模型支持视觉输入' : '当前模型仅文本回退'}
                </Tag>
                <Tag tone={caps.dependencies.commands['soffice'] ? 'success' : 'warning'}>Office 渲染</Tag>
                <Tag tone={caps.dependencies.commands['tesseract'] ? 'success' : 'warning'}>OCR</Tag>
                <Tag tone={caps.dependencies.commands['pdflatex'] ? 'success' : 'warning'}>LaTeX</Tag>
                <Tag tone={caps.dependencies.commands['pandoc'] ? 'success' : 'warning'}>Pandoc</Tag>
              </div>
            )}
          </section>

          <section style={card} data-helm-files-list>
            <strong>会话输入文件（{files.length}）</strong>
            {files.length === 0 ? (
              <p style={hint}>暂无已上传或关联的输入文件。</p>
            ) : (
              files.map(file => (
                <div key={file.fileId} style={{ ...row, justifyContent: 'space-between', padding: 6, borderRadius: 6, background: 'var(--dsw-alias-bg-layer-1)' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <div style={row}>
                      <span style={mono}>{file.originalName}</span>
                      <Tag tone="neutral">{file.format}</Tag>
                      <Tag tone="neutral">{file.source}</Tag>
                      <span style={hint}>{formatBytes(file.sizeBytes)}</span>
                    </div>
                    <span style={hint}>fileId: {file.fileId}{file.workspaceRelPath ? ` · ${file.workspaceRelPath}` : ''}</span>
                  </div>
                  <div style={row}>
                    <a
                      href={`/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(file.fileId)}/content`}
                      target="_blank"
                      rel="noreferrer"
                      style={{ fontSize: 12, color: 'var(--dsw-alias-state-info-primary)' }}
                    >
                      打开
                    </a>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void removeFile(file.fileId) }}>移除</Button>
                  </div>
                </div>
              ))
            )}
          </section>

          <section style={card} data-helm-artifacts-list>
            <div style={{ ...row, justifyContent: 'space-between' }}>
              <strong>交付成果（{artifacts.length}）</strong>
              <Button size="sm" variant="outline" onClick={() => { void load() }}>刷新</Button>
            </div>
            {artifacts.length === 0 ? (
              <p style={hint}>Agent 生成或发布的 PDF、DOCX、XLSX、PPTX 与图片成果会显示在这里，重启后仍可重新打开预览与导出。</p>
            ) : (
              artifacts.map(art => (
                <div key={art.artifactId} style={{ padding: 8, borderRadius: 8, background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1)' }}>
                  <div style={{ ...row, justifyContent: 'space-between' }}>
                    <div style={row}>
                      <strong>{art.title}</strong>
                      <Tag tone="neutral">{art.format}</Tag>
                      <span style={hint}>{formatBytes(art.sizeBytes)} · 预览页 {art.previewPages.length}</span>
                    </div>
                    <div style={row}>
                      {(art.previewPages.length > 0 || art.previewPdfPath) && (
                        <Button size="sm" variant="outline" onClick={() => setPreviewArtifact(art)}>预览</Button>
                      )}
                      <a
                        href={`/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(art.artifactId)}/download`}
                        download={art.fileName}
                        style={{ fontSize: 12, color: 'var(--dsw-alias-state-info-primary)' }}
                      >
                        导出下载
                      </a>
                    </div>
                  </div>
                  <p style={hint}>{art.changeSummary}{art.workspaceRelPath ? ` · ${art.workspaceRelPath}` : ''}</p>
                </div>
              ))
            )}
          </section>

          {previewArtifact && (
            <section style={card} data-helm-artifact-preview>
              <div style={{ ...row, justifyContent: 'space-between' }}>
                <strong>预览：{previewArtifact.title}</strong>
                <Button size="sm" variant="ghost" onClick={() => setPreviewArtifact(undefined)}>收起预览</Button>
              </div>
              {previewArtifact.previewPages.map((_, index) => (
                <img
                  key={index}
                  alt={`${previewArtifact.title} 第 ${String(index + 1)} 页`}
                  src={`/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(previewArtifact.artifactId)}/preview/${String(index + 1)}`}
                  style={{ maxWidth: '100%', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l1)' }}
                />
              ))}
              {previewArtifact.previewPages.length === 0 && previewArtifact.previewPdfPath && (
                <iframe
                  title={previewArtifact.title}
                  src={`/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(previewArtifact.artifactId)}/preview/pdf`}
                  style={{ width: '100%', height: 420, border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8 }}
                />
              )}
            </section>
          )}
        </div>
      </Modal>
    </>
  )
}
