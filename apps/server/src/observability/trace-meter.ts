import type { TraceFields, TraceKind, TraceMeter, TracePurpose, TraceRow } from '@helmharness/contracts';

type Mutable = { -readonly [P in keyof TraceMeter]: TraceMeter[P] };
const empty = (): Mutable => ({
  modelCalls: 0, attempts: 0, dispatches: 0, blockedDispatches: 0, forwardedDispatches: 0,
  replayedDispatches: 0, terminals: 0, retries: 0, sdkRetries: 0,
  unresolvedDispatches: 0, settled: 0, provisional: 0, missing: 0, conflicting: 0, pending: 0,
  notDispatched: 0, unobservedTransports: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
  priced: 0, injectedPrices: 0, priceMinNanoCny: 0, priceMaxNanoCny: 0,
  provisionalTokens: 0, cachedPromptTokens: 0, reasoningTokens: 0, knownCacheCalls: 0,
  knownReasoningCalls: 0, inputOverReserve: 0, durationMs: 0, nonStopFinishes: 0,
});
type MeterRow = Pick<TraceRow, 'purpose' | 'kind' | 'attemptId' | 'fields'>;

/** Index only metering data, so totals never deserialize unrelated prompts or results. */
export function meterPayload(kind: TraceKind, fields: TraceFields): TraceFields | null {
  switch (kind) {
    case 'capture.gap': return { lostKind: fields['lostKind'] ?? null };
    case 'model.requested': return {};
    case 'provider.attempted': return { retry: fields['retryOfIndex'] != null };
    case 'transport.dispatched': return { retry: fields['retryOf'] != null };
    case 'transport.blocked': return {};
    case 'transport.forwarded': return { replay: fields['route'] === 'replay' };
    case 'usage.observed': return { usage: fields['usage'] ?? null, conflict: fields['conflicting'] === true };
    case 'provider.finished': return {
      terminal: fields['validTerminal'] === true, finish: fields['finish'] ?? null, usage: fields['usage'] ?? null,
      blocks: fields['blocks'] ?? 0, lastBlocked: fields['lastBlocked'] === true,
      state: fields['usageState'] ?? null, reserve: fields['reserve'] ?? null,
      price: fields['price'] ?? null,
      duration: fields['elapsedMs'] ?? null, dispatches: fields['dispatches'] ?? null,
    };
    default: return null;
  }
}

function n(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) ? value : 0; }

class Counter {
  readonly total = empty();
  readonly active = new Map<string, { observed: number | null; conflict: boolean }>();

  add(row: MeterRow) {
    const id = row.attemptId;
    const fields = row.fields;
    // A redacted boundary establishes its occurrence, never a valid finish or charge.
    const kind = row.kind === 'capture.gap' && ['model.requested', 'provider.attempted', 'transport.dispatched']
      .includes(String(fields['lostKind'])) ? fields['lostKind'] : row.kind;
    if (kind === 'model.requested') { this.total.modelCalls++; return; }
    if (id === null) return;
    const usage = (fields['usage'] ?? {}) as TraceFields;
    switch (kind) {
      case 'provider.attempted':
        this.total.attempts++;
        if (fields['retry']) this.total.retries++;
        this.active.set(id, { observed: null, conflict: false });
        break;
      case 'transport.dispatched':
        this.total.dispatches++;
        if (fields['retry']) this.total.sdkRetries++;
        break;
      case 'transport.blocked': this.total.blockedDispatches++; break;
      case 'transport.forwarded':
        this.total.forwardedDispatches++;
        if (fields['replay']) this.total.replayedDispatches++;
        break;
      case 'usage.observed': {
        // Retention or a failed write may remove the start while leaving the
        // observation. Keep it provisional without inventing another attempt.
        const open = this.active.get(id) ?? { observed: null, conflict: false };
        open.conflict ||= fields['conflict'] === true;
        if (usage['totalTokens'] !== undefined) open.observed = n(usage['totalTokens']);
        this.active.set(id, open);
        break;
      }
      case 'provider.finished': {
        this.active.delete(id);
        if (fields['terminal']) {
          this.total.terminals++;
          if (!['stop', 'tool_calls'].includes(String(fields['finish']))) this.total.nonStopFinishes++;
        }
        this.total.durationMs += n(fields['duration']);
        if (fields['dispatches'] === 0 && fields['state'] !== 'notDispatched') this.total.unobservedTransports++;
        // An SDK resend does not settle the earlier HTTP attempt.
        const earlierBlocks = Math.max(0, n(fields['blocks']) - Number(fields['lastBlocked'] === true));
        this.total.unresolvedDispatches += Math.max(0, n(fields['dispatches']) - 1 - earlierBlocks);
        switch (fields['state']) {
          case 'notDispatched': this.total.notDispatched++; break;
          case 'settled': {
            this.total.settled++;
            const price = (fields['price'] ?? {}) as TraceFields;
            const low = price['min'], high = price['max'];
            if (typeof low === 'number' && typeof high === 'number' && low >= 0 && high >= low
              && Number.isSafeInteger(this.total.priceMinNanoCny + low) && Number.isSafeInteger(this.total.priceMaxNanoCny + high)) {
              this.total.priced++;
              if (price['injected']) this.total.injectedPrices++;
              this.total.priceMinNanoCny += low;
              this.total.priceMaxNanoCny += high;
            }
            this.total.promptTokens += n(usage['promptTokens']);
            this.total.completionTokens += n(usage['completionTokens']);
            this.total.totalTokens += n(usage['totalTokens']);
            if (usage['cachedPromptTokens'] != null) {
              this.total.knownCacheCalls++;
              this.total.cachedPromptTokens += n(usage['cachedPromptTokens']);
            }
            if (usage['reasoningTokens'] != null) {
              this.total.knownReasoningCalls++;
              this.total.reasoningTokens += n(usage['reasoningTokens']);
            }
            if (fields['reserve'] != null && n(usage['promptTokens']) > n(fields['reserve'])) this.total.inputOverReserve++;
            break;
          }
          case 'provisional':
            this.total.provisional++;
            this.total.provisionalTokens += n(usage['totalTokens']);
            break;
          case 'conflicting': this.total.conflicting++; break;
          default: this.total.missing++;
        }
        break;
      }
    }
  }

  finish(): TraceMeter {
    const result = { ...this.total, pending: this.active.size, durationMs: Math.round(this.total.durationMs * 100) / 100 };
    for (const item of this.active.values()) {
      if (item.conflict) result.conflicting++;
      else if (item.observed != null) { result.provisional++; result.provisionalTokens += item.observed; }
    }
    return result;
  }
}

export function tally(rows: Iterable<MeterRow>) {
  const overall = new Counter();
  const purposes: Record<TracePurpose, Counter> = { answer: new Counter(), summary: new Counter(), memory: new Counter() };
  for (const row of rows) {
    overall.add(row);
    if (row.purpose) purposes[row.purpose]?.add(row);
  }
  return {
    overall: overall.finish(),
    purposes: { answer: purposes.answer.finish(), summary: purposes.summary.finish(), memory: purposes.memory.finish() },
  };
}
