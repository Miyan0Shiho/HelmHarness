/**
 * HelmHarness long-term memory settings plugin, mounted into the native DSH
 * settings.section slot. Uses only native DSH primitives/tokens and the local
 * same-origin `/api/memory/*` REST contract.
 */
import { useCallback, useEffect, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Button, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  addMemoryNote,
  deleteAllMemories,
  deleteMemoryOutput,
  describeMemoryError,
  editMemoryOutput,
  getMemoryOutputDetail,
  getMemoryStatus,
  getSessionMemory,
  listMemoryNotes,
  listMemoryOutputs,
  listSessions,
  retractMemoryNote,
  triggerConsolidation,
  updateMemoryConfig,
  updateSessionMemoryFlags,
  type MemoryNote,
  type MemoryStatusView,
  type OutputDetail,
  type SessionMemoryView,
  type SessionSummary,
  type Stage1Output,
} from './api.ts'

interface SlotsApi {
  inject(name: string, callback: () => (() => void) | Iterable<() => void>): () => void
  register<P extends object>(options: {
    name: string; id?: string; priority?: number; order?: number; label?: () => string
  }, component: (props: P) => ReactNode): () => void
}

interface HarnessContext {
  readonly slots: SlotsApi
}

export const inject = ['slots']

const SETTINGS_SECTION_ID = 'helmharness-memory'
const SELECTED_SESSION_KEY = 'helmharness.memory.session'

const page: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 20,
  maxWidth: 780,
  paddingTop: 8,
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 13,
  lineHeight: 1.5,
}
const card: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  padding: 16,
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 12,
  background: 'var(--dsw-alias-bg-layer-1)',
}
const row: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const between: CSSProperties = { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }
const title: CSSProperties = { margin: 0, fontSize: 18, lineHeight: '26px', fontWeight: 600 }
const sectionTitle: CSSProperties = { margin: 0, fontSize: 14, fontWeight: 600 }
const subtitle: CSSProperties = { margin: 0, color: 'var(--dsw-alias-label-secondary)' }
const hint: CSSProperties = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 }
const mono: CSSProperties = { fontFamily: 'var(--ds-font-family-code)', fontSize: 12, overflowWrap: 'anywhere' }
const errorText: CSSProperties = { color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere' }
const successText: CSSProperties = { color: 'var(--dsw-alias-state-success-primary)' }
const selectStyle: CSSProperties = {
  boxSizing: 'border-box',
  width: '100%',
  height: 36,
  padding: '0 10px',
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 8,
  background: 'var(--dsw-alias-bg-layer-1)',
  color: 'var(--dsw-alias-label-primary)',
  fontFamily: 'inherit',
  fontSize: 13,
}
const textareaStyle: CSSProperties = {
  boxSizing: 'border-box',
  width: '100%',
  minHeight: 120,
  padding: '8px 10px',
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 8,
  background: 'var(--dsw-alias-bg-layer-2)',
  color: 'var(--dsw-alias-label-primary)',
  fontFamily: 'var(--ds-font-family-code)',
  fontSize: 12,
  lineHeight: 1.5,
  resize: 'vertical',
}
const pre: CSSProperties = {
  margin: 0,
  padding: 12,
  maxHeight: 260,
  overflow: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  borderRadius: 8,
  border: '1px solid var(--dsw-alias-border-l1)',
  background: 'var(--dsw-alias-bg-layer-2)',
  color: 'var(--dsw-alias-label-secondary)',
  fontFamily: 'var(--ds-font-family-code)',
  fontSize: 12,
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return String(ms)
  }
}

function noteKindLabel(kind: MemoryNote['kind']): string {
  switch (kind) {
    case 'remember': return '记住'
    case 'correct': return '更正'
    case 'forget': return '遗忘'
  }
}

function noteKindTone(kind: MemoryNote['kind']): 'success' | 'warning' | 'danger' {
  switch (kind) {
    case 'remember': return 'success'
    case 'correct': return 'warning'
    case 'forget': return 'danger'
  }
}

function MemoryPage(): ReactNode {
  const [status, setStatus] = useState<MemoryStatusView>()
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [selectedSession, setSelectedSession] = useState('')
  const [sessionMemory, setSessionMemory] = useState<SessionMemoryView>()
  const [outputs, setOutputs] = useState<Stage1Output[]>([])
  const [notes, setNotes] = useState<MemoryNote[]>([])
  const [inspected, setInspected] = useState<OutputDetail>()
  const [editingId, setEditingId] = useState<string>()
  const [editDraft, setEditDraft] = useState('')
  const [noteKind, setNoteKind] = useState<'remember' | 'correct' | 'forget'>('remember')
  const [noteScope, setNoteScope] = useState<'project' | 'global'>('project')
  const [noteText, setNoteText] = useState('')
  const [confirmClearAll, setConfirmClearAll] = useState(false)
  const [busy, setBusy] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [failure, setFailure] = useState<string>()

  const loadScopeData = useCallback(async (sessionId: string, signal?: AbortSignal): Promise<void> => {
    const [nextOutputs, nextNotes] = await Promise.all([
      listMemoryOutputs(sessionId === '' ? undefined : sessionId, signal),
      listMemoryNotes(sessionId === '' ? undefined : sessionId, signal),
    ])
    if (signal?.aborted === true) return
    setOutputs(nextOutputs.outputs)
    setNotes(nextNotes.notes)
    if (sessionId !== '') {
      const nextSession = await getSessionMemory(sessionId, signal)
      if (signal !== undefined && signal.aborted) return
      setSessionMemory(nextSession)
    } else {
      setSessionMemory(undefined)
    }
  }, [])

  const loadAll = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const [nextStatus, nextSessions] = await Promise.all([
        getMemoryStatus(signal),
        listSessions(signal),
      ])
      if (signal?.aborted === true) return
      setStatus(nextStatus)
      setSessions(nextSessions)
      const remembered = window.localStorage.getItem(SELECTED_SESSION_KEY) ?? ''
      const chosen = nextSessions.some(item => item.sessionId === remembered)
        ? remembered
        : nextSessions[0]?.sessionId ?? ''
      setSelectedSession(chosen)
      await loadScopeData(chosen, signal)
      setFailure(undefined)
    } catch (error) {
      if (signal?.aborted === true) return
      setFailure(describeMemoryError(error))
    }
  }, [loadScopeData])

  useEffect(() => {
    const controller = new AbortController()
    void loadAll(controller.signal)
    return () => { controller.abort() }
  }, [loadAll])

  const refresh = async (sessionId = selectedSession): Promise<void> => {
    setBusy('refresh')
    setFailure(undefined)
    try {
      const [nextStatus, nextSessions] = await Promise.all([getMemoryStatus(), listSessions()])
      setStatus(nextStatus)
      setSessions(nextSessions)
      const chosen = nextSessions.some(item => item.sessionId === sessionId)
        ? sessionId
        : nextSessions[0]?.sessionId ?? ''
      setSelectedSession(chosen)
      await loadScopeData(chosen)
    } catch (error) {
      setFailure(describeMemoryError(error))
    } finally {
      setBusy(undefined)
    }
  }

  const chooseSession = async (sessionId: string): Promise<void> => {
    setSelectedSession(sessionId)
    if (sessionId === '') window.localStorage.removeItem(SELECTED_SESSION_KEY)
    else window.localStorage.setItem(SELECTED_SESSION_KEY, sessionId)
    setInspected(undefined)
    setEditingId(undefined)
    setFailure(undefined)
    try {
      await loadScopeData(sessionId)
    } catch (error) {
      setFailure(describeMemoryError(error))
    }
  }

  const toggleConfig = async (patch: Partial<MemoryStatusView['config']>): Promise<void> => {
    setBusy('config')
    setFailure(undefined)
    setNotice(undefined)
    try {
      await updateMemoryConfig(patch)
      await refresh()
      setNotice('记忆设置已保存')
    } catch (error) {
      setFailure(describeMemoryError(error))
    } finally {
      setBusy(undefined)
    }
  }

  const toggleSessionFlag = async (flags: { use?: boolean; generate?: boolean }): Promise<void> => {
    if (selectedSession === '') return
    setBusy('session-flags')
    setFailure(undefined)
    setNotice(undefined)
    try {
      const next = await updateSessionMemoryFlags(selectedSession, flags)
      setSessionMemory(next)
      setNotice('当前会话的记忆开关已更新')
    } catch (error) {
      setFailure(describeMemoryError(error))
    } finally {
      setBusy(undefined)
    }
  }

  const runConsolidate = async (): Promise<void> => {
    setBusy('consolidate')
    setFailure(undefined)
    setNotice(undefined)
    try {
      const report = await triggerConsolidation(selectedSession === '' ? undefined : selectedSession)
      await refresh()
      if (report.skipped !== undefined) {
        setNotice('已跳过整理：' + report.skipped)
      } else {
        setNotice(
          '整理完成：提取 ' + String(report.withOutput) + ' 条（无内容 ' + String(report.noOutput)
          + '，失败 ' + String(report.failed) + '），合并状态 ' + report.phase2,
        )
      }
    } catch (error) {
      setFailure(describeMemoryError(error))
    } finally {
      setBusy(undefined)
    }
  }

  const inspectOutput = async (sessionId: string): Promise<void> => {
    if (inspected?.output.sessionId === sessionId) {
      setInspected(undefined)
      return
    }
    setBusy('inspect:' + sessionId)
    setFailure(undefined)
    try {
      const detail = await getMemoryOutputDetail(sessionId)
      setInspected(detail)
    } catch (error) {
      setFailure(describeMemoryError(error))
    } finally {
      setBusy(undefined)
    }
  }

  const saveEdit = async (sessionId: string): Promise<void> => {
    setBusy('edit:' + sessionId)
    setFailure(undefined)
    setNotice(undefined)
    try {
      await editMemoryOutput(sessionId, editDraft)
      setEditingId(undefined)
      setEditDraft('')
      if (inspected?.output.sessionId === sessionId) {
        setInspected(await getMemoryOutputDetail(sessionId))
      }
      await refresh()
      setNotice('已更新条目内容；下次整理将同步更新项目摘要')
    } catch (error) {
      setFailure(describeMemoryError(error))
    } finally {
      setBusy(undefined)
    }
  }

  const removeOutput = async (sessionId: string): Promise<void> => {
    setBusy('delete:' + sessionId)
    setFailure(undefined)
    setNotice(undefined)
    try {
      await deleteMemoryOutput(sessionId)
      if (inspected?.output.sessionId === sessionId) setInspected(undefined)
      if (editingId === sessionId) setEditingId(undefined)
      await refresh()
      setNotice('已删除该条记忆，并关闭原会话自动重提')
    } catch (error) {
      setFailure(describeMemoryError(error))
    } finally {
      setBusy(undefined)
    }
  }

  const submitNote = async (): Promise<void> => {
    const trimmed = noteText.trim()
    if (trimmed === '') return
    setBusy('add-note')
    setFailure(undefined)
    setNotice(undefined)
    try {
      await addMemoryNote({
        kind: noteKind,
        text: trimmed,
        scope: noteScope,
        ...(selectedSession === '' ? {} : { sessionId: selectedSession }),
      })
      setNoteText('')
      await refresh()
      setNotice('已记录笔记；点击“立即整理”或在后台巩固后生效')
    } catch (error) {
      setFailure(describeMemoryError(error))
    } finally {
      setBusy(undefined)
    }
  }

  const removeNote = async (noteId: string): Promise<void> => {
    setBusy('retract:' + noteId)
    setFailure(undefined)
    setNotice(undefined)
    try {
      await retractMemoryNote(noteId)
      await refresh()
      setNotice('已撤销该笔记')
    } catch (error) {
      setFailure(describeMemoryError(error))
    } finally {
      setBusy(undefined)
    }
  }

  const clearAll = async (): Promise<void> => {
    if (!confirmClearAll) {
      setConfirmClearAll(true)
      return
    }
    setBusy('clear-all')
    setFailure(undefined)
    setNotice(undefined)
    try {
      await deleteAllMemories()
      setInspected(undefined)
      setEditingId(undefined)
      setConfirmClearAll(false)
      await refresh()
      setNotice('已清空所有长期记忆与审计记录')
    } catch (error) {
      setFailure(describeMemoryError(error))
    } finally {
      setBusy(undefined)
    }
  }

  if (status === undefined) {
    return (
      <div style={page} data-memory-settings>
        <span style={hint}>{failure === undefined ? '正在读取长期记忆设置…' : <span style={errorText}>{failure}</span>}</span>
      </div>
    )
  }

  return (
    <div style={page} data-memory-settings>
      <div style={between}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: '1 1 320px' }}>
          <h2 style={title}>长期记忆</h2>
          <p style={subtitle}>
            参考 Codex 两阶段机制，在非交互期间提取并按项目与身份隔离巩固跨会话经验。历史记忆仅作背景参考，不授予工具权限。
          </p>
        </div>
        <div style={row}>
          <Button size="sm" variant="primary" data-memory-consolidate
            disabled={busy !== undefined || !status.config.enabled}
            onClick={() => { void runConsolidate() }}>
            {busy === 'consolidate' || status.running ? '整理中…' : '立即整理'}
          </Button>
          <Button size="sm" variant="outline" data-memory-refresh
            disabled={busy !== undefined}
            onClick={() => { void refresh() }}>
            刷新
          </Button>
        </div>
      </div>

      {(notice !== undefined || failure !== undefined) && (
        <div style={{ ...row, minHeight: 20 }} role="status" aria-live="polite">
          {notice !== undefined && <span style={successText} data-memory-notice>{notice}</span>}
          {failure !== undefined && <span style={errorText} data-memory-error>{failure}</span>}
        </div>
      )}

      <section style={card} aria-label="全局开关">
        <div style={between}>
          <h3 style={sectionTitle}>全局控制</h3>
          <span style={hint} data-memory-counts>
            {status.counts.scopes} 个项目作用域 · {status.counts.outputs} 条会话摘要 · {status.counts.notes} 条活跃笔记
          </span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <label style={{ ...row, cursor: 'pointer' }}>
            <input type="checkbox" data-memory-enabled checked={status.config.enabled}
              disabled={busy !== undefined}
              onChange={event => { void toggleConfig({ enabled: event.target.checked }) }} />
            <span>启用长期记忆（主开关）</span>
          </label>
          <label style={{ ...row, cursor: 'pointer' }}>
            <input type="checkbox" data-memory-use checked={status.config.use}
              disabled={busy !== undefined || !status.config.enabled}
              onChange={event => { void toggleConfig({ use: event.target.checked }) }} />
            <span>在新回合注入当前项目的合并记忆，并开放 `memory_read` / `memory_search` / `memory_note`</span>
          </label>
          <label style={{ ...row, cursor: 'pointer' }}>
            <input type="checkbox" data-memory-generate checked={status.config.generate}
              disabled={busy !== undefined || !status.config.enabled}
              onChange={event => { void toggleConfig({ generate: event.target.checked }) }} />
            <span>允许从空闲会话提取和巩固长期记忆</span>
          </label>
        </div>
        <div style={between}>
          <span style={hint}>
            当前身份：<span style={mono}>{status.identity.userId} / {status.identity.agentId}</span>
          </span>
          <div style={row}>
            {confirmClearAll && (
              <Button size="sm" variant="ghost" onClick={() => setConfirmClearAll(false)}>取消</Button>
            )}
            <Button size="sm" variant="outline" data-memory-clear-all disabled={busy !== undefined}
              onClick={() => { void clearAll() }}>
              {confirmClearAll ? '确认清空全部记忆' : '清空全部记忆'}
            </Button>
          </div>
        </div>
      </section>

      <section style={card} aria-label="当前会话视图与追溯">
        <div style={between}>
          <h3 style={sectionTitle}>会话作用域与引用追溯</h3>
          {sessionMemory !== undefined && (
            <Tag tone="outline">{sessionMemory.scope.projectScope}</Tag>
          )}
        </div>
        <select
          aria-label="选择会话"
          data-memory-session-select
          style={selectStyle}
          value={selectedSession}
          onChange={event => { void chooseSession(event.target.value) }}
        >
          <option value="">全部项目作用域</option>
          {sessions.map(item => (
            <option key={item.sessionId} value={item.sessionId}>
              {(item.title ?? item.cwd) + ' · ' + item.sessionId.slice(0, 8)}
            </option>
          ))}
        </select>
        {sessionMemory !== undefined && (
          <>
            <div style={row}>
              <label style={{ ...row, cursor: 'pointer' }}>
                <input type="checkbox" data-memory-session-use checked={sessionMemory.flags.use}
                  disabled={busy !== undefined}
                  onChange={event => { void toggleSessionFlag({ use: event.target.checked }) }} />
                <span>本会话使用记忆</span>
              </label>
              <label style={{ ...row, cursor: 'pointer' }}>
                <input type="checkbox" data-memory-session-generate checked={sessionMemory.flags.generate}
                  disabled={busy !== undefined}
                  onChange={event => { void toggleSessionFlag({ generate: event.target.checked }) }} />
                <span>允许提取本会话</span>
              </label>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={hint}>
                本会话审计：注入 {sessionMemory.audit.injections.length} 次 · 读取 {sessionMemory.audit.reads.length} 次 · 引用 {sessionMemory.audit.citations.length} 次 · 检索 {sessionMemory.audit.searches.length} 次
              </span>
              {sessionMemory.audit.citations.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }} data-memory-citations>
                  {sessionMemory.audit.citations.map(item => (
                    <span key={item.eventId} style={mono}>
                      引用 {String(item.detail['fileName'] ?? item.targetId ?? '')} — {String(item.detail['note'] ?? '')}
                    </span>
                  ))}
                </div>
              )}
              {sessionMemory.audit.reads.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }} data-memory-reads>
                  {sessionMemory.audit.reads.map(item => (
                    <span key={item.eventId} style={hint}>
                      读取 {String(item.detail['fileName'] ?? item.targetId ?? '')} ({formatTime(item.createdAt)})
                    </span>
                  ))}
                </div>
              )}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={hint}>当前项目合并摘要（MEMORY_SUMMARY）</span>
              <pre style={pre} data-memory-summary>
                {sessionMemory.summary?.text ?? '（当前项目尚无合并摘要）'}
              </pre>
            </div>
          </>
        )}
      </section>

      <section style={card} aria-label="用户笔记">
        <h3 style={sectionTitle}>显式记住 / 更正 / 遗忘笔记</h3>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <select aria-label="笔记类型" data-memory-note-kind value={noteKind}
            style={{ ...selectStyle, width: 110 }}
            onChange={event => setNoteKind(event.target.value as 'remember' | 'correct' | 'forget')}>
            <option value="remember">记住</option>
            <option value="correct">更正</option>
            <option value="forget">遗忘</option>
          </select>
          <select aria-label="笔记作用域" data-memory-note-scope value={noteScope}
            style={{ ...selectStyle, width: 130 }}
            onChange={event => setNoteScope(event.target.value as 'project' | 'global')}>
            <option value="project">当前项目</option>
            <option value="global">跨项目偏好</option>
          </select>
          <Input
            aria-label="笔记内容"
            data-memory-note-input
            value={noteText}
            placeholder="例如：本项目内核必须独立实现，但前端允许复用 DSH"
            style={{ flex: '1 1 240px' }}
            onChange={event => setNoteText(event.target.value)}
          />
          <Button size="sm" variant="primary" data-memory-note-add
            disabled={busy !== undefined || noteText.trim() === ''}
            onClick={() => { void submitNote() }}>
            添加笔记
          </Button>
        </div>
        {notes.length === 0 ? (
          <span style={hint}>暂无活跃笔记。</span>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} data-memory-notes>
            {notes.map(note => (
              <div key={note.noteId} style={{ ...between, paddingTop: 8, borderTop: '1px solid var(--dsw-alias-border-l1)' }} data-memory-note={note.noteId}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1 }}>
                  <div style={row}>
                    <Tag tone={noteKindTone(note.kind)}>{noteKindLabel(note.kind)}</Tag>
                    <Tag tone="outline">{note.projectScope === 'global' ? '全局' : '项目'}</Tag>
                    <span style={hint}>{note.provenance === 'user_note' ? '用户填写' : '会话记录'} · {formatTime(note.createdAt)}</span>
                  </div>
                  <span>{note.text}</span>
                </div>
                <Button size="sm" variant="ghost" data-memory-note-retract={note.noteId}
                  disabled={busy !== undefined}
                  onClick={() => { void removeNote(note.noteId) }}>
                  撤销
                </Button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section style={card} aria-label="已提取的会话摘要">
        <h3 style={sectionTitle}>会话记忆条目（{outputs.length}）</h3>
        {outputs.length === 0 ? (
          <span style={hint}>暂无已提取的会话记忆。启用记忆并运行整理后会出现在这里。</span>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} data-memory-outputs>
            {outputs.map(output => {
              const isInspected = inspected?.output.sessionId === output.sessionId
              const isEditing = editingId === output.sessionId
              return (
                <article key={output.sessionId} data-memory-output={output.sessionId}
                  style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 12, borderTop: '1px solid var(--dsw-alias-border-l1)' }}>
                  <div style={between}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1, minWidth: 0 }}>
                      <div style={row}>
                        <strong style={mono}>{output.fileName}</strong>
                        <Tag tone={output.provenance === 'user_edited' ? 'info' : 'outline'}>
                          {output.provenance === 'user_edited' ? '已编辑' : '自动提取'}
                        </Tag>
                        <span style={hint}>引用 {output.usageCount} 次</span>
                      </div>
                      <span style={hint}>
                        会话 {output.sessionId} · 作用域 {output.projectScope}
                      </span>
                    </div>
                    <div style={row}>
                      <Button size="sm" variant="ghost" data-memory-inspect={output.sessionId}
                        disabled={busy !== undefined}
                        onClick={() => { void inspectOutput(output.sessionId) }}>
                        {isInspected ? '收起原话' : '追溯原话'}
                      </Button>
                      <Button size="sm" variant="ghost" data-memory-edit={output.sessionId}
                        disabled={busy !== undefined}
                        onClick={() => {
                          if (isEditing) { setEditingId(undefined); setEditDraft('') }
                          else { setEditingId(output.sessionId); setEditDraft(output.summary) }
                        }}>
                        {isEditing ? '取消编辑' : '编辑'}
                      </Button>
                      <Button size="sm" variant="outline" data-memory-delete={output.sessionId}
                        disabled={busy !== undefined}
                        onClick={() => { void removeOutput(output.sessionId) }}>
                        删除
                      </Button>
                    </div>
                  </div>
                  {isEditing ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <textarea style={textareaStyle} data-memory-edit-textarea value={editDraft}
                        onChange={event => setEditDraft(event.target.value)} />
                      <div style={row}>
                        <Button size="sm" variant="primary" data-memory-edit-save
                          disabled={busy !== undefined || editDraft.trim() === ''}
                          onClick={() => { void saveEdit(output.sessionId) }}>
                          保存修改
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <pre style={pre}>{output.summary}</pre>
                  )}
                  {isInspected && inspected !== undefined && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-memory-source-quotes>
                      <span style={hint}>原始会话用户原话（共 {inspected.sourceQuotes.length} 条）：</span>
                      {inspected.sourceQuotes.length === 0 ? (
                        <span style={hint}>原会话已不存在或无用户输入。</span>
                      ) : (
                        inspected.sourceQuotes.map(quote => (
                          <div key={quote.messageIndex} style={{ ...pre, maxHeight: 120 }}>
                            [#{quote.messageIndex}] {quote.text}
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}

/** Register the long-term memory settings page in the native settings navigation. */
export function apply(context: HarnessContext): void {
  context.slots.inject('settings.section', () => context.slots.register({
    name: 'settings.section',
    id: SETTINGS_SECTION_ID,
    order: 22,
    label: () => '长期记忆',
  }, () => <MemoryPage />))
}
