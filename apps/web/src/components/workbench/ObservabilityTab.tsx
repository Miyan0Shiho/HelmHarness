import { useCallback, useEffect, useState } from 'react';
import { ChevronRight, RefreshCw } from 'lucide-react';
import { clsx } from 'clsx';
import { fetchObservability } from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type { ContextBreakdownTrace, SessionObservabilityView } from '../../api/types.ts';
import { TracePanel } from './TracePanel.tsx';
import { formatDuration, formatRunStatus, formatTokens } from '../../lib/format.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { Badge } from '../ui/primitives.tsx';

function ContextCapacitySection({ breakdown }: { readonly breakdown: ContextBreakdownTrace }) {
  const total = Math.max(1, breakdown.availableInputTokens);
  const seg = (n: number) => `${Math.min(100, (n / total) * 100).toFixed(1)}%`;
  const pct = Math.min(100, Math.round(breakdown.utilizationRatio * 100));

  const legend = [
    { label: '系统与规则', tokens: breakdown.baseSystemTokens + breakdown.instructionTokens, color: 'bg-zinc-500' },
    { label: '长期记忆', tokens: breakdown.memoryTokens, color: 'bg-violet-500/80' },
    { label: '工具定义', tokens: breakdown.toolTokens, color: 'bg-amber-500/80' },
    { label: 'Hook 追加', tokens: breakdown.hookTailTokens ?? 0, color: 'bg-teal-500/80' },
    { label: '对话历史', tokens: breakdown.historyTokens, color: 'bg-[var(--hh-accent)]' },
  ] as const;

  return (
    <section className="px-4 py-4 border-b border-[var(--hh-border)] space-y-3">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[12px] font-medium text-[var(--hh-text-secondary)]">上下文占用</span>
        <div className="flex items-baseline gap-1.5 tabular-nums">
          <span className="text-[18px] font-semibold tracking-tight text-[var(--hh-text-primary)]">{pct}%</span>
          <span className="text-[11px] text-[var(--hh-text-tertiary)]">
            {formatTokens(breakdown.totalInputTokens)} / {formatTokens(breakdown.availableInputTokens)}
          </span>
        </div>
      </div>

      <div className="h-1.5 w-full rounded-full bg-[var(--hh-bg-muted)] overflow-hidden flex">
        {legend.map(item => (
          <div
            key={item.label}
            style={{ width: seg(item.tokens) }}
            className={item.color}
            title={`${item.label}：${formatTokens(item.tokens)}`}
          />
        ))}
      </div>

      {breakdown.memorySource !== 'step' && <p className="text-[11px] text-[var(--hh-text-secondary)]">缺少本步的记忆与 Hook 拆分，相关用量无法单列。</p>}
      <div className="grid grid-cols-2 gap-x-5 gap-y-1.5 pt-0.5 text-[12px] tabular-nums">
        {legend.map(item => (
          <div key={item.label} className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-[var(--hh-text-tertiary)] truncate">
              <span className={clsx('w-1.5 h-1.5 rounded-full shrink-0', item.color)} />
              <span className="truncate">{item.label}</span>
            </span>
            <span className="text-[var(--hh-text-primary)] shrink-0">{breakdown.memorySource !== 'step' && (item.label === '长期记忆' || item.label === 'Hook 追加') ? '未知' : formatTokens(item.tokens)}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

export function ObservabilityTab({
  sessionId,
  revision,
}: {
  readonly sessionId: string;
  readonly revision: number;
}) {
  const storeObs = useSessionsStore(s => (s.activeSessionId === sessionId ? s.sessionObservability : null));
  const [current, setData] = useState<SessionObservabilityView | null>(storeObs);
  const data = current?.sessionId === sessionId ? current : null;
  const [loading, setLoading] = useState(storeObs === null);
  const [error, setError] = useState<string | null>(null);
  const [expandedRuns, setExpandedRuns] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (storeObs) {
      setData(storeObs);
      setLoading(false);
    }
  }, [storeObs]);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const view = await fetchObservability(sessionId, signal);
      if (signal?.aborted) return;
      setData(view);
      setError(null);
    } catch (err) {
      if (signal?.aborted) return;
      setError(describeError(err));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    const abort = new AbortController();
    void load(abort.signal);
    return () => abort.abort();
  }, [sessionId, revision, load]);

  const latestBreakdown = (() => {
    if (!data) return null;
    for (let i = data.runs.length - 1; i >= 0; i -= 1) {
      if (data.runs[i]!.inherited) continue;
      const calls = data.runs[i]!.modelCalls;
      for (let j = calls.length - 1; j >= 0; j -= 1) {
        if (calls[j]!.contextBreakdown) return calls[j]!.contextBreakdown;
      }
    }
    return null;
  })();

  const totalMemoryActivity = data
    ? data.memory.searchHits + data.memory.injectionCount + data.memory.citationCount
    : 0;

  return (
    <div className="h-full overflow-y-auto" data-observability-tab>
      {/* Quiet Header */}
      <div className="px-4 py-3 border-b border-[var(--hh-border)] flex items-center justify-between">
        <span className="text-[12px] font-semibold text-[var(--hh-text-primary)]">
          运行观测
        </span>
        <button
          type="button"
          onClick={() => { void load(); }}
          title="刷新"
          className="p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      {error && <div role="alert" className="px-4 py-2.5 text-[12px] text-[var(--hh-err)]">{error}</div>}
      {loading && !data && (
        <div className="p-4 space-y-5" aria-busy="true">
          <div className="space-y-2.5">
            <div className="flex justify-between">
              <div className="hh-skeleton h-3.5 w-20" />
              <div className="hh-skeleton h-4 w-24" />
            </div>
            <div className="hh-skeleton h-1.5 w-full rounded-full" />
            <div className="grid grid-cols-2 gap-3 pt-1">
              <div className="hh-skeleton h-3 w-full" />
              <div className="hh-skeleton h-3 w-full" />
              <div className="hh-skeleton h-3 w-full" />
              <div className="hh-skeleton h-3 w-full" />
            </div>
          </div>
          <div className="grid grid-cols-3 gap-3 pt-3 border-t border-[var(--hh-border)]">
            <div className="space-y-1.5"><div className="hh-skeleton h-3 w-12" /><div className="hh-skeleton h-5 w-14" /></div>
            <div className="space-y-1.5"><div className="hh-skeleton h-3 w-12" /><div className="hh-skeleton h-5 w-14" /></div>
            <div className="space-y-1.5"><div className="hh-skeleton h-3 w-12" /><div className="hh-skeleton h-5 w-14" /></div>
          </div>
          <div className="space-y-2 pt-3 border-t border-[var(--hh-border)]">
            <div className="hh-skeleton h-8 w-full" />
            <div className="hh-skeleton h-8 w-full" />
          </div>
        </div>
      )}

      {data && (
        <>
          {data.diagnostics && (
            <TracePanel key={sessionId} sessionId={sessionId} overview={data.diagnostics}
              runs={data.runs} hookPreview={data.hooks.length} />
          )}
          {latestBreakdown && <ContextCapacitySection breakdown={latestBreakdown} />}

          <p className="px-4 pt-3 text-[11px] text-[var(--hh-text-secondary)]">业务历史 · 用量只统计本会话的助手消息</p>
          <section className="px-4 py-4 border-b border-[var(--hh-border)] grid grid-cols-2 gap-x-4 gap-y-3.5">
            <div>
              <div className="text-[11px] text-[var(--hh-text-tertiary)]">助手消息用量</div>
              <div className="mt-1 text-[15px] font-semibold tracking-tight tabular-nums text-[var(--hh-text-primary)]">
                {data.totals.providerReportedCalls > 0
                  ? formatTokens(data.totals.providerTotalTokens)
                  : formatTokens(data.totals.estimatedInputTokens + data.totals.estimatedOutputTokens)}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                {data.totals.modelCalls} 次
                {data.totals.providerReasoningTokens
                  ? ` · 思考 ${formatTokens(data.totals.providerReasoningTokens)}`
                  : ` · ${data.totals.providerReportedCalls > 0 ? '实测' : '估算'}`}
              </div>
            </div>

            <div>
              <div className="text-[11px] text-[var(--hh-text-tertiary)]">缓存命中</div>
              <div className="mt-1 text-[15px] font-semibold tracking-tight tabular-nums text-[var(--hh-text-primary)]">
                {data.totals.cacheHitRate !== null ? `${(data.totals.cacheHitRate * 100).toFixed(0)}%` : '—'}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                均耗 {formatDuration(data.totals.avgLatencyMs)}
              </div>
            </div>

            <div>
              <div className="text-[11px] text-[var(--hh-text-tertiary)]">工具拒绝 / 未启动</div>
              <div className="mt-1 text-[15px] font-semibold tracking-tight tabular-nums text-[var(--hh-text-primary)]">
                {data.totals.toolDenials ?? '—'} / {data.totals.toolsNotStarted ?? '—'}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--hh-text-tertiary)]">未启动包含拒绝</div>
            </div>

            <div>
              <div className="text-[11px] text-[var(--hh-text-tertiary)]">工具 / 压缩</div>
              <div className="mt-1 text-[15px] font-semibold tracking-tight tabular-nums text-[var(--hh-text-primary)]">
                {data.totals.toolCalls}
                <span className="text-[12px] font-normal text-[var(--hh-text-tertiary)] mx-0.5">/</span>
                {data.totals.compactionCount}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                {data.totals.toolFailures > 0
                  ? `${data.totals.toolFailures} 次失败`
                  : data.totals.subcalls > 0
                    ? `含 ${data.totals.subcalls} 子调用`
                    : '未记录工具执行错误'}
              </div>
            </div>
          </section>

          {/* 3. Conditional Long-Term Memory Summary */}
          <section className="px-4 py-3 border-b border-[var(--hh-border)]">
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span className="text-[var(--hh-text-secondary)] font-medium">长期记忆</span>
              {totalMemoryActivity === 0 ? (
                <span className="text-[11px] text-[var(--hh-text-tertiary)]">本会话未触发</span>
              ) : (
                <span className="text-[11px] text-[var(--hh-text-secondary)] tabular-nums">
                  命中 {data.memory.searchHits} · 注入 {data.memory.injectionCount} · 引用 {data.memory.citationCount}
                </span>
              )}
            </div>
          </section>

          {/* 4. Human-Readable Turn History (zero raw run_xxx IDs, zero S0/S1 debug strings) */}
          <section>
            <div className="px-4 py-2.5 border-b border-[var(--hh-border)] flex items-center justify-between text-[12px]">
              <span className="font-medium text-[var(--hh-text-secondary)]">执行轮次</span>
              <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">{data.runs.length} 轮</span>
            </div>

            {data.runs.length === 0 ? (
              <div className="px-4 py-8 text-center text-[12px] text-[var(--hh-text-tertiary)]">
                尚无执行记录
              </div>
            ) : (
              <div className="divide-y divide-[var(--hh-border)]">
                {data.runs
                  .map((run, idx) => ({ run, turnNumber: idx + 1 }))
                  .reverse()
                  .map(({ run, turnNumber }) => {
                    const st = formatRunStatus(run.status);
                    const open = Boolean(expandedRuns[run.runId]);
                    const runTokens = run.modelCalls.reduce(
                      (sum, call) =>
                        sum +
                        (call.providerUsage
                          ? call.providerUsage.totalTokens
                          : (call.estimatedInputTokens ?? 0) + call.estimatedOutputTokens),
                      0,
                    );

                    return (
                      <div key={run.runId} className="text-[12px]">
                        <button
                          type="button"
                          onClick={() => setExpandedRuns(prev => ({ ...prev, [run.runId]: !open }))}
                          className="w-full px-4 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-[var(--hh-bg-hover)] transition-colors cursor-pointer"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <ChevronRight
                              className={clsx(
                                'w-3 h-3 text-[var(--hh-text-tertiary)] shrink-0 transition-transform duration-[var(--hh-dur-fast)]',
                                open && 'rotate-90',
                              )}
                            />
                            <span className="font-medium text-[var(--hh-text-primary)] tabular-nums">
                              第 {turnNumber} 轮{run.inherited ? ' · 继承' : ''}
                            </span>
                            <Badge tone={st.tone}>{st.label}</Badge>
                          </div>
                          <div className="flex items-center gap-2.5 shrink-0 tabular-nums text-[11px] text-[var(--hh-text-tertiary)]">
                            <span className="text-[var(--hh-text-secondary)]">{run.inherited ? '未计入' : formatTokens(runTokens)}</span>
                            <span>{formatDuration(run.durationMs)}</span>
                          </div>
                        </button>

                        {open && run.modelCalls.length > 0 && (
                          <div className="px-4 pb-3 pt-0.5 space-y-1.5">
                            {run.modelCalls.map((call, stepIdx) => {
                              const tok = call.providerUsage
                                ? call.providerUsage.totalTokens
                                : (call.estimatedInputTokens ?? 0) + call.estimatedOutputTokens;
                              const sourceLabel = call.usageSource === 'provider' ? '实测' : call.usageSource === 'estimated' ? '估算' : '未知';
                              return (
                                <div
                                  key={call.seq}
                                  className="flex items-center justify-between gap-2 pl-5 py-1 text-[11px] text-[var(--hh-text-secondary)]"
                                >
                                  <span className="truncate">
                                    步骤 {stepIdx + 1} · <span className="font-mono text-[var(--hh-text-tertiary)]">{call.model ?? '模型'}</span>
                                  </span>
                                  <span className="shrink-0 tabular-nums text-[var(--hh-text-tertiary)]">
                                    {formatTokens(tok)}（{sourceLabel}） · {formatDuration(call.latencyMs)}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
