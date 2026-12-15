import { hasSubstantiveSummary } from './phase2.ts';
import { loadPrompt, renderTemplate } from './prompts.ts';
import { truncateUtf8, utf8Bytes } from './redact.ts';
import { hashText, type MemoryStore } from './store.ts';
import type { MemoryConfig, MemoryScope } from './types.ts';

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
}): RenderedMemoryInjection | null {
  if (!input.config.enabled || !input.config.use) return null;
  if (!input.store.sessionFlags(input.sessionId).use) return null;
  const stored = input.store.summary(input.scope);
  const hasSummary = stored !== null && hasSubstantiveSummary(stored.text);
  const notes = input.store.activeNotesForScope(input.scope).filter(n => n.kind !== 'forget');
  if (!hasSummary && notes.length === 0) return null;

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
  const text = renderTemplate(loadPrompt('read-path'), {
    memory_summary: bounded,
  });
  const latestNoteAt = notes.reduce((acc, n) => Math.max(acc, n.createdAt), 0);
  return {
    text,
    summaryHash: hashText(bounded),
    bytes: utf8Bytes(text),
    generatedAt: Math.max(stored?.generatedAt ?? 0, latestNoteAt),
  };
}
