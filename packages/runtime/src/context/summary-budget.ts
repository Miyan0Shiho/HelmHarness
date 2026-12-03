import type { CompactionConfig } from './compaction.js';
import { renderSummaryMessage } from './compaction.js';
import { RuntimeError } from '../domain/errors.js';
import type { HistoryMessage, ModelMessage } from '../domain/messages.js';
import { estimateMessagesTokens, estimateTokens } from '../internal/estimate.js';

const DEFAULT_MAX_SUMMARY_CHUNKS = 64;
const CONTINUATION_MARKER = '\n[... message continues in the next summary segment ...]\n';
const SUMMARY_OMIT_MARKER = '\n[... part of the earlier summary omitted to fit the context budget ...]\n';

export interface BoundedSummaryOptions {
  readonly prefix: readonly HistoryMessage[];
  readonly priorSummary: string | null;
  readonly config: CompactionConfig;
  /** contextWindow - reservedOutput - safetyMargin, measured with estimateTokens. */
  readonly maxInputTokens: number;
  readonly signal: AbortSignal;
  readonly summarize: (messages: readonly ModelMessage[]) => Promise<string>;
  readonly maxChunks?: number;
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

  const units = options.prefix.map((message) =>
    renderSummaryMessage(message, options.config.maxToolResultChars),
  );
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
    const rollingForRequest = boundText(rolling, rollingBudget);
    const continuation = pending !== '';
    const header = continuation
      ? `Existing summary (may be bounded):\n${rollingForRequest}\n\nConversation segment ${chunkIndex + 1} (continues a prior message):\n`
      : `Existing summary (may be bounded):\n${rollingForRequest}\n\nConversation segment ${chunkIndex + 1}:\n`;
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
        body += (body === '' ? '' : '\n\n') + pending;
        bodyTokens = estimateTokens(body);
        pending = '';
        continue;
      }

      const markerTokens = estimateTokens(CONTINUATION_MARKER);
      const splitBudget = remaining - markerTokens - separatorTokens;
      if (splitBudget <= 0) break;
      const split = takePrefixByTokens(pending, splitBudget);
      if (split.head === '') break;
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

    const content = header + body;
    const measured = instructionTokens + estimateMessagesTokens([{ role: 'user', content }]);
    if (measured > options.maxInputTokens) {
      throw summaryBudgetError('summary_input_budget', {
        maxInputTokens: options.maxInputTokens,
        measuredTokens: measured,
      });
    }

    if (options.signal.aborted) {
      throw new RuntimeError('INTERNAL', 'Summary cancelled');
    }
    const next = await options.summarize([{ role: 'user', content }]);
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

function boundText(text: string, maxTokens: number): string {
  if (text === '' || estimateTokens(text) <= maxTokens) return text;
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
    return takePrefixByTokens(text, maxTokens).head;
  }
  const bounded = `${head}${SUMMARY_OMIT_MARKER}${tail}`;
  if (estimateTokens(bounded) <= maxTokens) return bounded;
  return `${takePrefixByTokens(text, Math.max(1, maxTokens - markerTokens)).head}${SUMMARY_OMIT_MARKER}`;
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
