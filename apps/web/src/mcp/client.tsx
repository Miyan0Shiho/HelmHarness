/**
 * HelmHarness MCP settings plugin, mounted into the native DSH
 * settings.section slot. It talks only to the frozen MCP REST contract in
 * apps/web/shared/mcp-contract.ts and uses native DSH primitives and tokens.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Button, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  MCP_CONTRACT_VERSION,
  type McpServerConfigView,
  type McpServerCreateInput,
  type McpServerSessionStatus,
  type McpServerUpdateInput,
  type McpServersView,
  type McpSessionView,
  type McpTransportDetails,
  type McpTrustState,
} from '../../shared/mcp-contract.ts'
import {
  McpApiError,
  connectMcpServer,
  createMcpServer,
  deleteMcpServer,
  describeMcpError,
  disconnectMcpServer,
  getMcpServers,
  getSessionMcp,
  listSessions,
  trustMcpServer,
  updateMcpServer,
  type SessionSummary,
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

const SETTINGS_SECTION_ID = 'helmharness-mcp'
const SELECTED_SESSION_KEY = 'helmharness.mcp.session'
const PAGE_WIDTH = 760

const page: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 24,
  maxWidth: PAGE_WIDTH,
  paddingTop: 8,
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 13,
  lineHeight: 1.5,
}
const headerRow: CSSProperties = { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }
const title: CSSProperties = { margin: 0, fontSize: 18, lineHeight: '26px', fontWeight: 600 }
const subtitle: CSSProperties = { margin: 0, color: 'var(--dsw-alias-label-secondary)' }
const ledger: CSSProperties = { borderTop: '1px solid var(--dsw-alias-border-l1)' }
const row: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const mono: CSSProperties = { fontFamily: 'var(--ds-font-family-code)', fontSize: 12, overflowWrap: 'anywhere' }
const hint: CSSProperties = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 }
const failureText: CSSProperties = { color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere' }
const successText: CSSProperties = { color: 'var(--dsw-alias-state-success-primary)' }
const editor: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 16,
  margin: '4px 0 20px',
  padding: 16,
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 12,
  background: 'var(--dsw-alias-bg-layer-1)',
}
const field: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 6 }
const fieldLabel: CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, color: 'var(--dsw-alias-label-secondary)', fontSize: 12 }
const selectStyle: CSSProperties = {
  boxSizing: 'border-box',
  width: '100%',
  minWidth: 0,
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
  minHeight: 64,
  padding: '8px 10px',
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 8,
  background: 'var(--dsw-alias-bg-layer-1)',
  color: 'var(--dsw-alias-label-primary)',
  fontFamily: 'var(--ds-font-family-code)',
  fontSize: 12,
  lineHeight: 1.5,
  resize: 'vertical',
}
const review: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  margin: '0 0 20px',
  padding: 16,
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 12,
  background: 'var(--dsw-alias-bg-layer-2)',
}
const definition: CSSProperties = { display: 'grid', gridTemplateColumns: 'minmax(96px, max-content) 1fr', gap: '6px 16px', margin: 0 }
const dt: CSSProperties = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 }
const dd: CSSProperties = { margin: 0, minWidth: 0, overflowWrap: 'anywhere' }

interface SecretRow {
  key: string
  value: string
  saved: boolean
  clear: boolean
  isNew: boolean
}

interface Draft {
  id: string
  revision: number
  label: string
  type: 'stdio' | 'http'
  command: string
  argsText: string
  cwd: string
  url: string
  env: SecretRow[]
  headers: SecretRow[]
  requestTimeoutMs: string
  toolTimeoutMs: string
  reconnect: boolean
}

function draftFor(server: McpServerConfigView | undefined): Draft {
  if (server === undefined) {
    return {
      id: '', revision: 0, label: '', type: 'stdio', command: '', argsText: '', cwd: '', url: '',
      env: [], headers: [], requestTimeoutMs: '30000', toolTimeoutMs: '60000', reconnect: true,
    }
  }
  const transport = server.transport
  return {
    id: server.id,
    revision: server.revision,
    label: server.label ?? '',
    type: transport.type,
    command: transport.type === 'stdio' ? transport.command : '',
    argsText: transport.type === 'stdio' ? transport.args.join('\n') : '',
    cwd: transport.type === 'stdio' ? transport.cwd ?? '' : '',
    url: transport.type === 'http' ? transport.url : '',
    env: transport.type === 'stdio'
      ? transport.envKeys.map(key => ({ key, value: '', saved: true, clear: false, isNew: false }))
      : [],
    headers: transport.type === 'http'
      ? transport.headerKeys.map(key => ({ key, value: '', saved: true, clear: false, isNew: false }))
      : [],
    requestTimeoutMs: String(server.requestTimeoutMs),
    toolTimeoutMs: String(server.toolTimeoutMs),
    reconnect: server.reconnect,
  }
}

function transportSummary(transport: McpTransportDetails): string {
  if (transport.type === 'stdio') return [transport.command, ...transport.args].join(' ')
  return transport.url
}

function shortFingerprint(fingerprint: string): string {
  return fingerprint.length <= 19 ? fingerprint : fingerprint.slice(0, 19) + '…'
}

function statusLabel(status: McpServerSessionStatus | undefined): string {
  switch (status?.state) {
    case 'ready': return '已连接'
    case 'connecting': return '连接中'
    case 'disconnected': return '连接已断开'
    case 'failed': return '连接失败'
    case 'closing': return '断开中'
    case 'closed': return '已关闭'
    default: return '未连接'
  }
}

function statusTone(status: McpServerSessionStatus | undefined): 'success' | 'info' | 'warning' | 'danger' | 'neutral' {
  switch (status?.state) {
    case 'ready': return 'success'
    case 'connecting': return 'info'
    case 'disconnected': return 'warning'
    case 'failed': return 'danger'
    default: return 'neutral'
  }
}

function trustLabel(trust: McpTrustState): string {
  switch (trust) {
    case 'trusted': return '已信任'
    case 'stale': return '配置已变更'
    default: return '未信任'
  }
}

function trustTone(trust: McpTrustState): 'success' | 'warning' | 'outline' {
  if (trust === 'trusted') return 'success'
  if (trust === 'stale') return 'warning'
  return 'outline'
}

function emptySecret(isNew: boolean): SecretRow {
  return { key: '', value: '', saved: false, clear: false, isNew }
}

function buildInput(draft: Draft): { input: McpServerCreateInput | McpServerUpdateInput; error?: string } {
  const id = draft.id.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(id)) return { input: {} as McpServerCreateInput, error: 'id 只能包含字母、数字、下划线和连字符，最长 32 位。' }
  const requestTimeoutMs = Number(draft.requestTimeoutMs)
  const toolTimeoutMs = Number(draft.toolTimeoutMs)
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 600_000) {
    return { input: {} as McpServerCreateInput, error: '请求超时需为 100–600000 的整数毫秒。' }
  }
  if (!Number.isInteger(toolTimeoutMs) || toolTimeoutMs < 100 || toolTimeoutMs > 600_000) {
    return { input: {} as McpServerCreateInput, error: '工具超时需为 100–600000 的整数毫秒。' }
  }
  const rows = draft.type === 'stdio' ? draft.env : draft.headers
  const values: Record<string, string> = {}
  const clears: string[] = []
  for (const secret of rows) {
    const key = secret.key.trim()
    if (key === '') return { input: {} as McpServerCreateInput, error: '敏感项的变量名不能为空。' }
    if (Object.prototype.hasOwnProperty.call(values, key)) {
      return { input: {} as McpServerCreateInput, error: '变量名重复：' + key }
    }
    if (secret.clear) {
      if (secret.saved) clears.push(key)
      continue
    }
    if (secret.value !== '') values[key] = secret.value
    else if (!secret.saved) return { input: {} as McpServerCreateInput, error: '新变量需要填写值，或删除该行。' }
  }
  const base = {
    label: draft.label.trim() === '' ? null : draft.label.trim(),
    requestTimeoutMs,
    toolTimeoutMs,
    reconnect: draft.reconnect,
  }
  if (draft.type === 'stdio') {
    const args = draft.argsText.split('\n').map(line => line.trim()).filter(line => line !== '')
    if (draft.command.trim() === '') return { input: {} as McpServerCreateInput, error: 'stdio 服务器需要命令。' }
    return {
      input: {
        ...base,
        id,
        transport: {
          type: 'stdio',
          command: draft.command.trim(),
          args,
          cwd: draft.cwd.trim() === '' ? null : draft.cwd.trim(),
          env: values,
          clearEnv: clears,
        },
      } as McpServerCreateInput,
    }
  }
  if (draft.url.trim() === '') return { input: {} as McpServerCreateInput, error: 'HTTP 服务器需要 URL。' }
  return {
    input: {
      ...base,
      id,
      transport: {
        type: 'http',
        url: draft.url.trim(),
        headers: values,
        clearHeaders: clears,
      },
    } as McpServerCreateInput,
  }
}

function SecretEditor({ rows, onChange }: {
  readonly rows: SecretRow[]
  readonly onChange: (rows: SecretRow[]) => void
}): ReactNode {
  const update = (index: number, patch: Partial<SecretRow>): void => {
    onChange(rows.map((row, current) => current === index ? { ...row, ...patch } : row))
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {rows.length === 0 && <span style={hint}>没有变量。需要时添加；值只在保存时提交，之后不再回显。</span>}
      {rows.map((secret, index) => (
        <div key={String(index)} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }} data-mcp-secret-row>
          <Input
            aria-label="变量名"
            data-mcp-secret-key
            value={secret.key}
            disabled={secret.saved}
            placeholder="变量名"
            style={{ flex: '1 1 160px' }}
            onChange={event => update(index, { key: event.target.value })}
          />
          <Input
            aria-label="变量值"
            data-mcp-secret-value
            type="password"
            autoComplete="new-password"
            value={secret.value}
            disabled={secret.clear}
            placeholder={secret.saved ? '留空保留' : '值'}
            style={{ flex: '1 1 180px' }}
            onChange={event => update(index, { value: event.target.value })}
          />
          {secret.saved && <Tag tone="quiet">已保存</Tag>}
          {secret.saved && !secret.isNew && (
            <Button
              size="sm"
              variant="ghost"
              data-mcp-secret-clear
              aria-pressed={secret.clear}
              onClick={() => update(index, { clear: !secret.clear, value: '' })}
            >
              {secret.clear ? '撤销清除' : '清除'}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            data-mcp-secret-remove
            onClick={() => onChange(rows.filter((_row, current) => current !== index))}
          >
            移除
          </Button>
        </div>
      ))}
      <div style={row}>
        <Button size="sm" variant="outline" data-mcp-secret-add
          onClick={() => onChange([...rows, emptySecret(true)])}>
          添加变量
        </Button>
      </div>
    </div>
  )
}

function ServersPage(): ReactNode {
  const [servers, setServers] = useState<McpServersView>()
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [selectedSession, setSelectedSession] = useState('')
  const [sessionView, setSessionView] = useState<McpSessionView>()
  const [editing, setEditing] = useState<string | 'new' | undefined>()
  const [reviewing, setReviewing] = useState<string>()
  const [reviewConfirmed, setReviewConfirmed] = useState(false)
  const [draft, setDraft] = useState<Draft>()
  const [deleting, setDeleting] = useState<string>()
  const [busy, setBusy] = useState<string>()
  const [failure, setFailure] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [focusTarget, setFocusTarget] = useState<string>()
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 639px)').matches)
  const editorRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const query = window.matchMedia('(max-width: 639px)')
    const update = (): void => { setNarrow(query.matches) }
    update()
    query.addEventListener('change', update)
    return () => { query.removeEventListener('change', update) }
  }, [])

  const readSession = useCallback(async (sessionId: string, signal?: AbortSignal): Promise<void> => {
    if (sessionId === '') { setSessionView(undefined); return }
    try {
      const view = await getSessionMcp(sessionId, signal)
      setSessionView(view)
    } catch (error) {
      if (signal?.aborted === true) return
      setFailure(describeMcpError(error))
    }
  }, [])

  const load = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const [nextServers, nextSessions] = await Promise.all([getMcpServers(signal), listSessions(signal)])
      if (signal?.aborted === true) return
      setServers(nextServers)
      setSessions(nextSessions)
      const remembered = window.localStorage.getItem(SELECTED_SESSION_KEY) ?? ''
      const selected = nextSessions.some(session => session.sessionId === remembered)
        ? remembered
        : nextSessions[0]?.sessionId ?? ''
      setSelectedSession(selected)
      if (selected !== '') await readSession(selected, signal)
      setFailure(undefined)
    } catch (error) {
      if (signal?.aborted === true) return
      setFailure(describeMcpError(error))
    }
  }, [readSession])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => { controller.abort() }
  }, [load])

  useEffect(() => {
    if (editing === undefined) return
    editorRef.current?.querySelector<HTMLElement>('input, textarea, select')?.focus()
  }, [editing])

  useEffect(() => {
    if (editing !== undefined || focusTarget === undefined) return
    const target = document.querySelector<HTMLElement>('[data-mcp-edit="' + CSS.escape(focusTarget) + '"]')
    target?.focus()
    setFocusTarget(undefined)
  }, [editing, focusTarget])

  const refresh = async (): Promise<void> => {
    setBusy('refresh')
    setFailure(undefined)
    try {
      const [nextServers, nextSessions] = await Promise.all([getMcpServers(), listSessions()])
      setServers(nextServers)
      setSessions(nextSessions)
      const selected = nextSessions.some(session => session.sessionId === selectedSession)
        ? selectedSession
        : nextSessions[0]?.sessionId ?? ''
      if (selected !== selectedSession) {
        setSelectedSession(selected)
        if (selected === '') window.localStorage.removeItem(SELECTED_SESSION_KEY)
        else window.localStorage.setItem(SELECTED_SESSION_KEY, selected)
      }
      await readSession(selected)
      setNotice('已刷新')
    } catch (error) {
      setFailure(describeMcpError(error))
    } finally {
      setBusy(undefined)
    }
  }

  const chooseSession = async (sessionId: string): Promise<void> => {
    setSelectedSession(sessionId)
    window.localStorage.setItem(SELECTED_SESSION_KEY, sessionId)
    setFailure(undefined)
    await readSession(sessionId)
  }

  const openNew = (): void => {
    setDraft(draftFor(undefined))
    setEditing('new')
    setReviewing(undefined)
    setDeleting(undefined)
    setFailure(undefined)
    setNotice(undefined)
  }

  const openEdit = (server: McpServerConfigView): void => {
    setDraft(draftFor(server))
    setEditing(server.id)
    setReviewing(undefined)
    setDeleting(undefined)
    setFailure(undefined)
  }

  const closeEditor = (): void => {
    const target = editing === 'new' ? undefined : editing
    setEditing(undefined)
    setDraft(undefined)
    setDeleting(undefined)
    if (target !== undefined) setFocusTarget(target)
  }

  const save = async (): Promise<void> => {
    if (draft === undefined) return
    const { input, error } = buildInput(draft)
    if (error !== undefined) { setFailure(error); return }
    setBusy('save')
    setFailure(undefined)
    setNotice(undefined)
    try {
      const isNew = editing === 'new'
      let next: McpServersView
      if (isNew) {
        next = await createMcpServer(input as McpServerCreateInput)
      } else {
        const { id: _id, ...write } = input as McpServerCreateInput
        next = await updateMcpServer(draft.id, { ...(write as McpServerUpdateInput), expectedRevision: draft.revision })
      }
      setServers(next)
      const saved = next.servers.find(server => server.id === draft.id)
      if (saved !== undefined && saved.trust !== 'trusted') {
        setReviewing(saved.id)
        setReviewConfirmed(false)
      }
      setNotice(isNew ? '服务器已保存。审阅并信任后才能连接。' : '服务器配置已保存。')
      closeEditor()
      if (selectedSession !== '') await readSession(selectedSession)
    } catch (saveError) {
      setFailure(describeMcpError(saveError))
    } finally {
      setBusy(undefined)
    }
  }

  const trust = async (server: McpServerConfigView, trusted: boolean): Promise<void> => {
    setBusy('trust:' + server.id)
    setFailure(undefined)
    setNotice(undefined)
    try {
      const next = await trustMcpServer(server.id, { trusted, expectedFingerprint: server.fingerprint })
      setServers(next)
      setReviewConfirmed(false)
      setReviewing(undefined)
      setNotice(trusted ? '已信任当前配置版本' : '已撤销信任；现有连接会在重新审阅前保持不可用')
      if (selectedSession !== '') await readSession(selectedSession)
    } catch (trustError) {
      setFailure(describeMcpError(trustError))
    } finally {
      setBusy(undefined)
    }
  }

  const connect = async (server: McpServerConfigView): Promise<void> => {
    if (selectedSession === '') { setFailure('先在 DSH 中创建一个会话，再选择要连接的会话。'); return }
    setBusy('connect:' + server.id)
    setFailure(undefined)
    setNotice(undefined)
    try {
      const view = await connectMcpServer(selectedSession, server.id)
      setSessionView(view)
      setNotice('已连接 ' + server.id)
    } catch (connectError) {
      // A failed connect is also written into the server row; do not print the
      // same message twice. Other failures (busy, trust) still need the banner.
      if (!(connectError instanceof McpApiError && connectError.code === 'MCP_CONNECT_FAILED')) {
        setFailure(describeMcpError(connectError))
      }
      await readSession(selectedSession)
    } finally {
      setBusy(undefined)
    }
  }

  const disconnect = async (server: McpServerConfigView): Promise<void> => {
    if (selectedSession === '') return
    setBusy('disconnect:' + server.id)
    setFailure(undefined)
    setNotice(undefined)
    try {
      const view = await disconnectMcpServer(selectedSession, server.id)
      setSessionView(view)
      setNotice('已断开 ' + server.id)
    } catch (disconnectError) {
      setFailure(describeMcpError(disconnectError))
      await readSession(selectedSession)
    } finally {
      setBusy(undefined)
    }
  }

  const remove = async (server: McpServerConfigView): Promise<void> => {
    if (deleting !== server.id) { setDeleting(server.id); return }
    setBusy('remove:' + server.id)
    setFailure(undefined)
    setNotice(undefined)
    try {
      const next = await deleteMcpServer(server.id)
      setServers(next)
      if (editing === server.id) closeEditor()
      if (reviewing === server.id) setReviewing(undefined)
      setNotice('已删除 ' + server.id)
      if (selectedSession !== '') await readSession(selectedSession)
    } catch (removeError) {
      setFailure(describeMcpError(removeError))
    } finally {
      setDeleting(undefined)
      setBusy(undefined)
    }
  }

  const statusFor = (serverId: string): McpServerSessionStatus | undefined =>
    sessionView?.servers.find(server => server.config.id === serverId)?.status

  const connectedCount = servers?.servers.filter(server => statusFor(server.id)?.state === 'ready').length ?? 0

  if (servers === undefined) {
    return (
      <div style={page} data-mcp-settings>
        <span style={hint}>{failure === undefined ? '正在读取 MCP 设置…' : <span style={failureText}>{failure}</span>}</span>
      </div>
    )
  }

  return (
    <div style={page} data-mcp-settings data-mcp-contract={MCP_CONTRACT_VERSION}>
      <div style={headerRow}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: '1 1 300px', minWidth: 0 }}>
          <h2 style={title}>MCP 服务器</h2>
          <p style={subtitle}>配置 stdio 或 Streamable HTTP 服务器；审阅后信任，再连接到选定会话。配置本身不会启动外部程序。</p>
        </div>
        <Button size="md" variant="primary" data-mcp-add onClick={openNew}>添加服务器</Button>
      </div>

      <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }} aria-label="连接目标">
        <div style={{ ...row, alignItems: 'flex-end' }}>
          <div style={{ ...field, flex: '1 1 320px', minWidth: 0 }}>
            <label style={fieldLabel} htmlFor="mcp-session">连接的会话</label>
            <select
              id="mcp-session"
              data-mcp-session-select
              style={selectStyle}
              value={selectedSession}
              onChange={event => { void chooseSession(event.target.value) }}
            >
              {sessions.length === 0 && <option value="">没有会话</option>}
              {sessions.map(session => (
                <option key={session.sessionId} value={session.sessionId}>
                  {(session.title ?? session.cwd ?? session.sessionId) + ' · ' + session.sessionId.slice(0, 8)}
                </option>
              ))}
            </select>
          </div>
          <Button size="sm" variant="outline" data-mcp-refresh disabled={busy !== undefined} onClick={() => { void refresh() }}>
            {busy === 'refresh' ? '刷新中…' : '刷新状态'}
          </Button>
          <span style={hint} data-mcp-summary>
            {servers.servers.length} 个服务器 · 当前会话已连接 {connectedCount}
          </span>
        </div>
        {sessions.length === 0 && <span style={hint}>还没有会话。先在 DSH 中新建会话，再回到这里选择它。</span>}
      </section>

      {(notice !== undefined || failure !== undefined) && (
        <div style={{ ...row, minHeight: 20 }} role="status" aria-live="polite">
          {notice !== undefined && <span style={successText} data-mcp-notice>{notice}</span>}
          {failure !== undefined && <span style={failureText} data-mcp-error>{failure}</span>}
        </div>
      )}

      {servers.servers.length === 0 && editing === undefined ? (
        <section style={{ ...row, justifyContent: 'space-between', padding: '20px 0', borderTop: '1px solid var(--dsw-alias-border-l1)' }} data-mcp-empty>
          <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>还没有 MCP 服务器。添加一个 stdio 或 HTTP 服务器开始。</span>
          <Button size="sm" variant="outline" onClick={openNew}>添加服务器</Button>
        </section>
      ) : (
        <div style={ledger}>
          {servers.servers.map(server => {
            const status = statusFor(server.id)
            const isEditing = editing === server.id
            const isReviewing = reviewing === server.id
            const isNew = editing === 'new'
            return (
              <article key={server.id} data-mcp-server data-server-id={server.id}
                style={{ padding: narrow ? '14px 0' : '16px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)' }}>
                <div style={{ display: 'flex', flexDirection: narrow ? 'column' : 'row', alignItems: narrow ? 'stretch' : 'flex-start', gap: 12 }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minWidth: 0 }}>
                    <div style={row}>
                      <strong style={{ fontSize: 14 }}>{server.label === null || server.label === '' ? server.id : server.label}</strong>
                      {server.label !== null && server.label !== '' && <span style={{ ...mono, color: 'var(--dsw-alias-label-tertiary)' }}>{server.id}</span>}
                      <Tag tone="outline">{server.transport.type === 'stdio' ? 'stdio' : 'http'}</Tag>
                      <Tag tone={trustTone(server.trust)}>{trustLabel(server.trust)}</Tag>
                      <Tag tone={statusTone(status)}>{statusLabel(status)}</Tag>
                    </div>
                    <span style={{ ...mono, color: 'var(--dsw-alias-label-secondary)' }} data-mcp-endpoint>{transportSummary(server.transport)}</span>
                  </div>
                  <div style={{ ...row, flex: narrow ? '1 1 auto' : '0 0 auto' }}>
                    <Button size="sm" variant="ghost" data-mcp-edit={server.id}
                      disabled={busy !== undefined} onClick={() => openEdit(server)}>编辑</Button>
                    <Button size="sm" variant="ghost" data-mcp-review
                      disabled={busy !== undefined}
                      onClick={() => { setReviewing(isReviewing ? undefined : server.id); setReviewConfirmed(false) }}>
                      {server.trust === 'trusted' ? '查看' : '审阅'}
                    </Button>
                    {status !== undefined && status.state !== 'idle' && status.state !== 'closed' ? (
                      <Button size="sm" variant="outline" data-mcp-disconnect
                        disabled={busy !== undefined || selectedSession === ''}
                        onClick={() => { void disconnect(server) }}>
                        {busy === 'disconnect:' + server.id ? '断开中…' : '断开'}
                      </Button>
                    ) : (
                      <Button size="sm" variant="outline" data-mcp-connect
                        disabled={busy !== undefined || server.trust !== 'trusted' || selectedSession === ''}
                        title={server.trust === 'trusted' ? '' : '需要先审阅并信任当前配置版本'}
                        onClick={() => { void connect(server) }}>
                        {busy === 'connect:' + server.id ? '连接中…' : '连接'}
                      </Button>
                    )}
                  </div>
                </div>
                <div style={{ ...row, marginTop: 8 }}>
                  <span style={hint} data-mcp-status data-state={status?.state ?? 'idle'}>
                    {statusLabel(status)}
                    {status?.state === 'ready' ? ' · ' + String(status.toolCount) + ' 个工具' : ''}
                    {status?.state === 'ready' && status.pendingToolUpdate ? ' · 新目录待下一轮发布' : ''}
                  </span>
                  {server.trust !== 'trusted' && (
                    <span style={hint} data-mcp-trust-hint>需要先审阅并信任当前版本才能连接</span>
                  )}
                  {status?.serverName !== undefined && <span style={hint}>{status.serverName}{status.serverVersion === undefined ? '' : ' ' + status.serverVersion}</span>}
                  {status?.error !== undefined && (
                    <span style={failureText} data-mcp-status-error>
                      {status.error.code} · {status.error.message}
                    </span>
                  )}
                </div>

                {isReviewing && (
                  <section style={review} data-mcp-review-panel>
                    <div style={row}>
                      <strong>审阅当前配置版本</strong>
                      <Tag tone={trustTone(server.trust)}>{trustLabel(server.trust)}</Tag>
                    </div>
                    {server.trust === 'stale' && (
                      <span style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>
                        保存的信任绑定的是旧指纹；原信任已失效，请重新审阅后信任。
                      </span>
                    )}
                    <dl style={definition}>
                      <dt style={dt}>类型</dt><dd style={dd}>{server.transport.type === 'stdio' ? 'stdio' : 'Streamable HTTP'}</dd>
                      <dt style={dt}>{server.transport.type === 'stdio' ? '命令' : 'URL'}</dt>
                      <dd style={{ ...dd, ...mono }} data-mcp-review-endpoint>{transportSummary(server.transport)}</dd>
                      {server.transport.type === 'stdio' && (
                        <>
                          <dt style={dt}>参数</dt>
                          <dd style={{ ...dd, ...mono }}>{server.transport.args.length === 0 ? '（无）' : server.transport.args.join(' ')}</dd>
                          <dt style={dt}>工作目录</dt>
                          <dd style={{ ...dd, ...mono }}>{server.transport.cwd ?? '（继承）'}</dd>
                          <dt style={dt}>环境变量</dt>
                          <dd style={dd}>{server.transport.envKeys.length === 0 ? '（无）' : server.transport.envKeys.join(', ')}</dd>
                        </>
                      )}
                      {server.transport.type === 'http' && (
                        <>
                          <dt style={dt}>请求头</dt>
                          <dd style={dd}>{server.transport.headerKeys.length === 0 ? '（无）' : server.transport.headerKeys.join(', ')}</dd>
                        </>
                      )}
                      <dt style={dt}>指纹</dt>
                      <dd style={{ ...dd, ...mono }} title={server.fingerprint} data-mcp-fingerprint>{server.fingerprint}</dd>
                    </dl>
                    {server.trust !== 'trusted' && (
                      <>
                        <label style={{ ...row, cursor: 'pointer', alignItems: 'flex-start' }}>
                          <input type="checkbox" data-mcp-review-confirm checked={reviewConfirmed}
                            onChange={event => setReviewConfirmed(event.target.checked)} />
                          <span>我已审阅以上命令、地址与敏感项名称；信任只绑定这个指纹版本。</span>
                        </label>
                        <div style={row}>
                          <Button size="sm" variant="primary" data-mcp-trust-confirm
                            disabled={!reviewConfirmed || busy !== undefined}
                            onClick={() => { void trust(server, true) }}>
                            {busy === 'trust:' + server.id ? '信任中…' : '信任此版本'}
                          </Button>
                        </div>
                      </>
                    )}
                    {server.trust === 'trusted' && (
                      <div style={row}>
                        <Button size="sm" variant="outline" data-mcp-untrust
                          disabled={busy !== undefined}
                          onClick={() => { void trust(server, false) }}>
                          撤销信任
                        </Button>
                        <span style={hint}>撤销后需要重新审阅才能连接。</span>
                      </div>
                    )}
                  </section>
                )}

                {isEditing && draft !== undefined && (
                  <div ref={editorRef} style={editor} data-mcp-editor
                    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); closeEditor() } }}>
                    <div style={row}>
                      <strong>{editing === 'new' ? '添加服务器' : '编辑 ' + server.id}</strong>
                    </div>
                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                      <div style={{ ...field, flex: '1 1 200px' }}>
                        <label style={fieldLabel} htmlFor="mcp-id">id（连接后作为工具名前缀）</label>
                        <Input id="mcp-id" data-mcp-field="id" value={draft.id} disabled={editing !== 'new'}
                          onChange={event => setDraft({ ...draft, id: event.target.value })} />
                      </div>
                      <div style={{ ...field, flex: '1 1 200px' }}>
                        <label style={fieldLabel} htmlFor="mcp-label">显示名称（可选）</label>
                        <Input id="mcp-label" data-mcp-field="label" value={draft.label}
                          onChange={event => setDraft({ ...draft, label: event.target.value })} />
                      </div>
                    </div>
                    <div style={field}>
                      <span style={fieldLabel}>传输方式</span>
                      <div style={row} role="radiogroup" aria-label="传输方式">
                        <Button size="sm" variant={draft.type === 'stdio' ? 'primary' : 'outline'} role="radio"
                          aria-checked={draft.type === 'stdio'} data-mcp-transport="stdio"
                          onClick={() => setDraft({ ...draft, type: 'stdio' })}>stdio</Button>
                        <Button size="sm" variant={draft.type === 'http' ? 'primary' : 'outline'} role="radio"
                          aria-checked={draft.type === 'http'} data-mcp-transport="http"
                          onClick={() => setDraft({ ...draft, type: 'http' })}>Streamable HTTP</Button>
                      </div>
                    </div>
                    {draft.type === 'stdio' ? (
                      <>
                        <div style={field}>
                          <label style={fieldLabel} htmlFor="mcp-command">命令</label>
                          <Input id="mcp-command" data-mcp-field="command" value={draft.command}
                            placeholder="例如 /usr/local/bin/my-mcp-server"
                            onChange={event => setDraft({ ...draft, command: event.target.value })} />
                        </div>
                        <div style={field}>
                          <label style={fieldLabel} htmlFor="mcp-args">参数（每行一个）</label>
                          <textarea id="mcp-args" data-mcp-field="args" style={textareaStyle} value={draft.argsText}
                            onChange={event => setDraft({ ...draft, argsText: event.target.value })} />
                        </div>
                        <div style={field}>
                          <label style={fieldLabel} htmlFor="mcp-cwd">工作目录（可选）</label>
                          <Input id="mcp-cwd" data-mcp-field="cwd" value={draft.cwd}
                            onChange={event => setDraft({ ...draft, cwd: event.target.value })} />
                        </div>
                        <div style={field}>
                          <span style={fieldLabel}>环境变量（只写不回显）</span>
                          <SecretEditor rows={draft.env} onChange={rows => setDraft({ ...draft, env: rows })} />
                        </div>
                      </>
                    ) : (
                      <>
                        <div style={field}>
                          <label style={fieldLabel} htmlFor="mcp-url">URL</label>
                          <Input id="mcp-url" data-mcp-field="url" value={draft.url}
                            placeholder="https://example.test/mcp"
                            onChange={event => setDraft({ ...draft, url: event.target.value })} />
                        </div>
                        <div style={field}>
                          <span style={fieldLabel}>请求头（只写不回显）</span>
                          <SecretEditor rows={draft.headers} onChange={rows => setDraft({ ...draft, headers: rows })} />
                        </div>
                      </>
                    )}
                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                      <div style={{ ...field, flex: '1 1 180px' }}>
                        <label style={fieldLabel} htmlFor="mcp-request-timeout">请求超时（毫秒）</label>
                        <Input id="mcp-request-timeout" data-mcp-field="requestTimeout" type="number" value={draft.requestTimeoutMs}
                          onChange={event => setDraft({ ...draft, requestTimeoutMs: event.target.value })} />
                      </div>
                      <div style={{ ...field, flex: '1 1 180px' }}>
                        <label style={fieldLabel} htmlFor="mcp-tool-timeout">工具超时（毫秒）</label>
                        <Input id="mcp-tool-timeout" data-mcp-field="toolTimeout" type="number" value={draft.toolTimeoutMs}
                          onChange={event => setDraft({ ...draft, toolTimeoutMs: event.target.value })} />
                      </div>
                    </div>
                    <label style={{ ...row, cursor: 'pointer' }}>
                      <input type="checkbox" data-mcp-field="reconnect" checked={draft.reconnect}
                        onChange={event => setDraft({ ...draft, reconnect: event.target.checked })} />
                      <span>连接意外断开后允许在下次操作时重连（不会重放工具调用）</span>
                    </label>
                    <div style={{ ...row, justifyContent: 'space-between' }}>
                      <div style={row}>
                        <Button size="md" variant="primary" data-mcp-save disabled={busy !== undefined} onClick={() => { void save() }}>
                          {busy === 'save' ? '保存中…' : '保存'}
                        </Button>
                        <Button size="md" variant="ghost" data-mcp-cancel disabled={busy !== undefined} onClick={closeEditor}>取消</Button>
                      </div>
                      {editing !== 'new' && (
                        <Button size="sm" variant="ghost" data-mcp-remove
                          disabled={busy !== undefined}
                          style={{ color: deleting === server.id ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-tertiary)' }}
                          onClick={() => { void remove(server) }}>
                          {deleting === server.id ? '确认删除' : '删除服务器'}
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </article>
            )
          })}
          {editing === 'new' && draft !== undefined && (
            <article data-mcp-server data-server-id="new" style={{ padding: '16px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)' }}>
              <div ref={editorRef} style={editor} data-mcp-editor
                onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); closeEditor() } }}>
                <div style={row}><strong>添加服务器</strong></div>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ ...field, flex: '1 1 200px' }}>
                    <label style={fieldLabel} htmlFor="mcp-id">id（连接后作为工具名前缀）</label>
                    <Input id="mcp-id" data-mcp-field="id" value={draft.id}
                      onChange={event => setDraft({ ...draft, id: event.target.value })} />
                  </div>
                  <div style={{ ...field, flex: '1 1 200px' }}>
                    <label style={fieldLabel} htmlFor="mcp-label">显示名称（可选）</label>
                    <Input id="mcp-label" data-mcp-field="label" value={draft.label}
                      onChange={event => setDraft({ ...draft, label: event.target.value })} />
                  </div>
                </div>
                <div style={field}>
                  <span style={fieldLabel}>传输方式</span>
                  <div style={row} role="radiogroup" aria-label="传输方式">
                    <Button size="sm" variant={draft.type === 'stdio' ? 'primary' : 'outline'} role="radio"
                      aria-checked={draft.type === 'stdio'} data-mcp-transport="stdio"
                      onClick={() => setDraft({ ...draft, type: 'stdio' })}>stdio</Button>
                    <Button size="sm" variant={draft.type === 'http' ? 'primary' : 'outline'} role="radio"
                      aria-checked={draft.type === 'http'} data-mcp-transport="http"
                      onClick={() => setDraft({ ...draft, type: 'http' })}>Streamable HTTP</Button>
                  </div>
                </div>
                {draft.type === 'stdio' ? (
                  <>
                    <div style={field}>
                      <label style={fieldLabel} htmlFor="mcp-command">命令</label>
                      <Input id="mcp-command" data-mcp-field="command" value={draft.command}
                        placeholder="例如 /usr/local/bin/my-mcp-server"
                        onChange={event => setDraft({ ...draft, command: event.target.value })} />
                    </div>
                    <div style={field}>
                      <label style={fieldLabel} htmlFor="mcp-args">参数（每行一个）</label>
                      <textarea id="mcp-args" data-mcp-field="args" style={textareaStyle} value={draft.argsText}
                        onChange={event => setDraft({ ...draft, argsText: event.target.value })} />
                    </div>
                    <div style={field}>
                      <label style={fieldLabel} htmlFor="mcp-cwd">工作目录（可选）</label>
                      <Input id="mcp-cwd" data-mcp-field="cwd" value={draft.cwd}
                        onChange={event => setDraft({ ...draft, cwd: event.target.value })} />
                    </div>
                    <div style={field}>
                      <span style={fieldLabel}>环境变量（只写不回显）</span>
                      <SecretEditor rows={draft.env} onChange={rows => setDraft({ ...draft, env: rows })} />
                    </div>
                  </>
                ) : (
                  <>
                    <div style={field}>
                      <label style={fieldLabel} htmlFor="mcp-url">URL</label>
                      <Input id="mcp-url" data-mcp-field="url" value={draft.url}
                        placeholder="https://example.test/mcp"
                        onChange={event => setDraft({ ...draft, url: event.target.value })} />
                    </div>
                    <div style={field}>
                      <span style={fieldLabel}>请求头（只写不回显）</span>
                      <SecretEditor rows={draft.headers} onChange={rows => setDraft({ ...draft, headers: rows })} />
                    </div>
                  </>
                )}
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ ...field, flex: '1 1 180px' }}>
                    <label style={fieldLabel} htmlFor="mcp-request-timeout">请求超时（毫秒）</label>
                    <Input id="mcp-request-timeout" data-mcp-field="requestTimeout" type="number" value={draft.requestTimeoutMs}
                      onChange={event => setDraft({ ...draft, requestTimeoutMs: event.target.value })} />
                  </div>
                  <div style={{ ...field, flex: '1 1 180px' }}>
                    <label style={fieldLabel} htmlFor="mcp-tool-timeout">工具超时（毫秒）</label>
                    <Input id="mcp-tool-timeout" data-mcp-field="toolTimeout" type="number" value={draft.toolTimeoutMs}
                      onChange={event => setDraft({ ...draft, toolTimeoutMs: event.target.value })} />
                  </div>
                </div>
                <label style={{ ...row, cursor: 'pointer' }}>
                  <input type="checkbox" data-mcp-field="reconnect" checked={draft.reconnect}
                    onChange={event => setDraft({ ...draft, reconnect: event.target.checked })} />
                  <span>连接意外断开后允许在下次操作时重连（不会重放工具调用）</span>
                </label>
                <div style={row}>
                  <Button size="md" variant="primary" data-mcp-save disabled={busy !== undefined} onClick={() => { void save() }}>
                    {busy === 'save' ? '保存中…' : '保存'}
                  </Button>
                  <Button size="md" variant="ghost" data-mcp-cancel disabled={busy !== undefined} onClick={closeEditor}>取消</Button>
                </div>
              </div>
            </article>
          )}
        </div>
      )}
    </div>
  )
}

/** Register the MCP settings page in the native settings navigation. */
export function apply(context: HarnessContext): void {
  context.slots.inject('settings.section', () => context.slots.register({
    name: 'settings.section',
    id: SETTINGS_SECTION_ID,
    order: 21,
    label: () => 'MCP 服务器',
  }, () => <ServersPage />))
}