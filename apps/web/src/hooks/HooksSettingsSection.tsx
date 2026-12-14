import { useCallback, useEffect, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Button, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'

const HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PreCompact',
  'PostCompact',
  'Stop',
  'Notification',
] as const

interface HookRule {
  readonly id: string
  readonly name?: string
  readonly event: (typeof HOOK_EVENTS)[number]
  readonly toolMatcher?: string
  readonly command: string
  readonly mode: 'sync' | 'async'
  readonly timeoutMs: number
  readonly enabled: boolean
}

interface DiscoveredProjectHooks {
  readonly projectRoot: string
  readonly configPath: string
  readonly exists: boolean
  readonly valid: boolean
  readonly parseError: string | null
  readonly fingerprint: string | null
  readonly trusted: boolean
  readonly rules: readonly HookRule[]
}

interface HookExecutionRecord {
  readonly executionId: string
  readonly hookId: string
  readonly event: string
  readonly source: 'user' | 'project'
  readonly mode: 'sync' | 'async'
  readonly toolName: string | null
  readonly startedAt: number
  readonly durationMs: number
  readonly outcome: string
  readonly blocked: boolean
  readonly reason: string | null
  readonly errorMessage: string | null
}

interface HooksStatusView {
  readonly config: {
    readonly enabled: boolean
    readonly userRules: readonly HookRule[]
  }
  readonly project: DiscoveredProjectHooks | null
  readonly recentLogs: readonly HookExecutionRecord[]
}

const page: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 18,
  maxWidth: 740,
  paddingTop: 8,
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 13,
  lineHeight: 1.5,
}
const card: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
  padding: 16,
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 12,
  background: 'var(--dsw-alias-bg-layer-1)',
}
const row: CSSProperties = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }
const hint: CSSProperties = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12, margin: 0 }
const mono: CSSProperties = { fontFamily: 'var(--ds-font-family-code)', fontSize: 12, overflowWrap: 'anywhere' }
const selectStyle: CSSProperties = {
  boxSizing: 'border-box',
  height: 34,
  padding: '0 8px',
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 8,
  background: 'var(--dsw-alias-bg-layer-1)',
  color: 'inherit',
  fontSize: 13,
}

export function HooksSettingsSection(): ReactNode {
  const [status, setStatus] = useState<HooksStatusView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()

  const [newId, setNewId] = useState('')
  const [newEvent, setNewEvent] = useState<(typeof HOOK_EVENTS)[number]>('PreToolUse')
  const [newMatcher, setNewMatcher] = useState('*')
  const [newCommand, setNewCommand] = useState('')
  const [newMode, setNewMode] = useState<'sync' | 'async'>('sync')

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/hooks', { headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
      setStatus((await res.json()) as HooksStatusView)
      setError(undefined)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const saveConfig = async (patch: { enabled?: boolean; userRules?: readonly HookRule[] }, msg: string): Promise<void> => {
    setBusy(true); setError(undefined); setNotice(undefined)
    try {
      const res = await fetch('/api/hooks/config', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(patch),
      })
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
      setNotice(msg)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const toggleTrust = async (trusted: boolean): Promise<void> => {
    const project = status?.project
    if (!project || !project.fingerprint) return
    setBusy(true); setError(undefined); setNotice(undefined)
    try {
      const res = await fetch('/api/hooks/trust', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ projectRoot: project.projectRoot, fingerprint: project.fingerprint, trusted }),
      })
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
      setNotice(trusted ? '已信任当前项目 Hooks 指纹' : '已撤销项目 Hooks 信任')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const addRule = async (): Promise<void> => {
    if (!status || newId.trim() === '' || newCommand.trim() === '') return
    const rule: HookRule = {
      id: newId.trim(),
      event: newEvent,
      ...(newMatcher.trim() === '' ? {} : { toolMatcher: newMatcher.trim() }),
      command: newCommand.trim(),
      mode: newMode,
      timeoutMs: 10_000,
      enabled: true,
    }
    await saveConfig({ userRules: [...status.config.userRules, rule] }, '已添加用户级 Hook 规则')
    setNewId('')
    setNewCommand('')
  }

  const removeRule = async (id: string): Promise<void> => {
    if (!status) return
    await saveConfig({ userRules: status.config.userRules.filter(r => r.id !== id) }, `已删除规则 ${id}`)
  }

  return (
    <div style={page} data-helm-hooks-settings>
      <header style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>Hooks 生命周期扩展</h2>
        <p style={hint}>
          管理用户级与项目级生命周期钩子。未信任的项目级 .helmharness/hooks.json 不会自动执行；关闭 Hooks 不影响审批、沙箱与取消。
        </p>
      </header>

      {error && <p role="alert" style={{ margin: 0, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</p>}
      {notice && <p role="status" style={{ margin: 0, color: 'var(--dsw-alias-state-success-primary)' }}>{notice}</p>}

      {status && (
        <>
          <section style={card}>
            <div style={{ ...row, justifyContent: 'space-between' }}>
              <div style={row}>
                <strong>总开关</strong>
                <Tag tone={status.config.enabled ? 'success' : 'neutral'}>{status.config.enabled ? '已启用' : '已关闭'}</Tag>
              </div>
              <Button
                size="sm"
                variant="outline"
                data-helm-hooks-toggle
                disabled={busy}
                onClick={() => { void saveConfig({ enabled: !status.config.enabled }, status.config.enabled ? '已关闭 Hooks' : '已启用 Hooks') }}
              >
                {status.config.enabled ? '关闭 Hooks' : '启用 Hooks'}
              </Button>
            </div>
          </section>

          <section style={card} data-helm-hooks-project>
            <div style={{ ...row, justifyContent: 'space-between' }}>
              <strong>项目级 Hooks（.helmharness/hooks.json）</strong>
              {status.project?.exists && (
                <Tag tone={status.project.trusted ? 'success' : 'warning'}>
                  {status.project.trusted ? '当前指纹已信任' : '未信任（不执行）'}
                </Tag>
              )}
            </div>
            {!status.project?.exists ? (
              <p style={hint}>当前默认工作区未发现 .helmharness/hooks.json。</p>
            ) : (
              <>
                <p style={mono}>路径：{status.project.configPath}</p>
                <p style={mono}>SHA-256：{status.project.fingerprint ?? '—'}</p>
                {!status.project.valid && <p style={{ margin: 0, color: 'var(--dsw-alias-state-error-primary)' }}>解析错误：{status.project.parseError}</p>}
                <p style={hint}>已声明规则数：{status.project.rules.length}</p>
                <div style={row}>
                  <Button size="sm" variant="primary" disabled={busy || !status.project.valid || status.project.trusted} onClick={() => { void toggleTrust(true) }}>
                    信任当前指纹
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy || !status.project.trusted} onClick={() => { void toggleTrust(false) }}>
                    撤销信任
                  </Button>
                </div>
              </>
            )}
          </section>

          <section style={card} data-helm-hooks-rules>
            <strong>用户级规则（{status.config.userRules.length}）</strong>
            {status.config.userRules.map(rule => (
              <div key={rule.id} style={{ ...row, justifyContent: 'space-between', padding: 8, borderRadius: 8, background: 'var(--dsw-alias-bg-layer-2)' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <div style={row}>
                    <span style={mono}>{rule.id}</span>
                    <Tag tone="neutral">{rule.event}</Tag>
                    <Tag tone="neutral">{rule.mode}</Tag>
                    {rule.toolMatcher && <Tag tone="neutral">tool: {rule.toolMatcher}</Tag>}
                  </div>
                  <span style={mono}>{rule.command}</span>
                </div>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void removeRule(rule.id) }}>删除</Button>
              </div>
            ))}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 8, borderTop: '1px solid var(--dsw-alias-border-l1)' }}>
              <div style={row}>
                <Input placeholder="规则 ID（如 block-rm）" value={newId} onChange={e => setNewId(e.target.value)} />
                <select style={selectStyle} value={newEvent} onChange={e => setNewEvent(e.target.value as (typeof HOOK_EVENTS)[number])}>
                  {HOOK_EVENTS.map(ev => <option key={ev} value={ev}>{ev}</option>)}
                </select>
                <select style={selectStyle} value={newMode} onChange={e => setNewMode(e.target.value as 'sync' | 'async')}>
                  <option value="sync">sync</option>
                  <option value="async">async</option>
                </select>
              </div>
              <Input placeholder="工具匹配（可选，如 write_file 或 *）" value={newMatcher} onChange={e => setNewMatcher(e.target.value)} />
              <Input placeholder="执行命令（读取 stdin JSON，输出 stdout JSON）" value={newCommand} onChange={e => setNewCommand(e.target.value)} />
              <div style={row}>
                <Button size="sm" variant="primary" disabled={busy || newId.trim() === '' || newCommand.trim() === ''} onClick={() => { void addRule() }}>
                  添加规则
                </Button>
              </div>
            </div>
          </section>

          <section style={card} data-helm-hooks-logs>
            <div style={{ ...row, justifyContent: 'space-between' }}>
              <strong>最近执行日志（{status.recentLogs.length}）</strong>
              <Button size="sm" variant="outline" onClick={() => { void load() }}>刷新日志</Button>
            </div>
            {status.recentLogs.length === 0 ? (
              <p style={hint}>暂无 Hook 执行记录。</p>
            ) : (
              status.recentLogs.slice(-20).reverse().map(log => (
                <div key={log.executionId} style={{ padding: 6, borderRadius: 6, background: 'var(--dsw-alias-bg-layer-2)', fontSize: 12 }}>
                  <div style={row}>
                    <span style={mono}>{log.event}</span>
                    <span style={mono}>{log.hookId}</span>
                    <Tag tone={log.blocked ? 'danger' : log.outcome === 'error' || log.outcome === 'timeout' ? 'warning' : 'neutral'}>{log.outcome}</Tag>
                    <span style={hint}>{log.source}/{log.mode} · {log.durationMs}ms{log.toolName ? ` · ${log.toolName}` : ''}</span>
                  </div>
                  {(log.reason || log.errorMessage) && <p style={hint}>{log.reason ?? log.errorMessage}</p>}
                </div>
              ))
            )}
          </section>
        </>
      )}
    </div>
  )
}
