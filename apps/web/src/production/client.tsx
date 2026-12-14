/**
 * HelmHarness local client plugin, mounted into native DSH slots.
 *
 * This file contains only presentation and REST calls against the frozen
 * same-origin HelmHarness service contract. Approvals, settings navigation and
 * session chrome come from the published DSH client packages; this plugin adds
 * the HelmHarness model page, the no-key guidance, a richer approval detail
 * renderer, and the compact / new-session actions that the old overlay owned.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { z } from 'zod'
import { Button, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  HarnessApiError,
  cancelSession,
  compactSession,
  createSession,
  getInfo,
  getSession,
  getSettings,
  jsonValueSchema,
  putSettings,
  streamPath,
  streamRecordSchema,
  type JsonValue,
  type ProviderSettings,
  type ServiceInfo,
  type SessionView,
  type SettingsView,
} from './api.ts'
import { WorkflowsControl } from '../workflows/WorkflowsControl.tsx'
import { GoalControl } from '../goals/GoalControl.tsx'
import { DesktopControl } from '../desktop/DesktopControl.tsx'
import { ObservabilityControl } from '../observability/ObservabilityControl.tsx'
import { HooksSettingsSection } from '../hooks/HooksSettingsSection.tsx'
import { FilesArtifactsControl } from '../files/FilesArtifactsControl.tsx'
import { CheckpointsControl } from '../checkpoints/CheckpointsControl.tsx'
import { installImageToolViews, observeImageToolEvent, observeImageToolSnapshot } from '../tool-results/client.tsx'

interface SlotsApi {
  inject(name: string, callback: () => (() => void) | Iterable<() => void>): () => void
  register<P extends object>(options: { name: string; id?: string; priority?: number; order?: number; label?: () => string }, component: (props: P) => ReactNode): () => void
}

interface HarnessContext {
  readonly slots: SlotsApi
  readonly sessions: { refresh(): Promise<void> }
  readonly uiWorkspace: { openSession(sessionId: string): void }
}

export const inject = ['slots', 'sessions', 'uiWorkspace']

const SETTINGS_SECTION_ID = 'helmharness-models'
const SETTINGS_CHANGED_EVENT = 'helmharness:settings-changed'

function describeError(error: unknown): string {
  if (error instanceof HarnessApiError) return error.message + ' (' + error.code + ')'
  return error instanceof Error ? error.message : String(error)
}

function notifySettingsChanged(): void {
  window.dispatchEvent(new Event(SETTINGS_CHANGED_EVENT))
}

function credentialLabel(settings: SettingsView): string {
  if (!settings.hasApiKey) return '未配置'
  switch (settings.credentialSource) {
    case 'saved': return '已保存 · 本机'
    case 'environment': return '来自环境变量'
    default: return '已配置'
  }
}

const page: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 18,
  maxWidth: 620,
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
const field: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 6 }
const fieldLabel: CSSProperties = { display: 'flex', justifyContent: 'space-between', gap: 8, color: 'var(--dsw-alias-label-secondary)', fontSize: 12 }
const hint: CSSProperties = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 }
const errorText: CSSProperties = { color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere' }
const successText: CSSProperties = { color: 'var(--dsw-alias-state-success-primary)' }
const row: CSSProperties = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }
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
const pre: CSSProperties = {
  margin: 0,
  padding: 8,
  maxHeight: 180,
  overflow: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  borderRadius: 8,
  border: '1px solid var(--dsw-alias-border-l1)',
  background: 'var(--dsw-alias-bg-layer-2)',
  color: 'var(--dsw-alias-label-secondary)',
  fontFamily: 'var(--ds-font-family-code)',
  fontSize: 12,
  lineHeight: 1.45,
}

function HelmHarnessSettingsSection(): ReactNode {
  const [settings, setSettings] = useState<SettingsView>()
  const [info, setInfo] = useState<ServiceInfo>()
  const [provider, setProvider] = useState<ProviderSettings>()
  const [keyInput, setKeyInput] = useState('')
  const [busy, setBusy] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [failure, setFailure] = useState<string>()

  const load = useCallback(async () => {
    try {
      const [nextSettings, nextInfo] = await Promise.all([getSettings(), getInfo()])
      setSettings(nextSettings)
      setInfo(nextInfo)
      setProvider({ ...nextSettings.provider })
      setFailure(undefined)
    } catch (error) {
      setFailure(describeError(error))
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const save = async (): Promise<void> => {
    if (provider === undefined || settings === undefined) return
    const previousSettings = settings
    setBusy('save')
    setFailure(undefined)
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
      const originChanged = previousSettings.provider.baseUrl !== next.provider.baseUrl
      setKeyInput('')
      setSettings(next)
      setProvider({ ...next.provider })
      setNotice(previousSettings.hasApiKey && !next.hasApiKey && originChanged
        ? '服务地址已更改，原 API key 已失效，请重新填写 API key'
        : '设置已保存')
      notifySettingsChanged()
    } catch (error) {
      setFailure(describeError(error))
    } finally {
      setBusy(undefined)
    }
  }

  const clearKey = async (): Promise<void> => {
    setBusy('clear')
    setFailure(undefined)
    setNotice(undefined)
    try {
      const next = await putSettings({ apiKey: null })
      setKeyInput('')
      setSettings(next)
      setNotice('已清除保存的 API key')
      notifySettingsChanged()
    } catch (error) {
      setFailure(describeError(error))
    } finally {
      setBusy(undefined)
    }
  }

  if (provider === undefined || settings === undefined) {
    return <div style={page} data-helm-settings>{failure === undefined ? '正在读取设置…' : <span style={errorText}>{failure}</span>}</div>
  }

  return (
    <div style={page} data-helm-settings data-helm-configured={settings.hasApiKey ? 'true' : 'false'}>
      <header style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ ...row, justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0, fontSize: 18, lineHeight: '26px', fontWeight: 600 }}>HelmHarness 模型</h2>
          {info?.demo === true && <Tag tone="warning">受控模式 · demo</Tag>}
        </div>
        <p style={{ margin: 0, color: 'var(--dsw-alias-label-secondary)' }}>
          配置 DeepSeek 模型服务、推理强度与上下文预算。
        </p>
      </header>

      {!settings.hasApiKey && !info?.demo && (
        <div style={{ ...card, borderColor: 'var(--dsw-alias-state-warn-secondary)', background: 'var(--dsw-alias-state-warn-tertiary)' }} data-helm-no-key>
          <strong>尚未配置 API key</strong>
          <div>填写 API key 后即可使用模型服务。</div>
        </div>
      )}

      <section style={card}>
        <div style={field}>
          <label style={fieldLabel} htmlFor="helm-origin">服务地址（Origin）</label>
          <Input id="helm-origin" data-helm-setting-origin value={provider.baseUrl}
            onChange={event => setProvider({ ...provider, baseUrl: event.target.value })} placeholder="https://api.deepseek.com" />
          <span style={hint}>更改服务地址后，已保存的 API key 会失效，需要重新填写。</span>
        </div>
        <div style={field}>
          <label style={fieldLabel} htmlFor="helm-key">API key（只写不回显）</label>
          <Input id="helm-key" data-helm-setting-key type="password" autoComplete="new-password" value={keyInput}
            onChange={event => setKeyInput(event.target.value)}
            placeholder={settings.hasApiKey ? '已保存；输入新 key 以替换' : '尚未配置'} />
          <div style={row}>
            <span style={hint}>{credentialLabel(settings)}</span>
            <Button size="sm" variant="ghost" data-helm-clear-key disabled={busy === 'clear' || !settings.hasApiKey}
              onClick={() => { void clearKey() }}>
              {busy === 'clear' ? '清除中…' : '清除密钥'}
            </Button>
          </div>
        </div>
      </section>

      <section style={card}>
        <div style={field}>
          <label style={fieldLabel} htmlFor="helm-model">模型</label>
          <Input id="helm-model" data-helm-setting-model value={provider.model}
            onChange={event => setProvider({ ...provider, model: event.target.value })} />
        </div>
        <div style={field}>
          <label style={fieldLabel} htmlFor="helm-effort">推理强度</label>
          <select id="helm-effort" data-helm-setting-effort style={selectStyle} value={provider.reasoningEffort}
            onChange={event => setProvider({ ...provider, reasoningEffort: event.target.value })}>
            <option value="low">low</option>
            <option value="high">high</option>
            <option value="max">max</option>
          </select>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
          <div style={{ ...field, flex: '1 1 180px' }}>
            <label style={fieldLabel} htmlFor="helm-context">上下文窗口</label>
            <Input id="helm-context" data-helm-setting-context type="number" value={String(provider.contextWindow)}
              onChange={event => setProvider({ ...provider, contextWindow: Number(event.target.value) })} />
          </div>
          <div style={{ ...field, flex: '1 1 180px' }}>
            <label style={fieldLabel} htmlFor="helm-output">最大输出 token</label>
            <Input id="helm-output" data-helm-setting-output type="number" value={String(provider.maxOutputTokens)}
              onChange={event => setProvider({ ...provider, maxOutputTokens: Number(event.target.value) })} />
          </div>
        </div>
      </section>

      <div style={row}>
        <Button size="md" variant="primary" data-helm-save disabled={busy === 'save'} onClick={() => { void save() }}>
          {busy === 'save' ? '保存中…' : '保存设置'}
        </Button>
        {notice !== undefined && <span role="status" style={successText}>{notice}</span>}
        {failure !== undefined && <span style={errorText}>{failure}</span>}
      </div>
    </div>
  )
}

type SettingsOpener = (sectionId?: string) => void
let settingsOpener: SettingsOpener | undefined
const settingsOpenerListeners = new Set<() => void>()

function publishSettingsOpener(next: SettingsOpener | undefined): void {
  settingsOpener = next
  for (const listener of settingsOpenerListeners) listener()
}

function useSettingsOpener(): SettingsOpener | undefined {
  // A function passed directly to useState is a lazy initializer; wrap it so
  // the opener is stored, never invoked during mount.
  const [value, setValue] = useState<SettingsOpener | undefined>(() => settingsOpener)
  useEffect(() => {
    // React treats a function passed to a state setter as an updater; wrap it
    // so the opener is stored rather than invoked.
    const listener = (): void => { setValue(() => settingsOpener) }
    settingsOpenerListeners.add(listener)
    listener()
    return () => { settingsOpenerListeners.delete(listener) }
  }, [])
  return value
}

function NoKeyNotice({ openSettings }: { openSettings: (sectionId?: string) => void }): ReactNode {
  const [info, setInfo] = useState<ServiceInfo>()
  useEffect(() => {
    publishSettingsOpener(openSettings)
    return () => { if (settingsOpener === openSettings) publishSettingsOpener(undefined) }
  }, [openSettings])
  useEffect(() => {
    let active = true
    const load = (): void => {
      void getInfo().then(value => { if (active) setInfo(value) }).catch(() => {})
    }
    load()
    window.addEventListener(SETTINGS_CHANGED_EVENT, load)
    return () => {
      active = false
      window.removeEventListener(SETTINGS_CHANGED_EVENT, load)
    }
  }, [])
  if (info === undefined || info.configured) return null
  return (
    <div style={{ padding: '0 8px 6px' }} data-helm-no-key-guide>
      <button
        type="button"
        onClick={() => openSettings(SETTINGS_SECTION_ID)}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          width: '100%',
          padding: '8px 10px',
          border: '1px solid var(--dsw-alias-state-warn-secondary)',
          borderRadius: 10,
          background: 'var(--dsw-alias-state-warn-tertiary)',
          color: 'var(--dsw-alias-label-primary)',
          fontFamily: 'inherit',
          fontSize: 12,
          lineHeight: 1.4,
          textAlign: 'left',
          cursor: 'pointer',
        }}
      >
        <span>
          <strong style={{ display: 'block' }}>尚未配置模型</strong>
          <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>添加 API key 后即可开始对话</span>
        </span>
        <span style={{ flex: 'none', color: 'var(--dsw-alias-state-warn-primary)' }}>设置 →</span>
      </button>
    </div>
  )
}

interface ToolRootLike {
  readonly callId?: string
  readonly name?: string
  readonly phase?: string
  readonly argsRaw?: string
  readonly args?: { read?: (field: string) => unknown }
  readonly call?: { readonly name?: string; readonly argsRaw?: string } | null
  readonly kind?: string
}
interface ChatNodeLike {
  readonly kind?: string
  readonly data?: { readonly root?: ToolRootLike }
}
interface ChatSnapshotLike {
  readonly nodes: ReadonlyMap<unknown, ChatNodeLike>
}
interface ApprovalDetailProps {
  readonly callId: string
  /** Session scope of the approval; not the currently selected session. */
  readonly sessionId?: string
  readonly useChat: <T>(selector: (snapshot: ChatSnapshotLike) => T) => T
}

interface ApprovalInputState {
  readonly status: 'loading' | 'ready' | 'missing' | 'error'
  readonly toolName?: string
  readonly input?: JsonValue
  readonly error?: string
}

function useApprovalInput(sessionId: string | undefined, callId: string): ApprovalInputState {
  const [result, setResult] = useState<{
    sessionId: string | undefined; callId: string; state: ApprovalInputState
  }>()
  useEffect(() => {
    const setState = (state: ApprovalInputState): void => { setResult({ sessionId, callId, state }) }
    if (sessionId === undefined) {
      setState({ status: 'missing' })
      return
    }
    const controller = new AbortController()
    let active = true
    setState({ status: 'loading' })
    getSession(sessionId, controller.signal).then(view => {
      if (!active) return
      const approval = view.approvals.find(item => item.toolCallId === callId)
      if (approval === undefined) {
        setState({ status: 'missing' })
        return
      }
      setState({ status: 'ready', toolName: approval.toolName, input: approval.input })
    }).catch(error => {
      if (!active || controller.signal.aborted) return
      setState({ status: 'error', error: describeError(error) })
    })
    return () => { active = false; controller.abort() }
  }, [sessionId, callId])
  return result !== undefined && result.sessionId === sessionId && result.callId === callId ? result.state : { status: 'loading' }
}

function findArgsRoot(snapshot: ChatSnapshotLike, callId: string): ToolRootLike | undefined {
  for (const node of snapshot.nodes.values()) {
    if (node.kind !== 'tool-call') continue
    const root = node.data?.root
    if (root !== undefined && root.callId === callId) return root
  }
  return undefined
}

function parseArguments(raw: string | undefined): Record<string, JsonValue> {
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const result = z.record(z.string(), jsonValueSchema).safeParse(parsed)
      if (result.success) return result.data
    }
  } catch {
    return {}
  }
  return {}
}

function stringifyValue(value: JsonValue): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

function objectArguments(input: JsonValue | undefined): Record<string, JsonValue> {
  if (input === undefined) return {}
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) return input
  return { input }
}

function ApprovalArguments({ toolName, args, source }: {
  readonly toolName: string
  readonly args: Record<string, JsonValue>
  readonly source: 'approval' | 'chat'
}): ReactNode {
  const entries = Object.entries(args)
  return (
    <div data-helm-approval-detail data-helm-approval-source={source}
      style={{ display: 'flex', flexDirection: 'column', gap: 10, maxWidth: '100%', fontFamily: 'inherit', color: 'var(--dsw-alias-label-secondary)' }}>
      <div style={row}>
        <Tag tone="warning">工具</Tag>
        <strong style={{ color: 'var(--dsw-alias-label-primary)', fontFamily: 'var(--ds-font-family-code)' }}>{toolName}</strong>
      </div>
      {entries.length === 0 && <span style={hint}>该请求没有可显示的工具参数。</span>}
      {entries.map(([key, value]) => {
        const text = stringifyValue(value)
        const bytes = new TextEncoder().encode(text).byteLength
        const long = typeof value === 'string' && (key === 'content' || text.length > 120 || text.includes('\n'))
        return (
          <div key={key} style={{ ...field, minWidth: 0 }} data-helm-approval-field={key}>
            <span style={{ ...hint, color: 'var(--dsw-alias-label-secondary)' }}>{key} · {String(bytes)} bytes</span>
            <pre data-helm-approval-value={key} style={{ ...pre, ...(long ? { maxHeight: 220, minHeight: 0 } : {}) }}>{text}</pre>
          </div>
        )
      })}
    </div>
  )
}

function ApprovalDetail({ callId, sessionId, useChat }: ApprovalDetailProps): ReactNode {
  const approval = useApprovalInput(sessionId, callId)
  const root = useChat(snapshot => findArgsRoot(snapshot, callId))
  const chatName = root?.name ?? root?.call?.name
  const chatArgs = root === undefined ? undefined : parseArguments(root.argsRaw ?? root.call?.argsRaw)
  if (approval.status === 'ready' && approval.input !== undefined) {
    return <ApprovalArguments toolName={approval.toolName ?? chatName ?? 'tool'} args={objectArguments(approval.input)} source="approval" />
  }
  if (chatArgs !== undefined) {
    return <ApprovalArguments toolName={chatName ?? 'tool'} args={chatArgs} source="chat" />
  }
  if (approval.status === 'loading') {
    return <span data-helm-approval-loading style={hint}>正在读取审批输入…</span>
  }
  if (approval.status === 'error') {
    return <span data-helm-approval-error style={errorText}>未能读取审批输入：{approval.error}</span>
  }
  return null
}

function NarrowSettingsPrompt(): ReactNode {
  const openSettings = useSettingsOpener()
  const [info, setInfo] = useState<ServiceInfo>()
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 767px)').matches)
  useEffect(() => {
    const query = window.matchMedia('(max-width: 767px)')
    const update = (): void => { setNarrow(query.matches) }
    update()
    query.addEventListener('change', update)
    let active = true
    const load = (): void => {
      void getInfo().then(value => { if (active) setInfo(value) }).catch(() => {})
    }
    load()
    window.addEventListener(SETTINGS_CHANGED_EVENT, load)
    return () => {
      active = false
      query.removeEventListener('change', update)
      window.removeEventListener(SETTINGS_CHANGED_EVENT, load)
    }
  }, [])
  if (!narrow || openSettings === undefined || info === undefined || info.configured || info.demo) return null
  return (
    <div style={{ display: 'flex', justifyContent: 'center', padding: '6px 12px 0' }} data-helm-narrow-settings>
      <Button size="sm" variant="outline" onClick={() => openSettings(SETTINGS_SECTION_ID)}>
        尚未配置模型 · 打开设置
      </Button>
    </div>
  )
}

interface HeaderActionProps {
  readonly sessionId: string
  readonly useSession: <T>(selector: (session: { running: boolean }) => T) => T
}

const compactionNoticeSchema = z.object({
  type: z.string(),
  reason: z.string().optional(),
  compactionId: z.string().optional(),
}).passthrough()

interface CompactionNotice {
  readonly compactionId: string
  readonly message: string
}

function compactionNotice(value: unknown): CompactionNotice | undefined {
  const parsed = compactionNoticeSchema.safeParse(value)
  if (!parsed.success || parsed.data.compactionId === undefined) return
  const compactionId = parsed.data.compactionId
  switch (parsed.data.type) {
    case 'compaction.completed': return { compactionId, message: '压缩已完成' }
    case 'compaction.cancelled': return { compactionId, message: '已停止压缩，原历史已保留' }
    case 'compaction.failed': return { compactionId, message: '压缩失败，原历史已保留' }
    case 'compaction.skipped':
      if (parsed.data.reason === 'no_shrink') return { compactionId, message: '摘要未缩短上下文，原历史已保留' }
      if (parsed.data.reason === 'empty_summary') return { compactionId, message: '摘要为空，原历史已保留' }
      if (parsed.data.reason === 'history_incomplete' || parsed.data.reason === 'no_closed_boundary') {
        return { compactionId, message: '工具调用尚未闭合，稍后再压缩' }
      }
      if (parsed.data.reason === 'hook_blocked') return { compactionId, message: '压缩已被 Hook 阻止，原历史已保留' }
      return { compactionId, message: '当前历史暂不需要压缩' }
    default: return
  }
}

function SessionActions({ sessionId, useSession }: HeaderActionProps): ReactNode {
  const running = useSession(session => session.running)
  const [snapshot, setSnapshot] = useState<{ sessionId: string; view: SessionView }>()
  const [busy, setBusy] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [failure, setFailure] = useState<string>()
  const current = useRef(sessionId)
  current.current = sessionId
  const refresh = useRef<() => Promise<void>>(async () => {})
  const expectedCompaction = useRef<string>()
  const compactPending = useRef(false)
  const bufferedNotices = useRef(new Map<string, string>())

  useEffect(() => {
    let active = true
    let revision = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let source: EventSource | undefined
    const controller = new AbortController()
    const read = async (): Promise<SessionView | undefined> => {
      const ticket = ++revision
      try {
        const view = await getSession(sessionId, controller.signal)
        if (active && current.current === sessionId && ticket === revision) {
          observeImageToolSnapshot(view.messages)
          setSnapshot({ sessionId, view })
        }
        return view
      } catch (error) {
        if (active && current.current === sessionId && ticket === revision) setFailure(describeError(error))
        return undefined
      }
    }
    const changed = (event: Event): void => {
      if (!active || current.current !== sessionId) return
      if (event instanceof MessageEvent) {
        try {
          const record = streamRecordSchema.parse(JSON.parse(event.data))
          observeImageToolEvent(record.event)
          const entry = compactionNotice(record.event)
          if (entry !== undefined) {
            if (compactPending.current) {
              bufferedNotices.current.set(entry.compactionId, entry.message)
            } else if (expectedCompaction.current === entry.compactionId) {
              expectedCompaction.current = undefined
              setNotice(entry.message)
            }
          }
        } catch { /* Re-read the authoritative projection even for an unknown event. */ }
      }
      if (timer !== undefined) return
      timer = setTimeout(() => { timer = undefined; if (active) void read() }, 120)
    }
    const connect = (after: number): void => {
      if (!active) return
      source = new EventSource(streamPath(sessionId, after))
      source.onmessage = changed
      source.addEventListener('record', changed)
      source.onopen = () => { if (active) void read() }
    }
    refresh.current = async () => { await read() }
    expectedCompaction.current = undefined
    compactPending.current = false
    bufferedNotices.current.clear()
    setBusy(undefined); setNotice(undefined); setFailure(undefined)
    setSnapshot(previous => previous?.sessionId === sessionId ? undefined : previous)
    void read().then(view => { if (active) connect(view?.lastSeq ?? 0) })
    return () => {
      active = false; controller.abort(); source?.close()
      expectedCompaction.current = undefined
      compactPending.current = false
      bufferedNotices.current.clear()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [sessionId])

  const view = snapshot?.sessionId === sessionId ? snapshot.view : undefined
  const active = running || (view !== undefined && view.activity.kind !== 'idle')
  const compacting = view?.activity.kind === 'compaction'
  const act = async (kind: 'compact' | 'stop'): Promise<void> => {
    setBusy(kind)
    setNotice(undefined)
    setFailure(undefined)
    if (kind === 'compact') {
      expectedCompaction.current = undefined
      compactPending.current = true
      bufferedNotices.current.clear()
    }
    try {
      if (kind === 'compact') {
        const { compactionId } = await compactSession(sessionId, crypto.randomUUID())
        if (current.current === sessionId) {
          expectedCompaction.current = compactionId
          compactPending.current = false
          const buffered = bufferedNotices.current.get(compactionId)
          if (buffered !== undefined) {
            bufferedNotices.current.delete(compactionId)
            expectedCompaction.current = undefined
            setNotice(buffered)
          }
        }
      } else {
        await cancelSession(sessionId)
      }
      if (current.current === sessionId) await refresh.current()
    } catch (error) {
      if (current.current === sessionId) {
        compactPending.current = false
        bufferedNotices.current.clear()
        setFailure(describeError(error))
      }
    } finally {
      if (current.current === sessionId) {
        compactPending.current = false
        setBusy(undefined)
      }
    }
  }
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }} data-helm-session-actions>
      {active && <Button size="sm" variant="outline" data-helm-stop disabled={busy !== undefined} onClick={() => { void act('stop') }}
        title="停止当前运行或压缩">
        {busy === 'stop' ? '停止中…' : '停止'}
      </Button>}
      <Button size="sm" variant="ghost" data-helm-compact disabled={active || busy !== undefined || view === undefined} onClick={() => { void act('compact') }}
        title="压缩当前会话上下文">
        {compacting || busy === 'compact' ? '压缩中…' : '压缩'}
      </Button>
      {notice !== undefined && <span style={{ ...hint, color: 'var(--dsw-alias-state-success-primary)' }}>{notice}</span>}
      {failure !== undefined && <span style={errorText}>{failure}</span>}
    </div>
  )
}

function NewSessionAction(): ReactNode {
  const [open, setOpen] = useState(false)
  const [cwd, setCwd] = useState('')
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  const [defaultWorkspace, setDefaultWorkspace] = useState('')

  useEffect(() => {
    void getInfo().then(value => {
      setDefaultWorkspace(value.defaultWorkspace)
      setCwd(current => current === '' ? value.defaultWorkspace : current)
    }).catch(() => {})
  }, [])

  const create = async (): Promise<void> => {
    setBusy(true)
    setFailure(undefined)
    try {
      const record = await createSession({
        ...(cwd.trim() === '' ? {} : { cwd: cwd.trim() }),
        ...(title.trim() === '' ? {} : { title: title.trim() }),
      })
      ctx.sessions.refresh().catch(() => {})
      ctx.uiWorkspace.openSession(record.sessionId)
      setOpen(false)
      setTitle('')
    } catch (error) {
      setFailure(describeError(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Button size="sm" variant="ghost" data-helm-new-session onClick={() => setOpen(true)} title="选择工作目录并新建会话">
        新建会话…
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="新建会话"
        closeLabel="关闭"
        description="指定本次会话的工作目录。留空使用默认工作区。"
        footer={(
          <div style={row}>
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>取消</Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => { void create() }}>
              {busy ? '创建中…' : '创建会话'}
            </Button>
          </div>
        )}
      >
        <div style={{ ...field, minWidth: 0, width: '100%' }}>
          <label style={fieldLabel} htmlFor="helm-new-cwd">工作目录</label>
          <Input id="helm-new-cwd" data-helm-new-cwd value={cwd} onChange={event => setCwd(event.target.value)}
            placeholder={defaultWorkspace === '' ? '绝对路径' : defaultWorkspace} />
          <label style={fieldLabel} htmlFor="helm-new-title">标题（可选）</label>
          <Input id="helm-new-title" data-helm-new-title value={title} onChange={event => setTitle(event.target.value)} />
          {failure !== undefined && <span style={errorText}>{failure}</span>}
        </div>
      </Modal>
    </>
  )
}

let ctx: HarnessContext

/** Register the HelmHarness pieces into native DSH slots. */
export function apply(context: HarnessContext): void {
  ctx = context
  installImageToolViews(context.slots)
  context.slots.inject('settings.section', () => context.slots.register({
    name: 'settings.section',
    id: SETTINGS_SECTION_ID,
    order: 20,
    label: () => 'HelmHarness 模型',
  }, () => <HelmHarnessSettingsSection />))
  context.slots.inject('settings.section', () => context.slots.register({
    name: 'settings.section',
    id: 'helmharness-hooks',
    order: 24,
    label: () => 'Hooks 生命周期',
  }, () => <HooksSettingsSection />))
  context.slots.inject('settings.notice', () => context.slots.register({
    name: 'settings.notice',
    id: 'helmharness-no-key',
  }, NoKeyNotice))
  // ui-chat registers a command-only approval detail at the default priority;
  // the lower priority shadows it with the complete tool input from the
  // correlated chat call. The native approval card still owns chrome/actions.
  context.slots.inject('conversation.approval.detail', () => context.slots.register({
    name: 'conversation.approval.detail',
    priority: -1,
  }, ApprovalDetail))
  context.slots.inject('conversation.session.header.utilities', () => context.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'helmharness-actions',
    order: 39,
  }, SessionActions))
  context.slots.inject('conversation.session.header.utilities', () => context.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'helmharness-goal',
    order: 38,
  }, GoalControl))
  context.slots.inject('conversation.session.header.utilities', () => context.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'helmharness-desktop',
    order: 37,
  }, DesktopControl))
  context.slots.inject('conversation.session.header.utilities', () => context.slots.register({
    name: 'conversation.session.header.utilities', id: 'helmharness-workflows', order: 36,
  }, (props: { sessionId: string; useSession: <T>(selector: (session: { running: boolean }) => T) => T }) =>
    <WorkflowsControl {...props} openSession={id => { void ctx.sessions.refresh(); ctx.uiWorkspace.openSession(id) }} />))
  context.slots.inject('conversation.session.header.utilities', () => context.slots.register({
    name: 'conversation.session.header.utilities', id: 'helmharness-observability', order: 35,
  }, (props: { sessionId: string }) => <ObservabilityControl sessionId={props.sessionId} />))
  context.slots.inject('conversation.session.header.utilities', () => context.slots.register({
    name: 'conversation.session.header.utilities', id: 'helmharness-files', order: 34,
  }, (props: { sessionId: string }) => <FilesArtifactsControl sessionId={props.sessionId} />))
  context.slots.inject('conversation.session.header.utilities', () => context.slots.register({
    name: 'conversation.session.header.utilities', id: 'helmharness-checkpoints', order: 33,
  }, (props: { sessionId: string }) => <CheckpointsControl sessionId={props.sessionId} />))
  context.slots.inject('conversation.header.leading', () => context.slots.register({
    name: 'conversation.header.leading',
  }, NewSessionAction))
  // The upstream settings notice is hidden in the rail/narrow shell. This
  // native composer dock keeps the no-key guidance reachable below 768px
  // without a second wide-screen entry or a floating panel.
  context.slots.inject('conversation.input.dock', () => context.slots.register({
    name: 'conversation.input.dock',
    id: 'helmharness-narrow-model',
    order: 5,
  }, NarrowSettingsPrompt))
}
