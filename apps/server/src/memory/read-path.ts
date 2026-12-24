import type { InstructionPart } from '@helmharness/runtime';
import { hasSubstantiveSummary } from './phase2.ts';
import { loadPrompt, renderTemplate } from './prompts.ts';
import { truncateUtf8, utf8Bytes } from './redact.ts';
import { hashText, type MemoryStore, type StoredSummary } from './store.ts';
import type { MemoryConfig, MemoryScope } from './types.ts';

export type MemorySelection = NonNullable<InstructionPart['memory']>;

export function summaryState(store: MemoryStore, stored: StoredSummary | null) {
  return !stored ? 'absent' : stored.inputSignature.startsWith('stale:') ? 'stale'
    : !hasSubstantiveSummary(stored.text) ? 'empty'
    : store.missingSummarySource(stored.scope) ? 'source_missing' : 'current';
}

export interface RenderedMemoryInjection {
  readonly text: string;
  readonly summaryHash: string;
  readonly bytes: number;
  readonly generatedAt: number;
}

/**
 * Build the read-path developer instruction section injected via
 * `InstructionSource.load(...)`. Never mutates conversation history and never
 * grants execution permissions.
 */
export function buildMemoryInjection(input: {
  readonly store: MemoryStore;
  readonly config: MemoryConfig;
  readonly sessionId: string;
  readonly scope: MemoryScope;
  readonly onSelection?: (selection: MemorySelection) => void;
}): RenderedMemoryInjection | null {
  const report = (state: MemorySelection['state'], summarySelected = false, activeNotes = 0, combined = '', bounded = '') => {
    try {
      input.onSelection?.({ state, summarySelected, activeNotes, selectedNotes: Math.min(activeNotes, 20),
        clipped: combined !== bounded, originalBytes: utf8Bytes(combined), boundedBytes: utf8Bytes(bounded) });
    } catch { /* A diagnostic listener cannot affect injection. */ }
  };
  if (!input.config.enabled || !input.config.use) { report('disabled'); return null; }
  if (!input.store.sessionFlags(input.sessionId).use) { report('session_disabled'); return null; }
  const stored = input.store.summary(input.scope);
  const state = summaryState(input.store, stored);
  const hasSummary = state === 'current';
  const notes = input.store.activeNotesForScope(input.scope).filter(n => n.kind !== 'forget');
  if (!hasSummary && notes.length === 0) { report(state); return null; }

  const sections: string[] = [];
  if (hasSummary && stored !== null) {
    sections.push(stored.text.trim());
  }
  if (notes.length > 0) {
    const noteLines = notes.slice(-20).map(n =>
      `- [${n.kind}${n.projectScope === 'global' ? '/global' : ''}] ${n.text}`,
    );
    sections.push('## Active User Memory Notes\n' + noteLines.join('\n'));
  }

  const combined = sections.join('\n\n');
  const bounded = truncateUtf8(combined, input.config.maxSummaryBytes);
  report(state, hasSummary, notes.length, combined, bounded);
  const text = renderTemplate(loadPrompt('read-path'), {
    memory_summary: bounded,
  });
  const latestNoteAt = notes.reduce((acc, n) => Math.max(acc, n.createdAt), 0);
  return {
    text,
    summaryHash: hashText(bounded),
    bytes: utf8Bytes(text),
    generatedAt: Math.max(hasSummary ? stored?.generatedAt ?? 0 : 0, latestNoteAt),
  };
}
