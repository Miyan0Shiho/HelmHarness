import type { HistoryMessage } from '../domain/messages.js';
import { estimateMessagesTokens } from '../internal/estimate.js';
import type { SourceText } from './read-index.js';

export interface RecentReads {
  readonly state: 'carried' | 'no_room' | 'ineligible';
  /** End-exclusive positions in the unmodified durable journal. */
  readonly start: number;
  readonly end: number;
  readonly tokens: number;
  readonly allowance: number;
  readonly room: number;
}

/**
 * On the first answer following an automatic cut, a closed group of successful
 * plain-text reads may have gone directly to the summarizer. Offer it once at
 * its original trust level. Never split the group or fabricate new tool IDs.
 * This path reads no filesystem, checkpoint text or diagnostic store.
 */
export function recentReads(history: readonly HistoryMessage[], requestStart: number, cut: number,
  room: number, currentSources?: () => readonly SourceText[]): RecentReads {
  const skip: RecentReads = { state: 'ineligible', start: cut, end: cut, tokens: 0, allowance: 0, room };
  if (cut !== history.length || !Number.isSafeInteger(requestStart) || requestStart < 0
    || history[requestStart]?.role !== 'user' || !Number.isSafeInteger(room)) return skip;
  let start = cut - 1;
  while (start > requestStart && history[start]?.role === 'tool' && cut - start <= 32) start--;
  const proposal = history[start];
  if (start <= requestStart || proposal?.role !== 'assistant' || proposal.finishReason !== 'tool_calls'
    || !proposal.toolCalls.length || proposal.toolCalls.length !== cut - start - 1 || proposal.toolCalls.length > 32) return skip;
  const pending = new Set<string>();
  for (const c of proposal.toolCalls) {
    if (c.name !== 'read_file' || !c.id || pending.has(c.id)) return skip;
    pending.add(c.id);
  }
  for (let n = start + 1; n < cut; n++) {
    const result = history[n];
    if (result?.role !== 'tool' || result.isError !== false || !pending.delete(result.toolCallId)
      || result.contentBlocks?.length || result.structuredContent !== undefined) return skip;
  }
  const tokens = estimateMessagesTokens(history.slice(start, cut), { includeAllReasoning: true });
  // Leave additional headroom for ASCII-heavy files. A heuristic cannot
  // guarantee the provider count. Never relax the existing input budget.
  const allowance = Math.max(128, Math.ceil(tokens / 5));
  const state = tokens + allowance <= room ? 'carried' : 'no_room';
  if (state === 'carried' && currentSources) {
    // A whole receipt is at least as sensitive as a recovered excerpt. Every
    // member must still be authorized for the exact version and position.
    const positions = new Set(currentSources()
      .filter(source => source.proposal === start).map(source => source.position));
    for (let n = start + 1; n < cut; n++) if (!positions.has(n)) return skip;
  }
  return { state, start, end: cut, tokens, allowance, room };
}
