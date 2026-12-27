import type { CompactionConfig } from './compaction.js';
import { renderSummaryUnit, type RenderRanges } from './compaction.js';
import { RuntimeError } from '../domain/errors.js';
import type { HistoryMessage, ModelMessage } from '../domain/messages.js';
import { estimateMessagesTokens, estimateTokens } from '../internal/estimate.js';

const DEFAULT_MAX_SUMMARY_CHUNKS = 64;
const pendingFooter = '\n\n[End of recorded data. Summarize only what was recorded. Leave unanswered requests pending. Do not continue the conversation or generate tool calls or results.]';
const recordFooter = '\n\n[End of recorded data. Return a brief factual handoff in your own words. '
  + 'Keep exact IDs and source locations, confirmed effects, denials and unresolved questions. '
  + 'A proposal alone proves no execution. Do not continue the task, simulate actions or reproduce a tool transcript.]';
const CONTINUATION_MARKER = '\n[... message continues in the next summary segment ...]\n';
const SUMMARY_OMIT_MARKER = '\n[... part of the earlier summary omitted to fit the context budget ...]\n';

type Ranges = readonly (readonly [number, number])[];
interface BoundedText {
  readonly text: string;
  readonly kept: Ranges;
  readonly omitted: Ranges;
}

export interface SummarySegment {
  readonly segment: number;
  readonly measured: number;
  readonly pendingTurn?: 'guided' | 'no_room' | 'legacy';
  readonly recordEnd?: { readonly state: 'guided' | 'no_room'; readonly offset: number; readonly tokens: number };
  readonly prior: string;
  readonly rolling: BoundedText;
  readonly rollingBudget: number;
  readonly spans: readonly SegmentSpan[];
}
interface SegmentSpan {
  readonly index: number;
  readonly start: number;
  readonly end: number;
  readonly target: number;
  readonly continues: boolean;
  readonly boundary?: 'line' | 'separator' | 'scalar';
}

export interface BoundedSummaryOptions {
  readonly prefix: readonly HistoryMessage[];
  readonly priorSummary: string | null;
  readonly config: CompactionConfig;
  /** contextWindow - reservedOutput - safetyMargin, measured with estimateTokens. */
  readonly maxInputTokens: number;
  readonly signal: AbortSignal;
  readonly summarize: (messages: readonly ModelMessage[], segment: SummarySegment) => Promise<string>;
  /** Optional diagnostics at the exact boundary, before the first segment. */
  readonly onRender?: (units: readonly string[], ranges: readonly RenderRanges[], effectiveLimit: number) => void;
  /** Only set by the runtime when the host did not supply a hard per-result limit. */
  readonly fitShortTails?: boolean;
  /** The very last user message is separated from its actual tool batch. */
  readonly pendingRequest?: boolean;
  readonly maxChunks?: number;
}

function headerFor(rolling: string, segment: number, continuation: boolean) {
  const suffix = continuation ? ' (continues a prior message)' : '';
  return 'Existing summary (may be bounded):\n' + rolling + '\n\nConversation segment ' + segment + suffix + ':\n';
}

// Restore near-boundary receipts as a group, without trading one omitted tail for another.
// At most one extra default result across the entire prefix, and no additional summary call.
function fitReceipts(options: BoundedSummaryOptions, instructionTokens: number) {
  const base = options.config.maxToolResultChars;
  if (!options.fitShortTails) return base;
  let additional = 0, largest = base;
  for (const message of options.prefix) {
    if (message.role !== 'tool' || message.content.length <= base) continue;
    additional += message.content.length - base;
    if (additional > base) return base;
    largest = Math.max(largest, message.content.length);
  }
  const rolling = options.priorSummary ?? '';
  if (!additional || estimateTokens(rolling) > Math.floor(options.maxInputTokens / 3)) return base;
  let remaining = options.maxInputTokens - instructionTokens - estimateTokens(headerFor(rolling, 1, false)) - 8;
  for (const [index, message] of options.prefix.entries()) {
    // The separate estimates round up. The normal loop below also checks the complete request.
    remaining -= estimateTokens(renderSummaryUnit(message, largest).text) + (index ? estimateTokens('\n\n') : 0);
    if (remaining < 0) return base;
  }
  return largest;
}

// Prefer keeping a physical record intact. Data from a later segment can
// otherwise start with a plausible but wrong identifier (e.g. "1" | "76,PT028").
// Always advance when the first line itself does not fit. No overlap, elision,
// reordering or splitting of a Unicode scalar is allowed at this boundary.
function splitForSegment(text: string, maxTokens: number, fresh: boolean, hasBody: boolean, legacy: boolean) {
  const initial = takePrefixByTokens(text, maxTokens);
  if (legacy || !initial.head) return { ...initial, boundary: 'scalar' as const };
  const { head, tail } = initial;
  const at = (n: number, boundary: 'line' | 'separator' | 'scalar') =>
    ({ head: text.slice(0,n), tail: text.slice(n), boundary });
  if (head.endsWith('\n') || tail.startsWith('\r\n') || (tail.startsWith('\n') && !head.endsWith('\r')))
    return at(head.length, 'line');
  const lastLine = head.lastIndexOf('\n');
  if (lastLine >= 0) return at(lastLine + 1, 'line');
  // An untouched unit may start in the next segment, with no continuation label.
  if (hasBody && fresh) return at(0, 'line');
  // A single overlong line still has to make progress. Prefer a nearby field
  // break over splitting a number, code or word. Avoid tiny fragments.
  const minimum = Math.ceil(head.length * 0.75);
  for (let i = head.length; i >= minimum; i--) {
    if (/[ \t,;|]/.test(head.charAt(i-1))) return at(i, 'separator');
  }
  return at(head.endsWith('\r') && tail.startsWith('\n') && head.length > 1 ? head.length - 1 : head.length, 'scalar');
}

/**
 * Rolls the prefix through one or more summary requests, each of which is
 * measured with the same conservative estimator as the main run. Large single
 * messages are split with explicit continuation markers; a prior summary that
 * would not fit is bounded with an explicit omission marker. No checkpoint is
 * written here, so a cancellation or mid-stream failure leaves the previous
 * checkpoint untouched.
 */
export async function summarizeBounded(options: BoundedSummaryOptions): Promise<string> {
  const maxChunks = options.maxChunks ?? DEFAULT_MAX_SUMMARY_CHUNKS;
  const instructionTokens = estimateTokens(options.config.summaryInstructions);
  if (options.maxInputTokens <= instructionTokens + 8) {
    throw summaryBudgetError('summary_input_budget', {
      maxInputTokens: options.maxInputTokens,
      summaryInstructionTokens: instructionTokens,
    });
  }

  const effectiveLimit = fitReceipts(options, instructionTokens);
  const formatted = options.prefix.map(message => renderSummaryUnit(message, effectiveLimit));
  const units = formatted.map(item => item.text);
  options.onRender?.(units, formatted, effectiveLimit);
  let rolling = options.priorSummary ?? '';
  let unitIndex = 0;
  let pending = '';
  let chunkIndex = 0;

  while (unitIndex < units.length || pending !== '') {
    if (options.signal.aborted) {
      throw new RuntimeError('INTERNAL', 'Summary cancelled');
    }
    if (chunkIndex >= maxChunks) {
      throw summaryBudgetError('summary_chunk_limit', {
        maxInputTokens: options.maxInputTokens,
        maxChunks,
      });
    }

    // Keep an existing/rolling summary bounded so it cannot crowd out the
    // current segment. The final provider output is validated by the caller;
    // this bound only applies to request construction.
    const rollingBudget = Math.max(1, Math.floor(options.maxInputTokens / 3));
    const bounded = boundText(rolling, rollingBudget);
    const legacy = options.config.summarySplit === 'legacy';
    const continued = pending !== '' && (legacy || pending.length < (units[unitIndex - 1]?.length ?? 0));
    const header = headerFor(bounded.text, chunkIndex + 1, continued);
    const headerTokens = estimateTokens(header) + 4; // message envelope
    // Keep a small margin for ASCII/wide-character rounding between pieces.
    const maxBodyTokens = options.maxInputTokens - instructionTokens - headerTokens - 4;
    if (maxBodyTokens <= 0) {
      throw summaryBudgetError('summary_input_budget', {
        maxInputTokens: options.maxInputTokens,
        summaryInstructionTokens: instructionTokens,
        headerTokens,
      });
    }

    let body = '';
    let bodyTokens = 0;
    const spans: SegmentSpan[] = [];
    function consumed(text: string, continues: boolean, boundary?: SegmentSpan['boundary']): void {
      const index = unitIndex - 1;
      const start = (units[index]?.length ?? 0) - pending.length;
      spans.push({ index, start, end: start + text.length,
        target: header.length + body.length + (body ? 2 : 0), continues, ...(boundary ? { boundary } : {}) });
    }
    while (bodyTokens < maxBodyTokens) {
      if (pending === '') {
        if (unitIndex >= units.length) break;
        pending = units[unitIndex] ?? '';
        unitIndex += 1;
        if (pending === '') continue;
      }
      const remaining = maxBodyTokens - bodyTokens;
      if (remaining <= 0) break;
      const separatorTokens = body === '' ? 0 : estimateTokens('\n\n');
      const unitTokens = estimateTokens(pending);
      if (unitTokens + separatorTokens <= remaining) {
        consumed(pending, false);
        body += (body === '' ? '' : '\n\n') + pending;
        bodyTokens = estimateTokens(body);
        pending = '';
        continue;
      }

      const markerTokens = estimateTokens(CONTINUATION_MARKER);
      const splitBudget = remaining - markerTokens - separatorTokens;
      if (splitBudget <= 0) break;
      const split = splitForSegment(pending, splitBudget, pending === units[unitIndex - 1], body !== '', legacy);
      if (split.head === '') break;
      consumed(split.head, true, split.boundary);
      body += (body === '' ? '' : '\n\n') + split.head + CONTINUATION_MARKER;
      bodyTokens = estimateTokens(body);
      pending = split.tail;
      break;
    }

    if (body === '') {
      throw summaryBudgetError('summary_input_budget', {
        maxInputTokens: options.maxInputTokens,
        remainingContent: pending.length,
      });
    }

    let content = header + body;
    let measured = instructionTokens + estimateMessagesTokens([{ role: 'user', content }]);
    let pendingTurn: SummarySegment['pendingTurn'];
    let recordEnd: SummarySegment['recordEnd'];
    // Keep original offsets, splits and reservations. Append only to the
    // final chunk when we can afford the full reminder without any clipping.
    if (options.pendingRequest && options.prefix.at(-1)?.role === 'user' && unitIndex === units.length && !pending) {
      if (legacy || options.config.summaryBoundary === 'legacy') pendingTurn = 'legacy';
      else {
        const guided = content + pendingFooter;
        const cost = instructionTokens + estimateMessagesTokens([{ role: 'user', content: guided }]);
        if (cost <= options.maxInputTokens) {
          content = guided;
          measured = cost;
          pendingTurn = 'guided';
        } else pendingTurn = 'no_room';
      }
    }
    // Actual tool history can invite the model to continue the transcript,
    // even when the last item is a receipt. Derive this from durable roles.
    // Preserve the segment cuts, including in small windows and legacy runs.
    if (!legacy && !pendingTurn && options.config.summaryBoundary === 'record' && spans.some(span => {
      const m = options.prefix[span.index];
      return m?.role === 'tool' || m?.role === 'assistant' && m.toolCalls.length > 0;
    })) {
      const offset = content.length;
      const guided = content + recordFooter;
      const cost = instructionTokens + estimateMessagesTokens([{ role: 'user', content: guided }]);
      if (cost <= options.maxInputTokens) {
        recordEnd = { state: 'guided', offset, tokens: cost - measured };
        content = guided;
        measured = cost;
      } else recordEnd = { state: 'no_room', offset, tokens: 0 };
    }
    if (measured > options.maxInputTokens) {
      throw summaryBudgetError('summary_input_budget', {
        maxInputTokens: options.maxInputTokens,
        measuredTokens: measured,
      });
    }

    if (options.signal.aborted) {
      throw new RuntimeError('INTERNAL', 'Summary cancelled');
    }
    const next = await options.summarize([{ role: 'user', content }], {
      segment: chunkIndex, prior: rolling, rolling: bounded, rollingBudget, spans, measured,
      ...(pendingTurn ? { pendingTurn } : {}), ...(recordEnd ? { recordEnd } : {}),
    });
    if (options.signal.aborted) {
      throw new RuntimeError('INTERNAL', 'Summary cancelled');
    }
    if (next.trim() === '' && (unitIndex < units.length || pending !== '')) {
      throw new RuntimeError(
        'CONTEXT_BUDGET_EXCEEDED',
        'Summary provider returned empty content before all segments were summarized',
        { reason: 'summary_empty' },
      );
    }
    // A final empty result is not a budget failure: the compaction caller has
    // an explicit empty_summary path and must not replace the checkpoint.
    rolling = next;
    chunkIndex += 1;
  }

  return rolling;
}

function summaryBudgetError(reason: string, details: Record<string, number | string>): RuntimeError {
  return new RuntimeError(
    'CONTEXT_BUDGET_EXCEEDED',
    `Summary request cannot fit the configured context budget (${reason})`,
    { reason, ...details },
  );
}

function boundText(text: string, maxTokens: number): BoundedText {
  if (text === '' || estimateTokens(text) <= maxTokens) {
    return { text, kept: text ? [[0, text.length]] : [], omitted: [] };
  }
  function selected(head: string, tail: string, marker: string): BoundedText {
    const end = text.length - tail.length;
    const kept: [number, number][] = [[0, head.length]];
    if (tail) kept.push([end, text.length]);
    return { text: head + marker + tail, kept, omitted: head.length < end ? [[head.length, end]] : [] };
  }
  const markerTokens = estimateTokens(SUMMARY_OMIT_MARKER);
  if (maxTokens <= markerTokens + 2) {
    throw summaryBudgetError('summary_input_budget', {
      maxInputTokens: maxTokens,
      summaryMarkerTokens: markerTokens,
    });
  }
  const budget = maxTokens - markerTokens;
  const headBudget = Math.max(1, Math.floor(budget * 0.6));
  const tailBudget = Math.max(0, budget - headBudget);
  const head = takePrefixByTokens(text, headBudget).head;
  const tail = tailBudget === 0 ? '' : takeSuffixByTokens(text, tailBudget);
  if (head.length + tail.length >= text.length) {
    return selected(takePrefixByTokens(text, maxTokens).head, '', '');
  }
  const bounded = `${head}${SUMMARY_OMIT_MARKER}${tail}`;
  if (estimateTokens(bounded) <= maxTokens) return selected(head, tail, SUMMARY_OMIT_MARKER);
  return selected(takePrefixByTokens(text, Math.max(1, maxTokens - markerTokens)).head, '', SUMMARY_OMIT_MARKER);
}

function takePrefixByTokens(text: string, maxTokens: number): { head: string; tail: string } {
  const chars = [...text];
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = chars.slice(0, mid).join('');
    if (estimateTokens(candidate) <= maxTokens) low = mid;
    else high = mid - 1;
  }
  return { head: chars.slice(0, low).join(''), tail: chars.slice(low).join('') };
}

function takeSuffixByTokens(text: string, maxTokens: number): string {
  const chars = [...text];
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = chars.slice(chars.length - mid).join('');
    if (estimateTokens(candidate) <= maxTokens) low = mid;
    else high = mid - 1;
  }
  return chars.slice(chars.length - low).join('');
}
