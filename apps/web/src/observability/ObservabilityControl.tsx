import { useEffect, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Button, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'

interface ContextBreakdown {
  readonly baseSystemTokens: number
  readonly instructionTokens: number
  readonly memoryTokens: number
  readonly toolTokens: number
  readonly historyTokens: number
  readonly totalInputTokens: number
  readonly availableInputTokens: number
  readonly contextWindowTokens: number
  readonly utilizationRatio: number
}

interface ModelCallTrace {
  readonly step: number
  readonly model: string | null
  readonly latencyMs: number | null
  readonly finishReason: string
  readonly toolCallCount: number
  readonly usageSource: 'provider' | 'estimated' | 'missing'
  readonly providerUsage: { readonly promptTokens: number; readonly completionTokens: number; readonly totalTokens: number } | null
  readonly estimatedInputTokens: number | null
  readonly estimatedOutputTokens: number
  readonly cachedPromptTokens: number | null
  readonly cacheHitRate: number | null
  readonly contextBreakdown: ContextBreakdown | null
}

interface ToolCallTrace {
  readonly toolCallId: string
  readonly parentToolCallId: string | null
  readonly toolName: string
  readonly durationMs: number | null
  readonly isError: boolean
  readonly isRetry: boolean
  readonly retryOfToolCallId: string | null
  readonly outputChars: number
}

interface CompactionTrace {
  readonly compactionId: string
  readonly trigger: string
  readonly status: string
  readonly estimatedTokensBefore: number | null
  readonly estimatedTokensAfter: number | null
  readonly cutIndex: number | null
  readonly skipReason: string | null
  readonly errorMessage: string | null
}

interface MemoryObservation {
  readonly searchCalls: number
  readonly searchHits: number
  readonly injectionCount: number
  readonly injectedBytes: number
  readonly injectedEstimatedTokens: number
  readonly readCount: number
  readonly citationCount: number
  readonly citedTargets: readonly string[]
  readonly noteCount: number
  readonly adoptionBoundaryNote: string
}

interface HookObservation {
  readonly executionId: string
  readonly hookId: string
  readonly event: string
  readonly source: string
  readonly mode: string
  readonly toolName: string | null
  readonly durationMs: number
  readonly outcome: string
  readonly blocked: boolean
  readonly reason: string | null
  readonly addedContextChars: number
}

interface RunTotals {
  readonly modelCalls: number
  readonly providerReportedCalls: number
  readonly estimatedOnlyCalls: number
  readonly missingUsageCalls: number
  readonly providerPromptTokens: number
  readonly providerCompletionTokens: number
  readonly providerTotalTokens: number
  readonly providerCachedPromptTokens: number | null
  readonly cacheHitRate: number | null
  readonly estimatedInputTokens: number
  readonly avgLatencyMs: number | null
  readonly toolCalls: number
  readonly toolFailures: number
  readonly toolRetries: number
  readonly compactionCount: number
  readonly hookCalls: number
  readonly hookBlocked: number
  readonly hookDurationMs: number
}

interface RunTrace {
  readonly runId: string
  readonly status: string
  readonly stopReason: string | null
  readonly finishReason: string | null
  readonly durationMs: number | null
  readonly totals: RunTotals
  readonly modelCalls: readonly ModelCallTrace[]
  readonly tools: readonly ToolCallTrace[]
  readonly compactions: readonly CompactionTrace[]
  readonly memory: MemoryObservation
  readonly hooks: readonly HookObservation[]
}

interface SessionObservability {
  readonly sessionId: string
  readonly totals: RunTotals
  readonly runs: readonly RunTrace[]
  readonly sessionCompactions: readonly CompactionTrace[]
  readonly memory: MemoryObservation
  readonly hooks: readonly HookObservation[]
}

const body: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
  width: 'min(720px, calc(100vw - 48px))',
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
const mono: CSSProperties = { fontFamily: 'var(--ds-font-family-code)', fontSize: 12 }

function provenanceLabel(source: 'provider' | 'estimated' | 'missing'): string {
  if (source === 'provider') return '提供方实测'
  if (source === 'estimated') return '本地估算'
  return '用量缺失'
}

function pct(value: number | null): string {
  return value === null ? '—' : `${Math.round(value * 100)}%`
}

export function ObservabilityControl({ sessionId }: { readonly sessionId: string }): ReactNode {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<SessionObservability>()
  const [selectedRunId, setSelectedRunId] = useState<string>('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()

  const load = async (signal?: AbortSignal): Promise<void> => {
    setLoading(true)
    setError(undefined)
    try {
      const response = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/observability', {
        headers: { accept: 'application/json' },
        signal,
      })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const json = (await response.json()) as SessionObservability
      setData(json)
      setSelectedRunId(prev => (prev && json.runs.some(r => r.runId === prev) ? prev : (json.runs.at(-1)?.runId ?? '')))
    } catch (err) {
      if (signal?.aborted) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }

  useEffect(() => {
    setOpen(false)
    setData(undefined)
    setSelectedRunId('')
    setError(undefined)
  }, [sessionId])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    void load(controller.signal)
    return () => { controller.abort() }
  }, [open, sessionId])

  const selectedRun = data?.runs.find(r => r.runId === selectedRunId) ?? data?.runs.at(-1)

  return (
    <>
      <Button size="sm" variant="ghost" data-helm-observability onClick={() => setOpen(true)} title="查看上下文、Token 与运行观测">
        观测
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title="上下文、Token 与运行观测" closeLabel="关闭">
        <div style={body} data-helm-observability-panel>
          <div style={{ ...row, justifyContent: 'space-between' }}>
            <span style={hint}>按运行串联模型调用、上下文占用、压缩、记忆与 Hook 耗时。</span>
            <Button size="sm" variant="outline" disabled={loading} onClick={() => { void load() }}>
              {loading ? '刷新中…' : '刷新'}
            </Button>
          </div>
          {error && <p role="alert" style={{ margin: 0, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</p>}
          {data && (
            <>
              <section style={card} data-helm-obs-summary>
                <div style={row}>
                  <strong>会话总览</strong>
                  <Tag tone="neutral">模型调用 {data.totals.modelCalls}</Tag>
                  <Tag tone="neutral">实测 {data.totals.providerReportedCalls} / 估算 {data.totals.estimatedOnlyCalls} / 缺失 {data.totals.missingUsageCalls}</Tag>
                  <Tag tone="neutral">缓存命中 {pct(data.totals.cacheHitRate)}</Tag>
                  <Tag tone="neutral">均值延迟 {data.totals.avgLatencyMs === null ? '—' : `${String(data.totals.avgLatencyMs)}ms`}</Tag>
                </div>
                <div style={hint}>
                  提供方实测 Token：输入 {data.totals.providerPromptTokens} / 输出 {data.totals.providerCompletionTokens}（缓存命中 {data.totals.providerCachedPromptTokens ?? '—'}）；本地估算输入总计 {data.totals.estimatedInputTokens}；工具 {data.totals.toolCalls}（失败 {data.totals.toolFailures} / 重试 {data.totals.toolRetries}）；压缩 {data.totals.compactionCount}；Hooks {data.totals.hookCalls}（阻止 {data.totals.hookBlocked}，耗时 {data.totals.hookDurationMs}ms）。
                </div>
              </section>

              <section style={card} data-helm-obs-memory>
                <div style={row}>
                  <strong>记忆观测</strong>
                  <Tag tone="neutral">检索命中 {data.memory.searchHits}（{data.memory.searchCalls}次）</Tag>
                  <Tag tone="neutral">实际注入 {data.memory.injectionCount}（~{data.memory.injectedEstimatedTokens} tok）</Tag>
                  <Tag tone="neutral">回查 {data.memory.readCount}</Tag>
                  <Tag tone="neutral">可观察引用 {data.memory.citationCount}</Tag>
                </div>
                <p style={hint}>{data.memory.adoptionBoundaryNote}</p>
              </section>

              {data.runs.length > 0 && (
                <section style={card} data-helm-obs-run>
                  <div style={{ ...row, justifyContent: 'space-between' }}>
                    <strong>单次运行追踪</strong>
                    <select
                      aria-label="选择运行"
                      value={selectedRun?.runId ?? ''}
                      onChange={e => setSelectedRunId(e.target.value)}
                      style={{
                        border: '1px solid var(--dsw-alias-border-l1)',
                        borderRadius: 6,
                        padding: '4px 8px',
                        background: 'var(--dsw-alias-bg-layer-1)',
                        color: 'inherit',
                        fontSize: 12,
                      }}
                    >
                      {data.runs.map((run, idx) => (
                        <option key={run.runId} value={run.runId}>
                          #{idx + 1} · {run.status} · {run.runId.slice(0, 8)}
                        </option>
                      ))}
                    </select>
                  </div>
                  {selectedRun && (
                    <>
                      <div style={hint}>
                        状态：{selectedRun.status} · 终止原因：{selectedRun.stopReason ?? '—'} · finishReason：{selectedRun.finishReason ?? '—'} · 耗时：{selectedRun.durationMs === null ? '—' : `${String(selectedRun.durationMs)}ms`}
                      </div>
                      {selectedRun.modelCalls.map(call => (
                        <div key={call.step} style={{ padding: 8, borderRadius: 8, background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1)' }}>
                          <div style={row}>
                            <span style={mono}>Step {call.step + 1}</span>
                            <Tag tone={call.usageSource === 'provider' ? 'success' : 'warning'}>{provenanceLabel(call.usageSource)}</Tag>
                            <span style={hint}>模型 {call.model ?? '—'} · 延迟 {call.latencyMs === null ? '—' : `${String(call.latencyMs)}ms`} · 缓存 {pct(call.cacheHitRate)}</span>
                          </div>
                          {call.providerUsage && (
                            <div style={hint}>实测：in {call.providerUsage.promptTokens} / out {call.providerUsage.completionTokens} / total {call.providerUsage.totalTokens}</div>
                          )}
                          {call.contextBreakdown && (
                            <div style={hint}>
                              上下文占用（估算）：指令 {call.contextBreakdown.instructionTokens} + 记忆 {call.contextBreakdown.memoryTokens} + 工具定义 {call.contextBreakdown.toolTokens} + 历史 {call.contextBreakdown.historyTokens} = {call.contextBreakdown.totalInputTokens} / {call.contextBreakdown.availableInputTokens} ({pct(call.contextBreakdown.utilizationRatio)})
                            </div>
                          )}
                        </div>
                      ))}
                      {selectedRun.tools.length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <strong style={{ fontSize: 12 }}>工具调用</strong>
                          {selectedRun.tools.map(tool => (
                            <div key={tool.toolCallId} style={{ ...row, fontSize: 12 }}>
                              <span style={mono}>{tool.parentToolCallId ? '↳ ' : ''}{tool.toolName}</span>
                              {tool.isError && <Tag tone="danger">失败</Tag>}
                              {tool.isRetry && <Tag tone="warning">重试</Tag>}
                              <span style={hint}>{tool.durationMs === null ? '—' : `${String(tool.durationMs)}ms`} · {tool.outputChars} chars</span>
                            </div>
                          ))}
                        </div>
                      )}
                      {selectedRun.compactions.length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <strong style={{ fontSize: 12 }}>运行内压缩</strong>
                          {selectedRun.compactions.map(c => (
                            <div key={c.compactionId} style={hint}>
                              [{c.trigger}] {c.status} · {c.estimatedTokensBefore ?? '—'} → {c.estimatedTokensAfter ?? '—'} tokens · cutIndex={c.cutIndex ?? '—'}{c.skipReason ? ` (${c.skipReason})` : ''}
                            </div>
                          ))}
                        </div>
                      )}
                      {selectedRun.hooks.length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <strong style={{ fontSize: 12 }}>Hooks 执行</strong>
                          {selectedRun.hooks.map(h => (
                            <div key={h.executionId} style={hint}>
                              {h.event} · {h.hookId} ({h.source}/{h.mode}) · {h.outcome} · {h.durationMs}ms{h.reason ? ` · ${h.reason}` : ''}
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </section>
              )}

              {data.sessionCompactions.length > 0 && (
                <section style={card}>
                  <strong>会话级压缩</strong>
                  {data.sessionCompactions.map(c => (
                    <div key={c.compactionId} style={hint}>
                      [{c.trigger}] {c.status} · {c.estimatedTokensBefore ?? '—'} → {c.estimatedTokensAfter ?? '—'} tokens · cutIndex={c.cutIndex ?? '—'}
                    </div>
                  ))}
                </section>
              )}
            </>
          )}
        </div>
      </Modal>
    </>
  )
}
