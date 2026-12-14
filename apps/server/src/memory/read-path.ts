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
  if (stored === null || !hasSubstantiveSummary(stored.text)) return null;

  const bounded = truncateUtf8(stored.text.trim(), input.config.maxSummaryBytes);
  const text = renderTemplate(loadPrompt('read-path'), {
    memory_summary: bounded,
  });
  return {
    text,
    summaryHash: hashText(bounded),
    bytes: utf8Bytes(text),
    generatedAt: stored.generatedAt,
  };
}
