import { createHash } from 'node:crypto';
import type { ContextBudgetSnapshot } from '../domain/events.js';
import type { AssistantMessage, HistoryMessage, ModelMessage, TokenUsage } from '../domain/messages.js';
import type { ToolDefinition } from '../ports/tools.js';

export interface Calibration {
  readonly previousCallId: string;
  readonly previousRaw: number;
  readonly previousActual: number;
  readonly previousHistory: number;
  readonly correction: number;
  readonly previousTransient?: number;
}

interface Sample {
  readonly identity: string;
  readonly index: number;
  readonly anchor: string;
  readonly call: string;
  readonly raw: number;
  readonly actual: number;
  readonly history: number;
  readonly transient: number;
}

function digest(fields: unknown[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
function assistantKey(m: AssistantMessage) {
  return digest([m.content, m.reasoning, m.finishReason, m.toolCalls.map(t => [t.id, t.name, t.argumentsJson])]);
}

/** Only reuse a measurement on an extending history with the same fixed request
 * layout. Do not retain file contents, model output or tool definitions here. */
export function inputIdentity(model: string, checkpointId: string | null, instructions: string,
  tools: readonly ToolDefinition[], tail: readonly ModelMessage[]) {
  return digest([model, checkpointId, instructions, tools, tail]);
}

export function usablePromptCount(usage: TokenUsage | null): number | null {
  if (!usage) return null;
  const { promptTokens: p, completionTokens: c, totalTokens: t, reasoningTokens: r,
    cachedPromptTokens: h, cacheMissPromptTokens: m } = usage;
  if (![p, c, t, r ?? 0, h ?? 0, m ?? 0].every(n => Number.isSafeInteger(n) && n >= 0)
    || p <= 0 || p + c !== t || (r ?? 0) > c || (h ?? 0) > p || (m ?? 0) > p
    || (h != null && m != null && h + m !== p)) return null;
  return p;
}

export function promptReportsAgree(a: TokenUsage, b: TokenUsage) {
  if (usablePromptCount(a) === null || usablePromptCount(b) === null) return false;
  return (['promptTokens', 'completionTokens', 'totalTokens', 'reasoningTokens',
    'cachedPromptTokens', 'cacheMissPromptTokens'] as const).every(k =>
    a[k] === undefined || b[k] === undefined || a[k] === b[k]);
}

export class InputCalibration {
  private readonly samples = new Map<string, Sample>();

  record(session: string, identity: string, index: number, anchor: AssistantMessage,
    call: string, raw: ContextBudgetSnapshot, tailTokens: number, actual: number | null, transient = 0) {
    this.samples.delete(session);
    if (actual === null || !Number.isSafeInteger(actual) || !['stop', 'tool_calls'].includes(anchor.finishReason)) return;
    // Already counted in raw.inputTokens. These projection-only additions
    // need not recur on the next step, so never scale their cost with history.
    if (!Number.isSafeInteger(transient) || transient < 0) return;
    const history = raw.projectionTokens - tailTokens - transient;
    const excess = actual - raw.inputTokens;
    // Never reduce a safety estimate. Discard extreme outliers (more than double
    // the history estimate), rather than treating a tiny prefix as a stable ratio.
    if (excess <= 0 || history <= 0 || excess > history) return;
    if (this.samples.size >= 128) this.samples.delete(this.samples.keys().next().value!);
    this.samples.set(session, { identity, index, anchor: assistantKey(anchor), call, history,
      raw: raw.inputTokens, actual, transient });
  }

  take(session: string, identity: string, history: readonly HistoryMessage[],
    raw: ContextBudgetSnapshot, tailTokens: number): Calibration | null {
    const prior = this.samples.get(session);
    this.samples.delete(session);
    if (!prior || prior.identity !== identity) return null;
    const anchor = history[prior.index];
    const projected = raw.projectionTokens - tailTokens;
    if (anchor?.role !== 'assistant' || assistantKey(anchor) !== prior.anchor || projected < prior.history) return null;
    // Attribute residual undercount to the growing history only. The next
    // measurement must again be compared with the unadjusted estimate.
    const correction = Math.ceil((prior.actual - prior.raw) * projected / prior.history);
    if (!Number.isSafeInteger(correction) || correction <= 0 || !Number.isSafeInteger(raw.inputTokens + correction)) return null;
    return { previousCallId: prior.call, previousRaw: prior.raw, previousActual: prior.actual,
      previousHistory: prior.history, correction, ...(prior.transient ? { previousTransient: prior.transient } : {}) };
  }
}
