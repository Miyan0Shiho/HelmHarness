import { useCallback, useEffect, useState } from 'react';
import { Activity, RefreshCw, Database, Cpu, Wrench, ShieldCheck } from 'lucide-react';
import { fetchObservability } from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type { ContextBreakdownTrace, SessionObservabilityView } from '../../api/types.ts';
import { formatDuration, formatTokens } from '../../lib/format.ts';
import { Badge } from '../ui/primitives.tsx';

function ProvenanceBadge({ source }: { readonly source: 'provider' | 'estimated' | 'missing' }) {
  if (source === 'provider') return <Badge tone="ok">实测</Badge>;
  if (source === 'estimated') return <Badge tone="warn">估算</Badge>;
  return <Badge tone="neutral">缺失</Badge>;
}

function BudgetBar({ breakdown }: { readonly breakdown: ContextBreakdownTrace }) {
  const total = Math.max(1, breakdown.availableInputTokens);
  const seg = (n: number) => `${Math.min(100, (n / total) * 100).toFixed(1)}%`;
  const pct = Math.min(100, Math.round(breakdown.utilizationRatio * 100));

  return (
    <div className="p-3 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] space-y-2">
      <div className="flex items-center justify-between text-xs">
        <span className="font-semibold text-[var(--hh-text-primary)]">最近一次上下文预算分解</span>
        <span className="tabular-nums font-medium text-[var(--hh-accent)]">{pct}%</span>
      </div>
      <div className="h-2 w-full rounded-full bg-[var(--hh-bg-subtle)] overflow-hidden flex">
        <div style={{ width: seg(breakdown.baseSystemTokens + breakdown.instructionTokens) }} className="bg-sky-500/80" title="系统与项目规则" />
        <div style={{ width: seg(breakdown.memoryTokens) }} className="bg-violet-500/80" title="长期记忆注入" />
        <div style={{ width: seg(breakdown.toolTokens) }} className="bg-amber-500/80" title="工具定义" />
        <div style={{ width: seg(breakdown.historyTokens) }} className="bg-[var(--hh-accent)]" title="对话历史投影" />
      </div>
      <div className="grid grid-cols-2 gap-1.5 text-[11px] text-[var(--hh-text-secondary)] tabular-nums">
        <div>规则/系统：{formatTokens(breakdown.baseSystemTokens + breakdown.instructionTokens)}</div>
        <div>记忆注入：{formatTokens(breakdown.memoryTokens)}</div>
        <div>工具定义：{formatTokens(breakdown.toolTokens)}</div>
        <div>历史投影：{formatTokens(breakdown.historyTokens)}</div>
        <div className="col-span-2 text-[var(--hh-text-tertiary)] pt-0.5 border-t border-[var(--hh-border)]">
          总输入 {formatTokens(breakdown.totalInputTokens)} / 可用 {formatTokens(breakdown.availableInputTokens)}（窗口 {formatTokens(breakdown.contextWindowTokens)}）
        </div>
      </div>
    </div>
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
    <div className="h-full overflow-y-auto p-3 space-y-3" data-observability-tab>
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-[var(--hh-text-secondary)]">运行观测与遥测</span>
        <button
          type="button"
          onClick={() => { void load(); }}
          title="刷新观测数据"
          className="p-1.5 rounded-md text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      {error && <div role="alert" className="text-xs text-[var(--hh-err)]">{error}</div>}
      {loading && !data && <div className="text-xs text-[var(--hh-text-tertiary)]">正在聚合运行遥测…</div>}

      {data && (
        <>
          {/* KPI Summary Grid */}
          <div className="grid grid-cols-2 gap-2">
            <div className="p-2.5 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)]">
              <div className="flex items-center justify-between text-[11px] text-[var(--hh-text-tertiary)]">
                <span className="flex items-center gap-1"><Cpu className="w-3 h-3" /> 模型调用</span>
                <span className="tabular-nums">{data.totals.modelCalls} 次</span>
              </div>
              <div className="mt-1 text-sm font-semibold tabular-nums text-[var(--hh-text-primary)]">
                {data.totals.providerReportedCalls > 0
                  ? `${formatTokens(data.totals.providerTotalTokens)} tok`
                  : `${formatTokens(data.totals.estimatedInputTokens + data.totals.estimatedOutputTokens)} 估`}
              </div>
              <div className="mt-1 flex items-center gap-1 flex-wrap">
                {data.totals.providerReportedCalls > 0 && <Badge tone="ok">实测 {data.totals.providerReportedCalls}</Badge>}
                {data.totals.estimatedOnlyCalls > 0 && <Badge tone="warn">估算 {data.totals.estimatedOnlyCalls}</Badge>}
                {data.totals.missingUsageCalls > 0 && <Badge tone="neutral">缺失 {data.totals.missingUsageCalls}</Badge>}
              </div>
            </div>

            <div className="p-2.5 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)]">
              <div className="flex items-center justify-between text-[11px] text-[var(--hh-text-tertiary)]">
                <span className="flex items-center gap-1"><Activity className="w-3 h-3" /> 缓存与延迟</span>
              </div>
              <div className="mt-1 text-sm font-semibold tabular-nums text-[var(--hh-text-primary)]">
                {data.totals.cacheHitRate !== null
                  ? `缓存 ${(data.totals.cacheHitRate * 100).toFixed(0)}%`
                  : '缓存 —'}
              </div>
              <div className="mt-1 text-[11px] text-[var(--hh-text-secondary)] tabular-nums">
                均延 {formatDuration(data.totals.avgLatencyMs)}
              </div>
            </div>

            <div className="p-2.5 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)]">
              <div className="flex items-center gap-1 text-[11px] text-[var(--hh-text-tertiary)]">
                <Wrench className="w-3 h-3" /> 工具执行
              </div>
              <div className="mt-1 text-sm font-semibold tabular-nums text-[var(--hh-text-primary)]">
                {data.totals.toolCalls} 次{data.totals.subcalls > 0 ? ` (+${data.totals.subcalls} 子)` : ''}
              </div>
              <div className="mt-1 text-[11px] text-[var(--hh-text-secondary)] tabular-nums">
                失败 {data.totals.toolFailures} · 重试 {data.totals.toolRetries}
              </div>
            </div>

            <div className="p-2.5 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)]">
              <div className="flex items-center gap-1 text-[11px] text-[var(--hh-text-tertiary)]">
                <ShieldCheck className="w-3 h-3" /> Hooks 与压缩
              </div>
              <div className="mt-1 text-sm font-semibold tabular-nums text-[var(--hh-text-primary)]">
                {data.totals.hookCalls} Hook · {data.totals.compactionCount} 压缩
              </div>
              <div className="mt-1 text-[11px] text-[var(--hh-text-secondary)] tabular-nums">
                拦截 {data.totals.hookBlocked} · {formatDuration(data.totals.hookDurationMs)}
              </div>
            </div>
          </div>

          {latestBreakdown && <BudgetBar breakdown={latestBreakdown} />}

          {/* Memory 3-Stage Epistemic Audit */}
          <div className="p-3 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--hh-text-primary)]">
              <Database className="w-3.5 h-3.5 text-[var(--hh-accent)]" />
              <span>长期记忆三段审计</span>
            </div>
            <div className="grid grid-cols-3 gap-1.5 text-center">
              <div className="p-2 rounded-lg bg-[var(--hh-bg-subtle)]">
                <div className="text-[10.5px] text-[var(--hh-text-tertiary)]">检索命中</div>
                <div className="text-sm font-semibold tabular-nums">{data.memory.searchHits}</div>
              </div>
              <div className="p-2 rounded-lg bg-[var(--hh-bg-subtle)]">
                <div className="text-[10.5px] text-[var(--hh-text-tertiary)]">实际注入</div>
                <div className="text-sm font-semibold tabular-nums">{data.memory.injectionCount}</div>
              </div>
              <div className="p-2 rounded-lg bg-[var(--hh-bg-subtle)]">
                <div className="text-[10.5px] text-[var(--hh-text-tertiary)]">可观察引用</div>
                <div className="text-sm font-semibold tabular-nums">{data.memory.citationCount}</div>
              </div>
            </div>
            <p className="m-0 text-[11px] text-[var(--hh-text-tertiary)]">
              {data.memory.adoptionBoundaryNote}
            </p>
          </div>

          {/* Per-Run Breakdown */}
          <div className="space-y-2">
            <div className="text-xs font-semibold text-[var(--hh-text-secondary)]">
              运行轨迹 ({data.runs.length})
            </div>
            {data.runs.length === 0 ? (
              <div className="text-xs text-[var(--hh-text-tertiary)] py-4 text-center">尚无运行记录</div>
            ) : (
              [...data.runs].reverse().map(run => (
                <div key={run.runId} className="p-2.5 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] space-y-1.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11.5px] text-[var(--hh-text-primary)] truncate">
                      {run.runId.slice(0, 12)}
                    </span>
                    <div className="flex items-center gap-1">
                      <Badge tone={run.status === 'completed' ? 'ok' : run.status === 'failed' ? 'err' : 'neutral'}>
                        {run.status}
                      </Badge>
                      <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                        {formatDuration(run.durationMs)}
                      </span>
                    </div>
                  </div>
                  {run.modelCalls.map(call => (
                    <div key={call.seq} className="flex items-center justify-between gap-2 pl-2 border-l-2 border-[var(--hh-border)] text-[11px]">
                      <span className="text-[var(--hh-text-secondary)] truncate">
                        Step {call.step} · {call.model ?? 'model'}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0 tabular-nums">
                        <ProvenanceBadge source={call.usageSource} />
                        <span>
                          {call.providerUsage
                            ? formatTokens(call.providerUsage.totalTokens)
                            : formatTokens((call.estimatedInputTokens ?? 0) + call.estimatedOutputTokens)}
                        </span>
                        <span className="text-[var(--hh-text-tertiary)]">{formatDuration(call.latencyMs)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              ))
            )}
          </div>
        </>
      )}
    </div>
  );
}
