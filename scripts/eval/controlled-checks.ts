import type { ModelMessage, ToolCall } from '../../packages/runtime/dist/index.js';
import type {
  RunObservabilityTotals, RunObservabilityTrace, SessionObservabilityView, ToolCallTrace,
} from '../../apps/server/src/observability/types.ts';
import type { EvalComparisonResult, EvalScenarioResult } from './types.ts';

/** Only the controlled main-answer calls are in these totals. A missing
 * synthetic usage fixture must not be recorded as a measured zero. */
export function reportedTokens(totals: Pick<RunObservabilityTotals,
  'modelCalls' | 'providerReportedCalls' | 'providerTotalTokens'>): number | null {
  return totals.modelCalls > 0 && totals.providerReportedCalls === totals.modelCalls
    ? totals.providerTotalTokens : null;
}

export function scenarioMetrics(obs: SessionObservabilityView): EvalScenarioResult['metrics'] {
  const { totals, memory } = obs;
  return {
    modelCalls: totals.modelCalls, toolCalls: totals.toolCalls, toolFailures: totals.toolFailures,
    toolRetries: totals.toolRetries, estimatedInputTokens: totals.estimatedInputTokens,
    providerTotalTokens: reportedTokens(totals), compactionCount: totals.compactionCount,
    memoryInjectedCount: memory.injectionCount, memoryCitations: memory.citationCount,
  };
}

interface ExpectedCall {
  readonly id: string;
  readonly name: string;
  readonly parent?: string;
  readonly approved?: boolean;
  readonly execution?: 'returned' | 'execution_error' | 'not_started';
}

type ToolEvidence = Pick<ToolCallTrace, 'toolCallId' | 'toolName' | 'parentToolCallId' | 'execution' | 'executionMs'
  | 'isError' | 'isRetry' | 'retryOfToolCallId' | 'approvalId' | 'approvalDecision'>;

/** These fixtures submit one request, use no automatic tool retry and name
 * every expected top-level or nested operation in journal order. */
export function callsMatch(
  runs: readonly (Pick<RunObservabilityTrace, 'status'> & { readonly tools: readonly ToolEvidence[] })[],
  expected: readonly ExpectedCall[],
): boolean {
  const run = runs[0];
  if (runs.length !== 1 || run?.status !== 'completed' || run.tools.length !== expected.length) return false;
  return expected.every(({ id, name, parent, approved, execution = 'returned' }, index) => {
    const tool = run.tools[index]!;
    return tool.toolCallId === id && tool.toolName === name && tool.parentToolCallId === (parent ?? null)
      && tool.execution === execution && tool.isError === (execution !== 'returned')
      && (execution === 'not_started' ? tool.executionMs === null : Number.isFinite(tool.executionMs) && (tool.executionMs ?? -1) >= 0)
      && !tool.isRetry && tool.retryOfToolCallId === null
      && (approved ? !!tool.approvalId && tool.approvalDecision === 'approved'
        : tool.approvalId === null && tool.approvalDecision === null);
  });
}

export function recoveryAnswer(messages: readonly ModelMessage[]): string | null {
  const receipts = messages.filter(message => message.role === 'tool');
  const [failed, recovered] = receipts;
  if (receipts.length !== 2 || failed?.toolCallId !== 'r-fail' || !failed.isError
    || recovered?.toolCallId !== 'r-ok' || recovered.isError) return null;
  const body = recovered.content.split('\n').slice(1).join('\n').trim();
  return body === 'ok-recovery' ? 'Recovered after missing file error: ' + body : null;
}

export type ReadMode = 'code_mode_batch' | 'direct_batch' | 'code_mode_small' | 'direct_small';
const noise = 'z'.repeat(120);
const paths = Array.from({ length: 8 }, (_, i) => 'mod-' + (i + 1) + '.ts');
export function readFixture(index: number): string {
  return '// File ' + index + '\nconst noise = "' + noise + '";\n' + '// padding\n'.repeat(9)
    + (index === 5 ? '// TODO: fix critical bug\n' : '');
}

/** Compare identical work. Only the direct arm exposes each read to the provider. */
export function readPlan(mode: ReadMode): { proposals: ToolCall[]; calls: ExpectedCall[] } {
  const batch = mode.endsWith('_batch');
  const names = batch ? paths : ['mod-5.ts'];
  if (mode.startsWith('direct')) {
    const proposals = names.map((path, i) => ({
      id: batch ? 'd-' + (i + 1) : 'ds-1', name: 'read_file', argumentsJson: JSON.stringify({ path }),
    }));
    return { proposals, calls: proposals.map(({ id, name }) => ({ id, name })) };
  }
  const code = batch ? `
    const hits = [];
    for (const path of ${JSON.stringify(names)}) {
      const res = await tools.read_file({ path });
      if (res.content.includes('TODO')) hits.push(path);
    }
    return hits;` : "return (await tools.read_file({ path: 'mod-5.ts' })).content.includes('TODO');";
  const parent = batch ? 'cm-1' : 'cms-1';
  return {
    proposals: [{ id: parent, name: 'run_code', argumentsJson: JSON.stringify({ code }) }],
    calls: [{ id: parent, name: 'run_code' },
      ...names.map((_, i) => ({ id: parent + ':sub:' + (i + 1), name: 'read_file', parent }))],
  };
}

/** A canned final answer must never make a failed or leaky arm pass. */
export function readAnswer(mode: ReadMode, messages: readonly ModelMessage[]): string | null {
  const { proposals } = readPlan(mode);
  const receipts = messages.filter(message => message.role === 'tool');
  const batch = mode.endsWith('_batch');
  if (receipts.length !== proposals.length || receipts.some((m, i) => m.isError || m.toolCallId !== proposals[i]?.id)) return null;
  if (mode.startsWith('code_mode')) {
    if (JSON.stringify(messages).includes(noise)) return null;
    const expected = batch ? '["mod-5.ts"]' : 'true';
    if (receipts[0]?.content !== expected) return null;
  } else {
    for (const [i, receipt] of receipts.entries()) {
      const index = batch ? i + 1 : 5;
      if (!receipt.content.startsWith('mod-' + index + '.ts — lines ')
        || receipt.content.slice(receipt.content.indexOf('\n') + 1) !== readFixture(index)) return null;
    }
  }
  return batch ? 'Found TODO in mod-5.ts' : 'Has TODO: true';
}

/** One expected source role. A retained original cannot substitute for a
 * summary in the compacted arm or supplement a damaged checkpoint. */
export function carriedFact(messages: readonly ModelMessage[], fact: string, compacted: boolean): boolean {
  const sources = messages.filter(m => m.content.includes(fact));
  const source = sources[0];
  if (!fact || sources.length !== 1 || source?.role !== (compacted ? 'system' : 'user')) return false;
  const at = source.content.indexOf(fact);
  const edges = (source.content[at - 1] ?? '') + (source.content[at + fact.length] ?? '');
  return !/[a-z0-9_-]/i.test(edges);
}

export function comparisonsComplete(comparisons: readonly EvalComparisonResult[]): boolean {
  const expected = new Set(['memory_on_vs_off', 'compaction_vs_uncompacted',
    'code_mode_vs_direct_batch', 'code_mode_vs_direct_single_file']);
  for (const { id, verdict, baseline, treatment } of comparisons) {
    if (!expected.delete(id) || verdict === 'inconclusive' || !treatment.succeeded) return false;
    // The disabled memory control should miss both facts. A failed run is
    // separately marked inconclusive by the scenario and cannot count here.
    if (baseline.succeeded !== (id !== 'memory_on_vs_off')) return false;
  }
  return expected.size === 0;
}
