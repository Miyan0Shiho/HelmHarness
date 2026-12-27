import type { CompactionCheckpoint } from '../domain/compaction.js';
import type { HistoryMessage, ModelMessage, SystemMessage } from '../domain/messages.js';
import { quoteTranscript } from './summary-evidence.js';

export const SUMMARY_PREAMBLE =
  'Earlier conversation summary provided by HelmHarness. It replaces older turns in the model-visible history; the full transcript remains stored locally.';

/** The shrink check must include exactly the system envelope used on the next turn. */
export function summaryMessage(summary: string): SystemMessage {
  return { role: 'system', content: SUMMARY_PREAMBLE + '\n\n' + quoteTranscript(summary) };
}

/** Both planning and projection charge the same envelope for the prior summary. */
export function checkpointMessage(checkpoint: CompactionCheckpoint | null): SystemMessage | null {
  return checkpoint !== null && checkpoint.summary.trim() !== '' ? summaryMessage(checkpoint.summary) : null;
}

/**
 * The only place that turns durable history into provider-visible messages.
 * A checkpoint contributes one synthetic system message; the durable history
 * before its cut index is not sent, but is never deleted.
 */
export function buildModelMessages(
  history: readonly HistoryMessage[],
  checkpoint: CompactionCheckpoint | null,
  continuation: readonly ModelMessage[] = [],
): ModelMessage[] {
  const cut = checkpoint === null ? 0 : clampCut(checkpoint.cutIndex, history.length);
  const messages: ModelMessage[] = [];
  const envelope = checkpointMessage(checkpoint);
  if (envelope !== null) messages.push(envelope);
  messages.push(...continuation);
  for (let index = cut; index < history.length; index += 1) {
    const message = history[index];
    if (message !== undefined) messages.push(message);
  }
  return messages;
}

function clampCut(cut: number, length: number): number {
  if (!Number.isInteger(cut) || cut < 0 || cut > length) {
    throw new Error(`Compaction checkpoint cut index ${cut} is outside history length ${length}`);
  }
  return cut;
}
