import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { forkSession, getSession, getWorkflow, startReview, steerSession } from '../production/api.ts'

interface Props {
  readonly sessionId: string
  readonly useSession: <T>(selector: (session: { running: boolean }) => T) => T
  readonly openSession: (id: string) => void
}
const body: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 20, width: 'min(560px, calc(100vw - 48px))', maxWidth: '100%', maxHeight: '70vh', overflowY: 'auto', color: 'var(--dsw-alias-label-primary)', fontSize: 14, lineHeight: 1.6 }
const section: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: 16 }
const hint: CSSProperties = { margin: 0, fontSize: 13, color: 'var(--dsw-alias-label-secondary)' }
const field: CSSProperties = { boxSizing: 'border-box', width: '100%', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8, padding: 10, color: 'inherit', background: 'var(--dsw-alias-bg-layer-2)', font: 'inherit' }

export function WorkflowsControl({ sessionId, useSession, openSession }: Props): ReactNode {
  const running = useSession(s => s.running)
  const [open, setOpen] = useState(false)
  const [workflow, setWorkflow] = useState<Awaited<ReturnType<typeof getWorkflow>>>()
  const [runId, setRunId] = useState<string>()
  const [correction, setCorrection] = useState('')
  const [isolate, setIsolate] = useState(true)
  const [target, setTarget] = useState<'uncommitted' | 'commit' | 'base'>('uncommitted')
  const [reference, setReference] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const current = useRef(sessionId)
  const submission = useRef<{ text: string; requestId: string }>()
  useEffect(() => {
    current.current = sessionId
    setOpen(false); setWorkflow(undefined); setCorrection(''); setBusy(false); setError(undefined); setNotice(undefined)
    submission.current = undefined
  }, [sessionId])
  useEffect(() => {
    if (!open) return
    const abort = new AbortController()
    void getWorkflow(sessionId, abort.signal).then(value => { if (!abort.signal.aborted) setWorkflow(value) }).catch(e => {
      if (!abort.signal.aborted) setError(e instanceof Error ? e.message : String(e))
    })
    return () => abort.abort()
  }, [open, sessionId])
  useEffect(() => {
    setRunId(undefined)
    if (!running) {
      setCorrection('')
      submission.current = undefined
      return
    }
    if (!open) return
    const abort = new AbortController()
    void getSession(sessionId, abort.signal).then(view => {
      if (!abort.signal.aborted && view.activity.kind === 'run') setRunId(view.activity.run.runId)
    }).catch(e => {
      if (!abort.signal.aborted) setError(e instanceof Error ? e.message : String(e))
    })
    return () => abort.abort()
  }, [open, running, sessionId])
  async function act(kind: 'steer' | 'fork' | 'review') {
    if (busy) return
    const id = sessionId
    setBusy(true); setError(undefined); setNotice(undefined)
    try {
      if (kind === 'steer') {
        if (!runId) throw new Error('当前运行已结束，请直接发送下一条消息。')
        if (submission.current?.text !== correction) submission.current = { text: correction, requestId: crypto.randomUUID() }
        await steerSession(id, runId, submission.current.requestId, correction)
        if (current.current === id) { setNotice('已接收。当前操作结束后将按新要求继续，尚未开始的旧工具会跳过。'); setCorrection(''); submission.current = undefined }
      } else {
        const next = kind === 'fork' ? await forkSession(id, isolate) : (await startReview(id,
          target === 'uncommitted' ? { kind: target } : target === 'commit' ? { kind: target, commit: reference.trim() } : { kind: target, base: reference.trim() })).session
        if (current.current === id) { setOpen(false); openSession(next.sessionId) }
      }
    } catch (e) { if (current.current === id) setError(e instanceof Error ? e.message : String(e)) }
    finally { if (current.current === id) setBusy(false) }
  }
  const reviewing = workflow?.profile.kind === 'review'
  return <>
    <Button size="sm" variant="ghost" data-helm-workflows onClick={() => setOpen(true)}>工作流</Button>
    <Modal open={open} onClose={() => setOpen(false)} title={reviewing ? '只读代码审查' : '会话工作流'} closeLabel="关闭">
      <div style={body} data-helm-workflow-panel>
        <p style={hint}>{workflow === undefined ? '正在读取会话…' : reviewing ? '本会话只提供文件读取、搜索和代码导航工具。' : '保留当前对话，纠正方向或创建独立的工作分支。'}</p>
        {error && <p role="alert" style={{ margin: 0, color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere' }}>{error}</p>}
        {notice && <p role="status" style={hint}>{notice}</p>}
        {running && runId && <section style={section}>
          <strong>纠正当前方向</strong>
          <label htmlFor="helm-correction" style={hint}>补充当前任务应遵循的新要求</label>
          <textarea id="helm-correction" data-helm-correction rows={3} style={field} value={correction} onChange={e => setCorrection(e.target.value)} />
          <Button size="sm" variant="primary" data-helm-steer disabled={busy || correction.trim() === ''} onClick={() => { void act('steer') }}>{busy ? '处理中…' : '应用到当前运行'}</Button>
        </section>}
        <section style={section}>
          <strong>从这里分叉</strong>
          <p style={hint}>{reviewing ? '复制当前历史，新会话仍为只读审查。' : '复制当前完整历史。原会话保持不变，新会话独立继续。'}</p>
          <label style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}><input type="checkbox" checked={isolate} onChange={e => setIsolate(e.target.checked)} />创建独立 Git worktree</label>
          {isolate && <p style={hint}>从当前 HEAD 创建新分支；未提交的文件改动保留在原目录。</p>}
          <Button size="sm" variant="outline" data-helm-fork disabled={busy || running || workflow === undefined} onClick={() => { void act('fork') }}>分叉并打开</Button>
          {running && <p style={hint}>当前运行结束或停止后可以分叉和开始审查。</p>}
        </section>
        {!reviewing && <section style={section}>
          <strong>开始代码审查</strong>
          <label htmlFor="helm-review-target" style={hint}>比较范围</label>
          <select id="helm-review-target" data-helm-review-target style={field} value={target} onChange={e => {
            const value = e.target.value
            if (value === 'uncommitted' || value === 'commit' || value === 'base') setTarget(value)
          }}>
            <option value="uncommitted">未提交的修改</option><option value="commit">某次提交</option><option value="base">与基准分支比较</option>
          </select>
          {target !== 'uncommitted' && <><label htmlFor="helm-review-ref" style={hint}>{target === 'commit' ? '提交 SHA 或引用' : '基准分支'}</label><Input id="helm-review-ref" value={reference} onChange={e => setReference(e.target.value)} /></>}
          <Button size="sm" variant="outline" data-helm-review disabled={busy || running || workflow === undefined || target !== 'uncommitted' && reference.trim() === ''} onClick={() => { void act('review') }}>打开只读审查会话</Button>
        </section>}
        {workflow?.profile.kind === 'review' && <section style={section}><strong>本次审查范围</strong><p style={{ ...hint, overflowWrap: 'anywhere' }}>提交 {workflow.profile.headCommit.slice(0, 12)} · {workflow.profile.files.length} 个文件</p></section>}
        {workflow && !reviewing && <p style={hint}>命令执行：{workflow.execution.mode === 'workspace-write' ? '工作区可写' : workflow.execution.mode === 'read-only' ? '只读' : '完全访问'} · 网络{workflow.execution.network === 'off' ? '关闭' : '开启'}</p>}
      </div>
    </Modal>
  </>
}
