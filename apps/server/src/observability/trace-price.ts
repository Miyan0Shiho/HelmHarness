import type { TraceFields } from '@helmharness/contracts';

// Public reference rates as of 2026-12-25 (Beijing), in 1e-9 CNY per token.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// This is never a payment guard or invoice. A new tariff needs a new revision.
const flash = { hit: 20, miss: 1000, output: 4000 };
const pro = { hit: 150, miss: 4500, output: 13500 };

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function priceSnapshot(fields: TraceFields): TraceFields | null {
  const { route, model, dispatchedAt } = fields;
  if (!count(dispatchedAt) || (route !== 'official' && route !== 'official_injected')) return null;
  const rate = model === 'deepseek-flash' || model === 'deepseek-v4-flash' ? flash : model === 'deepseek-v4-pro' ? pro : null;
  if (!rate) return null;
  const beijing = new Date(dispatchedAt + 8 * 3600000);
  if (!Number.isFinite(beijing.getTime())) return null;
  const h = beijing.getUTCHours(), d = beijing.getUTCDay();
  // A weekday window may fall on a statutory holiday. Retain both bounds.
  const possiblePeak = d >= 1 && d <= 5 && ((h >= 9 && h < 12) || (h >= 14 && h < 18));
  const snapshot = {
    source: 'deepseek_public', revision: '2026-12-25', currency: 'CNY', units: 'nano_per_token',
    reference: 'dispatch_UTC8', period: possiblePeak ? 'peak_or_holiday' : 'off_peak',
    base: rate, peakMultiplier: 2, injected: route === 'official_injected',
  };
  if (fields['usageState'] !== 'settled' || !fields['usage']) return snapshot;
  const { promptTokens: input, completionTokens: output, cachedPromptTokens: hit, cacheMissPromptTokens: miss } =
    fields['usage'] as TraceFields;
  if (!count(input) || !count(output) || (hit != null && (!count(hit) || hit > input))
    || (miss != null && (!count(miss) || miss > input)) || (count(hit) && count(miss) && hit + miss !== input)) return snapshot;
  const known = count(hit) ? hit : count(miss) ? input - miss : null;
  const cost = (n: number) => n * rate.hit + (input - n) * rate.miss + output * rate.output;
  const min = cost(known ?? input);
  const max = cost(known ?? 0) * (possiblePeak ? 2 : 1);
  return count(min) && count(max) ? { ...snapshot, cacheSplit: known !== null, min, max } : snapshot;
}
