import { useCallback, useEffect, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Button, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'

interface FileCheckpointView {
  readonly entryId: string
  readonly relPath: string
  readonly toolName: string
  readonly beforeExists: boolean
  readonly afterExists: boolean
  readonly diffPreview: string
  readonly externallyModified: boolean
}

interface NonRecoverableOp {
  readonly opId: string
  readonly toolName: string
  readonly summary: string
}

interface StageCheckpointView {
  readonly checkpointId: string
  readonly runId: string
  readonly createdAt: number
  readonly files: readonly FileCheckpointView[]
  readonly nonRecoverableOps: readonly NonRecoverableOp[]
  readonly scopeNotice: string
}

const body: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
  width: 'min(740px, calc(100vw - 48px))',
  maxWidth: '100%',
  maxHeight: '76vh',
  overflowY: 'auto',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 13,
  lineHeight: 1.5,
}
const card: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: 12,
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 10,
  background: 'var(--dsw-alias-bg-layer-2)',
}
const row: CSSProperties = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }
const hint: CSSProperties = { margin: 0, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }
const pre: CSSProperties = {
  margin: 0,
  padding: 8,
  maxHeight: 180,
  overflow: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  borderRadius: 6,
  border: '1px solid var(--dsw-alias-border-l1)',
  background: 'var(--dsw-alias-bg-layer-1)',
  fontFamily: 'var(--ds-font-family-code)',
  fontSize: 11,
}

export function CheckpointsControl({ sessionId }: { readonly sessionId: string }): ReactNode {
  const [open, setOpen] = useState(false)
  const [stages, setStages] = useState<StageCheckpointView[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/checkpoints`, {
        headers: { accept: 'application/json' },
        signal,
      })
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
      setStages(((await res.json()) as { checkpoints: StageCheckpointView[] }).checkpoints)
      setError(undefined)
    } catch (err) {
      if (signal?.aborted) return
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [sessionId])

  useEffect(() => {
    setOpen(false)
    setStages([])
    setError(undefined)
    setNotice(undefined)
  }, [sessionId])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    void load(controller.signal)
    return () => { controller.abort() }
  }, [open, load])

  const restore = async (checkpointId: string, scope: 'file' | 'stage', path?: string): Promise<void> => {
    setBusy(true); setError(undefined); setNotice(undefined)
    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(scope === 'file' ? { scope: 'file', path } : { scope: 'stage' }),
        },
      )
      const json = (await res.json()) as { restored?: string[]; error?: { code?: string; message?: string } }
      if (!res.ok) {
        throw new Error(json.error?.message ?? `HTTP ${String(res.status)}`)
      }
      setNotice(`已恢复 ${String(json.restored?.length ?? 0)} 个文件：${(json.restored ?? []).join(', ')}`)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Button size="sm" variant="ghost" data-helm-checkpoints onClick={() => setOpen(true)} title="查看文件修改差异并按单文件或阶段安全恢复">
        恢复点
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Checkpoint 与文件恢复" closeLabel="关闭">
        <div style={body} data-helm-checkpoints-panel>
          <div style={{ ...row, justifyContent: 'space-between' }}>
            <span style={hint}>修改前自动快照；保留原有未提交修改；检测到外部并发编辑时拒绝静默覆盖。</span>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => { void load() }}>刷新</Button>
          </div>
          {error && <p role="alert" style={{ margin: 0, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</p>}
          {notice && <p role="status" style={{ margin: 0, color: 'var(--dsw-alias-state-success-primary)' }}>{notice}</p>}

          {stages.length === 0 ? (
            <p style={hint}>当前会话尚无记录的文件修改恢复点。</p>
          ) : (
            stages.slice().reverse().map((stage, idx) => (
              <section key={stage.checkpointId} style={card} data-helm-checkpoint-stage={stage.checkpointId}>
                <div style={{ ...row, justifyContent: 'space-between' }}>
                  <div style={row}>
                    <strong>阶段 #{stages.length - idx}</strong>
                    <Tag tone="neutral">run {stage.runId.slice(0, 8)}</Tag>
                    <Tag tone="neutral">{stage.files.length} 个文件</Tag>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || stage.files.length === 0}
                    onClick={() => { void restore(stage.checkpointId, 'stage') }}
                  >
                    恢复本阶段全部文件
                  </Button>
                </div>

                {stage.nonRecoverableOps.length > 0 && (
                  <div style={{ padding: 8, borderRadius: 6, background: 'var(--dsw-alias-state-warn-tertiary)', fontSize: 12 }}>
                    <strong>不可恢复副作用提示：</strong>
                    {stage.nonRecoverableOps.map(op => (
                      <div key={op.opId}>• [{op.toolName}] {op.summary}</div>
                    ))}
                  </div>
                )}

                {stage.files.map(file => (
                  <div key={file.entryId} style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 8, borderRadius: 8, background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1)' }}>
                    <div style={{ ...row, justifyContent: 'space-between' }}>
                      <div style={row}>
                        <span style={{ fontFamily: 'var(--ds-font-family-code)', fontSize: 12 }}>{file.relPath}</span>
                        <Tag tone="neutral">{file.toolName}</Tag>
                        {!file.beforeExists && <Tag tone="success">新建</Tag>}
                        {file.externallyModified && <Tag tone="danger">检测到外部修改</Tag>}
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => { void restore(stage.checkpointId, 'file', file.relPath) }}
                      >
                        恢复此文件
                      </Button>
                    </div>
                    <pre style={pre}>{file.diffPreview}</pre>
                  </div>
                ))}
                <p style={hint}>{stage.scopeNotice}</p>
              </section>
            ))
          )}
        </div>
      </Modal>
    </>
  )
}
