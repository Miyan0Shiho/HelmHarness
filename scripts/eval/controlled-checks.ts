import type { ModelMessage } from '../../packages/runtime/dist/index.js';
import type {
  RunObservabilityTotals, RunObservabilityTrace, SessionObservabilityView, ToolCallTrace,
} from '../../apps/server/src/observability/types.ts';
import type { EvalScenarioResult } from './types.ts';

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
      && (execution === 'not_started' ? tool.executionMs === null : tool.executionMs !== null)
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
