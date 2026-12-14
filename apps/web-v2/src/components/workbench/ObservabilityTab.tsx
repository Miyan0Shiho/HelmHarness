import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { fetchObservability } from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type { ContextBreakdownTrace, SessionObservabilityView } from '../../api/types.ts';
import { formatDuration, formatTokens } from '../../lib/format.ts';
import { Badge } from '../ui/primitives.tsx';

function ProvenanceLabel({ source }: { readonly source: 'provider' | 'estimated' | 'missing' }) {
  if (source === 'provider') return <Badge tone="ok">实测</Badge>;
  if (source === 'estimated') return <Badge tone="warn">估算</Badge>;
  return <Badge tone="neutral">缺失</Badge>;
}

function BudgetSection({ breakdown }: { readonly breakdown: ContextBreakdownTrace }) {
  const total = Math.max(1, breakdown.availableInputTokens);
  const seg = (n: number) => `${Math.min(100, (n / total) * 100).toFixed(1)}%`;
  const pct = Math.min(100, Math.round(breakdown.utilizationRatio * 100));

  return (
    <section className="px-4 py-3.5 border-b border-[var(--hh-border)] space-y-2.5">
      <div className="flex items-baseline justify-between">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--hh-text-tertiary)]">
          上下文预算分解
        </span>
        <span className="text-xs font-semibold tabular-nums text-[var(--hh-accent)]">{pct}%</span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-[var(--hh-bg-subtle)] overflow-hidden flex">
        <div style={{ width: seg(breakdown.baseSystemTokens + breakdown.instructionTokens) }} className="bg-sky-500/80" title="系统与项目规则" />
        <div style={{ width: seg(breakdown.memoryTokens) }} className="bg-violet-500/80" title="长期记忆注入" />
        <div style={{ width: seg(breakdown.toolTokens) }} className="bg-amber-500/80" title="工具定义" />
        <div style={{ width: seg(breakdown.historyTokens) }} className="bg-[var(--hh-accent)]" title="对话历史投影" />
      </div>
      <div className="grid grid-cols-2 gap-y-1 gap-x-4 text-xs tabular-nums">
        <div className="flex justify-between"><span className="text-[var(--hh-text-tertiary)]">规则 / 系统</span><span>{formatTokens(breakdown.baseSystemTokens + breakdown.instructionTokens)}</span></div>
        <div className="flex justify-between"><span className="text-[var(--hh-text-tertiary)]">记忆注入</span><span>{formatTokens(breakdown.memoryTokens)}</span></div>
        <div className="flex justify-between"><span className="text-[var(--hh-text-tertiary)]">工具定义</span><span>{formatTokens(breakdown.toolTokens)}</span></div>
        <div className="flex justify-between"><span className="text-[var(--hh-text-tertiary)]">历史投影</span><span>{formatTokens(breakdown.historyTokens)}</span></div>
      </div>
      <div className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
        总输入 {formatTokens(breakdown.totalInputTokens)} / 可用 {formatTokens(breakdown.availableInputTokens)}（窗口 {formatTokens(breakdown.contextWindowTokens)}）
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
  const [data, setData] = useState<SessionObservabilityView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const view = await fetchObservability(sessionId, signal);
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
      const calls = data.runs[i]!.modelCalls;
      for (let j = calls.length - 1; j >= 0; j -= 1) {
        if (calls[j]!.contextBreakdown) return calls[j]!.contextBreakdown;
      }
    }
    return null;
  })();

  return (
    <div className="h-full overflow-y-auto" data-observability-tab>
      <div className="px-4 py-2.5 border-b border-[var(--hh-border)] flex items-center justify-between">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--hh-text-tertiary)]">
          运行遥测总览
        </span>
        <button
          type="button"
          onClick={() => { void load(); }}
          title="刷新观测数据"
          className="p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      {error && <div role="alert" className="px-4 py-2 text-xs text-[var(--hh-err)]">{error}</div>}
      {loading && !data && <div className="px-4 py-6 text-xs text-[var(--hh-text-tertiary)]">正在聚合运行遥测…</div>}

      {data && (
        <>
          {/* Borderless 2x2 Architectural Stat Grid separated ONLY by 1px hairlines */}
          <div className="grid grid-cols-2 border-b border-[var(--hh-border)]">
            <div className="px-4 py-3 border-r border-b border-[var(--hh-border)]">
              <div className="flex items-center justify-between text-[11px] text-[var(--hh-text-tertiary)]">
                <span>模型用量</span>
                <span className="tabular-nums">{data.totals.modelCalls} 次</span>
              </div>
              <div className="mt-1 text-[17px] font-semibold tracking-tight tabular-nums text-[var(--hh-text-primary)]">
                {data.totals.providerReportedCalls > 0
                  ? `${formatTokens(data.totals.providerTotalTokens)}`
                  : `${formatTokens(data.totals.estimatedInputTokens + data.totals.estimatedOutputTokens)}`}
                <span className="text-[11px] font-normal text-[var(--hh-text-tertiary)] ml-1">tok</span>
              </div>
              <div className="mt-1 flex items-center gap-2 flex-wrap">
                {data.totals.providerReportedCalls > 0 && <Badge tone="ok">实测 {data.totals.providerReportedCalls}</Badge>}
                {data.totals.estimatedOnlyCalls > 0 && <Badge tone="warn">估算 {data.totals.estimatedOnlyCalls}</Badge>}
                {data.totals.missingUsageCalls > 0 && <Badge tone="neutral">缺失 {data.totals.missingUsageCalls}</Badge>}
              </div>
            </div>

            <div className="px-4 py-3 border-b border-[var(--hh-border)]">
              <div className="text-[11px] text-[var(--hh-text-tertiary)]">缓存命中与延迟</div>
              <div className="mt-1 text-[17px] font-semibold tracking-tight tabular-nums text-[var(--hh-text-primary)]">
                {data.totals.cacheHitRate !== null ? `${(data.totals.cacheHitRate * 100).toFixed(0)}%` : '—'}
              </div>
              <div className="mt-1 text-[11.5px] text-[var(--hh-text-secondary)] tabular-nums">
                平均延迟 {formatDuration(data.totals.avgLatencyMs)}
              </div>
            </div>

            <div className="px-4 py-3 border-r border-[var(--hh-border)]">
              <div className="text-[11px] text-[var(--hh-text-tertiary)]">工具调用</div>
              <div className="mt-1 text-[17px] font-semibold tracking-tight tabular-nums text-[var(--hh-text-primary)]">
                {data.totals.toolCalls}
                {data.totals.subcalls > 0 && (
                  <span className="text-xs font-normal text-[var(--hh-text-secondary)] ml-1">+{data.totals.subcalls} 子</span>
                )}
              </div>
              <div className="mt-1 text-[11.5px] text-[var(--hh-text-secondary)] tabular-nums">
                失败 {data.totals.toolFailures} · 重试 {data.totals.toolRetries}
              </div>
            </div>

            <div className="px-4 py-3">
              <div className="text-[11px] text-[var(--hh-text-tertiary)]">Hooks / 压缩</div>
              <div className="mt-1 text-[17px] font-semibold tracking-tight tabular-nums text-[var(--hh-text-primary)]">
                {data.totals.hookCalls}
                <span className="text-xs font-normal text-[var(--hh-text-tertiary)] mx-1">/</span>
                {data.totals.compactionCount}
              </div>
              <div className="mt-1 text-[11.5px] text-[var(--hh-text-secondary)] tabular-nums">
                拦截 {data.totals.hookBlocked} · {formatDuration(data.totals.hookDurationMs)}
              </div>
            </div>
          </div>

          {latestBreakdown && <BudgetSection breakdown={latestBreakdown} />}

          {/* Flat 3-Column Hairline Memory Strip */}
          <section className="px-4 py-3.5 border-b border-[var(--hh-border)] space-y-2.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--hh-text-tertiary)]">
              长期记忆三段审计
            </div>
            <div className="grid grid-cols-3 divide-x divide-[var(--hh-border)]">
              <div className="pr-2">
                <div className="text-[11px] text-[var(--hh-text-tertiary)]">检索命中</div>
                <div className="text-[16px] font-semibold tabular-nums mt-0.5">{data.memory.searchHits}</div>
              </div>
              <div className="px-3">
                <div className="text-[11px] text-[var(--hh-text-tertiary)]">实际注入</div>
                <div className="text-[16px] font-semibold tabular-nums mt-0.5">{data.memory.injectionCount}</div>
              </div>
              <div className="pl-3">
                <div className="text-[11px] text-[var(--hh-text-tertiary)]">可观察引用</div>
                <div className="text-[16px] font-semibold tabular-nums mt-0.5">{data.memory.citationCount}</div>
              </div>
            </div>
            <p className="m-0 text-[11px] text-[var(--hh-text-tertiary)] leading-relaxed">
              {data.memory.adoptionBoundaryNote}
            </p>
          </section>

          {/* Continuous Hairline-Divided Run Trace Ledger */}
          <section>
            <div className="px-4 py-2.5 border-b border-[var(--hh-border)] text-[11px] font-semibold uppercase tracking-wider text-[var(--hh-text-tertiary)]">
              运行轨迹 ({data.runs.length})
            </div>
            {data.runs.length === 0 ? (
              <div className="px-4 py-6 text-xs text-[var(--hh-text-tertiary)]">尚无运行记录</div>
            ) : (
              <div className="divide-y divide-[var(--hh-border)]">
                {[...data.runs].reverse().map(run => (
                  <div key={run.runId} className="px-4 py-3 space-y-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11.5px] font-medium text-[var(--hh-text-primary)] truncate">
                        {run.runId.slice(0, 14)}
                      </span>
                      <div className="flex items-center gap-2 shrink-0">
                        <Badge tone={run.status === 'completed' ? 'ok' : run.status === 'failed' ? 'err' : 'neutral'}>
                          {run.status}
                        </Badge>
                        <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                          {formatDuration(run.durationMs)}
                        </span>
                      </div>
                    </div>
                    {run.modelCalls.map(call => (
                      <div key={call.seq} className="flex items-center justify-between gap-2 pl-2.5 border-l border-[var(--hh-border-strong)] text-[11.5px]">
                        <span className="text-[var(--hh-text-secondary)] truncate font-mono">
                          S{call.step} · {call.model ?? 'model'}
                        </span>
                        <div className="flex items-center gap-2 shrink-0 tabular-nums">
                          <ProvenanceLabel source={call.usageSource} />
                          <span className="text-[var(--hh-text-primary)]">
                            {call.providerUsage
                              ? formatTokens(call.providerUsage.totalTokens)
                              : formatTokens((call.estimatedInputTokens ?? 0) + call.estimatedOutputTokens)}
                          </span>
                          <span className="text-[var(--hh-text-tertiary)]">{formatDuration(call.latencyMs)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
