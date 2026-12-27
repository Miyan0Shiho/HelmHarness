import type { ModelCallTrace } from '../api/types.ts';

type UsageCall = Pick<ModelCallTrace, 'usageSource' | 'estimatedInputTokens' | 'estimatedOutputTokens'> & {
  readonly providerUsage: { readonly totalTokens: number } | null;
};

export function callTokens(call: UsageCall): number | null {
  if (call.usageSource === 'provider') return call.providerUsage?.totalTokens ?? null;
  if (call.usageSource !== 'estimated' || call.estimatedInputTokens === null) return null;
  return call.estimatedInputTokens + call.estimatedOutputTokens;
}

/** Estimates exist even for metered calls. Choose exactly one source per message. */
export function summarizeUsage(groups: readonly { inherited?: boolean; modelCalls: readonly UsageCall[] }[]) {
  let reported = 0, estimated = 0, missing = 0, tokens = 0;
  for (const group of groups) {
    if (group.inherited) continue;
    for (const call of group.modelCalls) {
      const amount = callTokens(call);
      if (amount === null) { missing++; continue; }
      tokens += amount;
      if (call.usageSource === 'provider') reported++;
      else estimated++;
    }
  }
  const parts = [];
  if (reported) parts.push('实测 ' + reported + ' 次');
  if (estimated) parts.push('估算 ' + estimated + ' 次');
  if (missing) parts.push('未知 ' + missing + ' 次');
  return {
    tokens: missing && !reported && !estimated ? null : tokens,
    partial: missing > 0,
    estimated: estimated > 0,
    label: parts.join(' · ') || '暂无调用',
  };
}
