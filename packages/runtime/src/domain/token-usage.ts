import type { TokenUsage } from './messages.js';

function count(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Snapshot only the expected counts. Never retain a provider-owned object. */
export function checkedTokenUsage(report: TokenUsage | null): TokenUsage | null {
  if (!report) return null;
  const { promptTokens, completionTokens, totalTokens, cachedPromptTokens, cacheMissPromptTokens, reasoningTokens } = report;
  if (![promptTokens, completionTokens, totalTokens].every(count)
    || totalTokens !== promptTokens + completionTokens
    || (cachedPromptTokens !== undefined && (!count(cachedPromptTokens) || cachedPromptTokens > promptTokens))
    || (cacheMissPromptTokens !== undefined && (!count(cacheMissPromptTokens) || cacheMissPromptTokens > promptTokens))
    || (cachedPromptTokens !== undefined && cacheMissPromptTokens !== undefined
      && cachedPromptTokens + cacheMissPromptTokens !== promptTokens)
    || (reasoningTokens !== undefined && (!count(reasoningTokens) || reasoningTokens > completionTokens))) return null;
  return {
    promptTokens, completionTokens, totalTokens,
    ...(cachedPromptTokens === undefined ? {} : { cachedPromptTokens }),
    ...(cacheMissPromptTokens === undefined ? {} : { cacheMissPromptTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

/** One attempt can receive repeated cumulative reports. Retain the union of
 * compatible fields, and never let a later report erase a contradiction. */
export class UsageReports {
  #value: TokenUsage | null = null;
  #conflicting = false;

  get value() { return this.#value; }
  get conflicting() { return this.#conflicting; }

  /** The adapter may reject contradictory wire fields before emitting a count. */
  invalidate(): void {
    this.#value = null;
    this.#conflicting = true;
  }

  /** Returns this frame's validated fields for diagnostics, even after a conflict. */
  add(report: TokenUsage): TokenUsage | null {
    const current = checkedTokenUsage(report);
    if (!this.#conflicting) {
      const prior = this.#value;
      if (!prior || !current) this.#value = current;
      else {
        // Check both repeated fields and constraints spanning separate frames
        // (e.g. an earlier hit count and a later miss count).
        const agrees = (Object.keys(current) as (keyof TokenUsage)[]).every(key =>
          prior[key] === undefined || prior[key] === current[key]);
        this.#value = agrees ? checkedTokenUsage({ ...prior, ...current }) : null;
      }
      this.#conflicting = this.#value === null;
    }
    return current;
  }
}
