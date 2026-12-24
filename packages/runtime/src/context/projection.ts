import type { CompactionCheckpoint } from '../domain/compaction.js';
import type { HistoryMessage, ModelMessage, SystemMessage } from '../domain/messages.js';
import { quoteTranscript } from './summary-evidence.js';

export const SUMMARY_PREAMBLE =
  'Earlier conversation summary provided by HelmHarness. It replaces older turns in the model-visible history; the full transcript remains stored locally.';

/**
 * The only place that turns durable history into provider-visible messages.
 * A checkpoint contributes one synthetic system message; the durable history
 * before its cut index is not sent, but is never deleted.
 */
export function buildModelMessages(
  history: readonly HistoryMessage[],
  checkpoint: CompactionCheckpoint | null,
): ModelMessage[] {
  const cut = checkpoint === null ? 0 : clampCut(checkpoint.cutIndex, history.length);
  const messages: ModelMessage[] = [];
  if (checkpoint !== null && checkpoint.summary.trim() !== '') {
    const system: SystemMessage = {
      role: 'system',
      content: `${SUMMARY_PREAMBLE}\n\n${quoteTranscript(checkpoint.summary)}`,
    };
    messages.push(system);
  }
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
