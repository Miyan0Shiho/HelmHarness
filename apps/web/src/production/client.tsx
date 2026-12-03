/**
 * HelmHarness production control plane, mounted into native DSH slots.
 *
 * It consumes only the frozen same-origin REST contract; it does not import the
 * fixture backend, a run state machine, or an upstream Host. Session switching
 * uses the native uiWorkspace/sessions services owned by the DSH client.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { z } from 'zod'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  HarnessApiError,
  cancelSession,
  compactSession,
  createSession,
  decideApproval,
  getInfo,
  getSession,
  getSettings,
  listSessions,
  putSettings,
  streamPath,
  streamRecordSchema,
  type ApprovalRequest,
  type JsonValue,
  type ProviderSettings,
  type ServiceInfo,
  type SessionRecord,
  type SessionView,
  type SettingsView,
} from './api.ts'

interface SlotsApi {
  inject(name: string, callback: () => (() => void) | Iterable<() => void>): () => void
  register<P extends object>(options: { name: string; scope?: string; id?: string }, component: (props: P) => JSX.Element): () => void
}

interface ActiveBinding {
  readonly key: string | undefined
  readonly props: Readonly<Record<string, unknown>>
}

interface HarnessContext {
  readonly slots: SlotsApi
  readonly uiSession: {
    readonly adapter: {
      readonly current: {
        getSnapshot(): ActiveBinding
        subscribe(listener: () => void): () => void
      }
    }
  }
  readonly uiWorkspace: {
    openSession(sessionId: string): void
  }
  readonly sessions: { refresh(): Promise<void> }
}

export const inject = ['slots', 'uiSession', 'uiWorkspace', 'sessions']

/** Follow the native main-pane binding; no local selection state. */
function useActiveSessionId(ctx: HarnessContext): string | undefined {
  const current = ctx.uiSession.adapter.current
  const subscribe = useCallback((listener: () => void) => current.subscribe(listener), [current])
  const snapshot = useCallback(() => {
    const binding = current.getSnapshot()
    const id = binding.key ?? binding.props['sessionId']
    return typeof id === 'string' && id !== '' ? id : undefined
  }, [current])
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

const overlayLayer: CSSProperties = {
  position: 'fixed',
  right: 12,
  bottom: 12,
  zIndex: 1000,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-end',
  gap: 8,
  pointerEvents: 'auto',
  fontFamily: 'inherit',
}

const panel: CSSProperties = {
  width: 'min(420px, calc(100vw - 24px))',
  maxHeight: 'calc(100vh - 88px)',
  overflow: 'auto',
  boxSizing: 'border-box',
  padding: 14,
  borderRadius: 12,
  border: '1px solid var(--dsw-alias-border-l1)',
  background: 'var(--dsw-alias-bg-layer-2)',
  color: 'var(--dsw-alias-label-primary)',
  boxShadow: '0 12px 32px rgba(0, 0, 0, 0.2)',
  fontSize: 13,
  lineHeight: 1.45,
}

const aside: CSSProperties = {
  boxSizing: 'border-box',
  margin: '8px 0',
  padding: 10,
  borderRadius: 10,
  border: '1px solid var(--dsw-alias-border-l1)',
  background: 'var(--dsw-alias-bg-layer-1)',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 12,
  lineHeight: 1.45,
  maxHeight: '42vh',
  overflow: 'auto',
}

const row: CSSProperties = { display: 'flex', gap: 8, alignItems: 'center' }
const column: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 8 }
const muted: CSSProperties = { color: 'var(--dsw-alias-label-secondary)' }
const errorText: CSSProperties = { color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere' }
const successText: CSSProperties = { color: 'var(--dsw-alias-state-success-primary)' }
const code: CSSProperties = {
  margin: '6px 0',
  padding: 8,
  maxHeight: 180,
  overflow: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  borderRadius: 8,
  border: '1px solid var(--dsw-alias-border-l1)',
  background: 'var(--dsw-alias-bg-layer-1)',
  color: 'var(--dsw-alias-label-secondary)',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: 11,
}
const textarea: CSSProperties = {
  boxSizing: 'border-box',
  width: '100%',
  minHeight: 54,
  padding: 8,
  borderRadius: 8,
  border: '1px solid var(--dsw-alias-border-l1)',
  background: 'var(--dsw-alias-bg-layer-1)',
  color: 'var(--dsw-alias-label-primary)',
  fontFamily: 'inherit',
  fontSize: 12,
  resize: 'vertical',
}
const label: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }
const approvalBadge: CSSProperties = {
  display: 'inline-block',
  padding: '2px 8px',
  borderRadius: 999,
  fontSize: 11,
  fontWeight: 600,
  background: 'var(--dsw-alias-state-error-secondary)',
  color: 'var(--dsw-alias-label-primary)',
}
const badge = (demo: boolean): CSSProperties => ({
  display: 'inline-block',
  padding: '1px 7px',
  borderRadius: 999,
  fontSize: 11,
  fontWeight: 600,
  background: demo ? 'var(--dsw-alias-state-warn-secondary)' : 'var(--dsw-alias-state-success-secondary)',
  color: demo ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-state-success-primary)',
})
const tabButton = (active: boolean): CSSProperties => ({
  border: 0,
  borderBottom: active ? '2px solid var(--dsw-alias-brand-primary)' : '2px solid transparent',
  background: 'transparent',
  color: active ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
  padding: '5px 2px',
  cursor: 'pointer',
  fontSize: 12,
  fontWeight: active ? 600 : 400,
})

function describeError(error: unknown): string {
  if (error instanceof HarnessApiError) return error.message + ' (' + error.code + ')'
  return error instanceof Error ? error.message : String(error)
}

function formatValue(value: JsonValue): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

function shortPath(path: string): string {
  return path.length > 46 ? '…' + path.slice(-45) : path
}

const compactionNotice = z.object({ type: z.string(), reason: z.string().optional() }).passthrough()
function describeCompaction(event: unknown): string | undefined {
  const parsed = compactionNotice.safeParse(event)
  if (!parsed.success) return
  switch (parsed.data.type) {
    case 'compaction.completed': return '压缩已完成，可以继续对话。'
    case 'compaction.cancelled': return '已停止压缩，继续保留原历史。'
    case 'compaction.failed': return '压缩失败，原历史已保留。'
    case 'compaction.skipped':
      if (parsed.data.reason === 'no_shrink') return '摘要未缩短上下文，本次保留原历史。'
      if (parsed.data.reason === 'empty_summary') return '摘要为空，本次保留原历史。'
      if (parsed.data.reason === 'history_incomplete' || parsed.data.reason === 'no_closed_boundary') return '工具调用尚未闭合，稍后再压缩。'
      return '当前历史较短，暂不需要压缩。'
    default: return
  }
}

function useServiceOverview(open: boolean): {
  info: ServiceInfo | undefined
  settings: SettingsView | undefined
  sessions: SessionRecord[]
  error: string | undefined
  reload: () => Promise<void>
} {
  const [info, setInfo] = useState<ServiceInfo>()
  const [settings, setSettings] = useState<SettingsView>()
  const [sessions, setSessions] = useState<SessionRecord[]>([])
  const [error, setError] = useState<string>()
  const reload = useCallback(async () => {
    try {
      const [nextInfo, nextSettings, nextSessions] = await Promise.all([getInfo(), getSettings(), listSessions()])
      setInfo(nextInfo)
      setSettings(nextSettings)
      setSessions(nextSessions)
      setError(undefined)
    } catch (failure) {
      setError(describeError(failure))
    }
  }, [])
  useEffect(() => {
    if (!open) return
    void reload()
  }, [open, reload])
  return { info, settings, sessions, error, reload }
}

function ControlOverlay({ ctx }: { ctx: HarnessContext }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'sessions' | 'settings'>('sessions')
  const { info, settings, sessions, error, reload } = useServiceOverview(open)
  const [cwd, setCwd] = useState('')
  const [title, setTitle] = useState('')
  const [provider, setProvider] = useState<ProviderSettings>()
  const [keyInput, setKeyInput] = useState('')
  const [busy, setBusy] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [actionError, setActionError] = useState<string>()
  const [launcherInfo, setLauncherInfo] = useState<ServiceInfo>()
  const activeSessionId = useActiveSessionId(ctx)
  const control = useSessionControl(activeSessionId, ctx)
  const approvalCount = control.view?.approvals.length ?? 0

  useEffect(() => {
    let active = true
    void getInfo().then(value => { if (active) setLauncherInfo(value) }).catch(() => {})
    return () => { active = false }
  }, [])
  useEffect(() => {
    if (info !== undefined && cwd === '') setCwd(info.defaultWorkspace)
  }, [info, cwd])
  useEffect(() => { if (info !== undefined) setLauncherInfo(info) }, [info])
  useEffect(() => {
    if (settings !== undefined) setProvider({ ...settings.provider })
  }, [settings])
  useEffect(() => {
    if (!open) setKeyInput('')
  }, [open])

  const saveSettings = async (): Promise<void> => {
    if (provider === undefined) return
    setBusy('save')
    setActionError(undefined)
    setNotice(undefined)
    try {
      const update: { provider: ProviderSettings; apiKey?: string } = {
        provider: {
          baseUrl: provider.baseUrl.trim(),
          model: provider.model.trim(),
          reasoningEffort: provider.reasoningEffort,
          contextWindow: Number(provider.contextWindow),
          maxOutputTokens: Number(provider.maxOutputTokens),
        },
      }
      if (keyInput.trim() !== '') update.apiKey = keyInput.trim()
      const next = await putSettings(update)
      setKeyInput('')
      setNotice('设置已保存')
      await reload()
      setProvider({ ...next.provider })
    } catch (failure) {
      setActionError(describeError(failure))
    } finally {
      setBusy(undefined)
    }
  }

  const clearKey = async (): Promise<void> => {
    setBusy('clear')
    setActionError(undefined)
    setNotice(undefined)
    try {
      await putSettings({ apiKey: null })
      setKeyInput('')
      setNotice('已清除保存的 API key')
      await reload()
    } catch (failure) {
      setActionError(describeError(failure))
    } finally {
      setBusy(undefined)
    }
  }

  const create = async (): Promise<void> => {
    setBusy('create')
    setActionError(undefined)
    setNotice(undefined)
    try {
      const record = await createSession({
        cwd: cwd.trim() === '' ? undefined : cwd.trim(),
        ...(title.trim() === '' ? {} : { title: title.trim() }),
      })
      await ctx.sessions.refresh()
      await reload()
      setTitle('')
      setNotice('已创建会话 ' + record.sessionId)
      ctx.uiWorkspace.openSession(record.sessionId)
    } catch (failure) {
      setActionError(describeError(failure))
    } finally {
      setBusy(undefined)
    }
  }

  const choose = (session: SessionRecord): void => {
    ctx.uiWorkspace.openSession(session.sessionId)
  }

  return (
    <div
      style={overlayLayer}
      data-helm-control
      data-helm-active-session={activeSessionId ?? ''}
      data-helm-approvals={approvalCount}
    >
      {open && (
        <section
          style={panel}
          aria-label="HelmHarness 控制面板"
          data-helm-active-session={activeSessionId ?? ''}
          data-helm-approvals={approvalCount}
        >
          <div style={{ ...row, justifyContent: 'space-between' }}>
            <strong>HelmHarness 控制</strong>
            <div style={row}>
              {info !== undefined && <span style={badge(info.demo)}>{info.demo ? '受控模式 · demo' : '真实服务'}</span>}
              <Button size="sm" variant="ghost" onClick={() => { setOpen(false); setKeyInput('') }}>关闭</Button>
            </div>
          </div>
          {info !== undefined && (
            <div style={{ ...muted, marginTop: 4 }}>
              模型 {info.model} · 默认工作区 {shortPath(info.defaultWorkspace)}
            </div>
          )}
          {error !== undefined && <div style={errorText}>服务不可用：{error}</div>}
          <div style={{ ...row, gap: 14, marginTop: 10, borderBottom: '1px solid var(--dsw-alias-border-l1)' }}>
            <button style={tabButton(tab === 'sessions')} onClick={() => setTab('sessions')}>会话与工作区</button>
            <button style={tabButton(tab === 'settings')} onClick={() => setTab('settings')}>模型与输出</button>
          </div>

          {tab === 'sessions' && (
            <div style={{ ...column, marginTop: 10 }}>
              <label style={label}>工作目录
                <Input value={cwd} onChange={event => setCwd(event.target.value)} placeholder="绝对路径" />
              </label>
              <div style={row}>
                <Input value={title} onChange={event => setTitle(event.target.value)} placeholder="标题（可选）" />
                <Button size="sm" variant="primary" disabled={busy === 'create'} onClick={() => { void create() }}>
                  {busy === 'create' ? '创建中…' : '创建会话'}
                </Button>
              </div>
              <div style={{ ...column, marginTop: 4 }}>
                {sessions.length === 0 && <div style={muted}>暂无会话</div>}
                {sessions.map(session => (
                  <div key={session.sessionId} data-helm-session-id={session.sessionId} style={{ ...row, justifyContent: 'space-between', padding: '6px 0', borderTop: '1px solid var(--dsw-alias-border-l1)' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {session.title ?? '未命名会话'}
                      </div>
                      <div style={{ ...muted, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {shortPath(session.cwd)}
                      </div>
                    </div>
                    <Button size="sm" variant={activeSessionId === session.sessionId ? 'primary' : 'ghost'} onClick={() => choose(session)}>
                      {activeSessionId === session.sessionId ? '当前' : '打开'}
                    </Button>
                  </div>
                ))}
              </div>
              <SessionPanel control={control} />
            </div>
          )}

          {tab === 'settings' && provider !== undefined && settings !== undefined && (
            <div style={{ ...column, marginTop: 10 }}>
              <label style={label}>Origin / base URL
                <Input value={provider.baseUrl} onChange={event => setProvider({ ...provider, baseUrl: event.target.value })} placeholder="https://api.deepseek.com" />
              </label>
              <label style={label}>API key（只写不回显）
                <Input
                  type="password"
                  autoComplete="new-password"
                  value={keyInput}
                  onChange={event => setKeyInput(event.target.value)}
                  placeholder={settings.hasApiKey ? '已保存；输入新 key 以替换' : '尚未配置'}
                />
              </label>
              <div style={{ ...row, justifyContent: 'space-between', ...muted }}>
                <span>凭据来源：{settings.credentialSource}{settings.hasApiKey ? ' · 已配置' : ' · 未配置'}</span>
                <Button size="sm" variant="ghost" disabled={busy === 'clear' || !settings.hasApiKey} onClick={() => { void clearKey() }}>清除密钥</Button>
              </div>
              <label style={label}>模型
                <Input value={provider.model} onChange={event => setProvider({ ...provider, model: event.target.value })} />
              </label>
              <label style={label}>Reasoning effort
                <select
                  value={provider.reasoningEffort}
                  onChange={event => setProvider({ ...provider, reasoningEffort: event.target.value })}
                  style={textarea}
                >
                  <option value="low">low</option>
                  <option value="high">high</option>
                  <option value="max">max</option>
                </select>
              </label>
              <div style={row}>
                <label style={{ ...label, flex: 1 }}>Context window
                  <Input
                    type="number"
                    value={String(provider.contextWindow)}
                    onChange={event => setProvider({ ...provider, contextWindow: Number(event.target.value) })}
                  />
                </label>
                <label style={{ ...label, flex: 1 }}>Max output
                  <Input
                    type="number"
                    value={String(provider.maxOutputTokens)}
                    onChange={event => setProvider({ ...provider, maxOutputTokens: Number(event.target.value) })}
                  />
                </label>
              </div>
              <div style={row}>
                <Button size="sm" variant="primary" disabled={busy === 'save'} onClick={() => { void saveSettings() }}>
                  {busy === 'save' ? '保存中…' : '保存设置'}
                </Button>
              </div>
              {notice !== undefined && <div style={successText}>{notice}</div>}
              {actionError !== undefined && <div style={errorText}>{actionError}</div>}
            </div>
          )}
        </section>
      )}
      {approvalCount > 0 && (
        <span data-helm-approval-badge style={approvalBadge}>待审批 {approvalCount}</span>
      )}
      {launcherInfo?.demo === true && <span data-helm-demo style={badge(true)}>受控模式</span>}
      <Button
        size="md"
        variant="primary"
        onClick={() => {
          if (launcherInfo !== undefined && !launcherInfo.configured) setTab('settings')
          setOpen(value => !value)
        }}
        aria-expanded={open}
        data-helm-active-session={activeSessionId ?? ''}
        data-helm-approvals={approvalCount}
      >
        {launcherInfo !== undefined && !launcherInfo.configured ? '配置模型' : 'Harness 控制'}
      </Button>
    </div>
  )
}

function useSessionControl(sessionId: string | undefined, ctx: HarnessContext): {
  sessionId: string | undefined
  view: SessionView | undefined
  info: ServiceInfo | undefined
  error: string | undefined
  streamState: 'connecting' | 'live' | 'reconnecting'
  busy: string | undefined
  actionError: string | undefined
  notice: string | undefined
  refresh: () => Promise<void>
  cancel: () => Promise<void>
  compact: () => Promise<void>
  decide: (approval: ApprovalRequest, decision: 'approve' | 'deny') => Promise<void>
} {
  const [view, setView] = useState<SessionView>()
  const [info, setInfo] = useState<ServiceInfo>()
  const [error, setError] = useState<string>()
  const [streamState, setStreamState] = useState<'connecting' | 'live' | 'reconnecting'>('connecting')
  const [busy, setBusy] = useState<string>()
  const [actionError, setActionError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const currentSession = useRef(sessionId)
  currentSession.current = sessionId
  const refresh = useCallback(async () => {
    if (sessionId === undefined) {
      setView(undefined)
      setInfo(undefined)
      setError(undefined)
      return
    }
    try {
      const [nextView, nextInfo] = await Promise.all([getSession(sessionId), getInfo()])
      if (currentSession.current !== sessionId) return
      setView(nextView)
      setInfo(nextInfo)
      setError(undefined)
    } catch (failure) {
      if (currentSession.current !== sessionId) return
      setError(describeError(failure))
    }
  }, [sessionId])

  useEffect(() => {
    setNotice(undefined)
    if (sessionId === undefined) {
      setView(undefined)
      setInfo(undefined)
      setError(undefined)
      setStreamState('connecting')
      return
    }
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    setView(undefined)
    setError(undefined)
    setStreamState('connecting')
    void refresh()
    const source = new EventSource(streamPath(sessionId))
    source.onopen = () => { if (active) setStreamState('live') }
    source.onerror = () => { if (active) setStreamState('reconnecting') }
    const onRecord = (event: Event) => {
      if (!active) return
      if (!(event instanceof MessageEvent)) return
      try {
        const parsed = streamRecordSchema.parse(JSON.parse(event.data))
        const message = describeCompaction(parsed.event)
        if (message !== undefined) setNotice(message)
      } catch {
        // A malformed frame still triggers a projection re-read below.
      }
      if (timer !== undefined) return
      timer = setTimeout(() => { timer = undefined; if (active) void refresh() }, 120)
    }
    source.onmessage = onRecord
    source.addEventListener('record', onRecord)
    return () => {
      active = false
      if (timer !== undefined) clearTimeout(timer)
      source.close()
    }
  }, [sessionId, refresh])

  const runAction = async (key: string, operation: () => Promise<unknown>): Promise<void> => {
    if (sessionId === undefined) return
    setBusy(key)
    setActionError(undefined)
    setNotice(undefined)
    try {
      await operation()
      await refresh()
      await ctx.sessions.refresh()
    } catch (failure) {
      setActionError(describeError(failure))
    } finally {
      setBusy(undefined)
    }
  }

  return {
    sessionId,
    view: view?.session.sessionId === sessionId ? view : undefined,
    info,
    error,
    streamState,
    busy,
    actionError,
    notice,
    refresh,
    cancel: () => runAction('cancel', () => sessionId === undefined ? Promise.resolve() : cancelSession(sessionId)),
    compact: () => runAction('compact', () => sessionId === undefined ? Promise.resolve() : compactSession(sessionId, crypto.randomUUID())),
    decide: (approval, decision) => runAction(approval.approvalId, () => decideApproval(approval.approvalId, decision)),
  }
}

function SessionPanel({ control }: { control: ReturnType<typeof useSessionControl> }): JSX.Element {
  const active = control.sessionId !== undefined
  const activity = control.view?.activity
  const activityLabel = !active
    ? '无活动会话'
    : activity === undefined
      ? '读取中'
      : activity.kind === 'idle'
        ? '空闲'
        : activity.kind === 'run'
          ? '运行中 · ' + activity.run.status
          : '压缩中'
  const approvals = control.view?.approvals ?? []
  return (
    <section style={aside} data-helm-session-control data-helm-session-id={control.sessionId ?? ''}>
      <div style={{ ...row, justifyContent: 'space-between' }}>
        <strong>Harness</strong>
        <span style={muted}>{activityLabel}{control.streamState === 'live' ? ' · 已连接' : control.streamState === 'reconnecting' ? ' · 重连中' : ' · 连接中'}</span>
      </div>
      <div style={{ ...muted, marginTop: 2 }}>
        {!active ? '打开或创建一个会话后显示控制' : control.view === undefined ? '读取会话…' : shortPath(control.view.session.cwd)}
        {active && control.info !== undefined ? ' · ' + control.info.model : ''}
      </div>
      {control.error !== undefined && <div style={errorText}>{control.error}</div>}
      {approvals.length > 0 && (
        <div style={{ ...column, marginTop: 6 }}>
          <strong style={{ fontSize: 12 }}>待审批 · {approvals.length}</strong>
          {approvals.map(approval => (
            <div key={approval.approvalId} style={{ borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: 6, marginTop: 2 }}>
              <div style={{ fontWeight: 600 }}>{approval.toolName}</div>
              <pre style={code}>{formatValue(approval.input)}</pre>
              <div style={row}>
                <Button size="sm" variant="primary" disabled={control.busy === approval.approvalId} onClick={() => { void control.decide(approval, 'approve') }}>批准一次</Button>
                <Button size="sm" variant="outline" disabled={control.busy === approval.approvalId} onClick={() => { void control.decide(approval, 'deny') }}>拒绝</Button>
              </div>
            </div>
          ))}
        </div>
      )}
      {approvals.length === 0 && control.view !== undefined && <div style={{ ...muted, marginTop: 6 }}>无待审批</div>}
      <div style={{ ...row, marginTop: 8, flexWrap: 'wrap' }}>
        <Button
          size="sm"
          variant="outline"
          disabled={!active || activity === undefined || activity.kind === 'idle' || control.busy === 'cancel'}
          onClick={() => { void control.cancel() }}
        >
          {control.busy === 'cancel' ? '停止中…' : '停止'}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!active || activity?.kind !== 'idle' || control.busy === 'compact'}
          onClick={() => { void control.compact() }}
        >
          {control.busy === 'compact' ? '压缩中…' : '压缩'}
        </Button>
        <Button size="sm" variant="ghost" disabled={!active} onClick={() => { void control.refresh() }}>刷新</Button>
      </div>
      {control.actionError !== undefined && <div style={errorText}>{control.actionError}</div>}
      {control.notice !== undefined && <div role="status" style={muted}>{control.notice}</div>}
      {control.view?.checkpoint !== null && control.view?.checkpoint !== undefined && (
        <div style={{ ...muted, marginTop: 6 }}>已有压缩检查点</div>
      )}
    </section>
  )
}

/** Register the control plane into the native shell overlay slot. */
export function apply(ctx: HarnessContext): void {
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register({ name: 'shell.overlay', id: 'helm-control' }, () => <ControlOverlay ctx={ctx} />))
  // Session controls live in the shell overlay so they stay interactive on
  // narrow layouts; the chat aside slot is intentionally not used here.

}
