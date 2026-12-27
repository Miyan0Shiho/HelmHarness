import { randomUUID } from 'node:crypto';
import { observe, observeModel, type DiagnosticPort, type Provider } from '@helmharness/runtime';
import { MemoryError, type MemoryModel, type MemoryModelRequest, type Phase2Status } from './types.ts';

type MemoryIdentity = NonNullable<MemoryModelRequest['diagnostic']>;
// Exceeds the user session id limit so no user session can claim the shared ledger.
export const MEMORY_BACKGROUND = '@memory/consolidation'.padEnd(257, '.');

function identity(meta: MemoryIdentity) {
  return {
    sessionId: meta.phase === 'extract' ? meta.sources[0] ?? MEMORY_BACKGROUND : MEMORY_BACKGROUND,
    purpose: 'memory' as const, modelCallId: meta.operationId, sources: meta.sources,
  };
}

export type MemoryCause = 'provider' | 'incomplete' | 'invalid_shape' | 'empty' | 'storage' | 'not_committed'
  | 'inputs_changed' | 'ownership_lost' | 'cleared' | 'stored';
export function memoryCause(error: unknown, stage: MemoryCause): MemoryCause {
  return error instanceof MemoryError && error.code === 'MODEL_INCOMPLETE' ? 'incomplete' : stage;
}

interface MemoryResult {
  readonly cause: MemoryCause;
  readonly notes?: readonly string[];
  readonly report?: Phase2Status;
  readonly previous?: boolean;
  readonly removed?: number;
  readonly changed?: number;
  readonly inputsCurrent?: boolean;
  readonly localOnly?: boolean;
}

/** Phase two shares a background ledger. Never attribute it to the last active run. */
export function noteMemory(
  model: MemoryModel, meta: MemoryIdentity, outcome: 'stored' | 'skipped' | 'failed', result?: MemoryResult,
): void {
  const { sources, ...scope } = identity(meta);
  observe(model.diagnostics, result?.localOnly ? { sessionId: scope.sessionId, purpose: scope.purpose } : scope, 'memory.updated', (e) => ({
    phase: meta.phase, outcome, sources: sources.map((id) => e.ref(id)),
    ...(result ? { cause: result.cause, report: result.report ?? null, inputsCurrent: result.inputsCurrent ?? null,
      previous: result.previous ?? null, removed: result.removed ?? null, changed: result.changed ?? null,
      localOnly: result.localOnly ?? false, notes: (result.notes ?? []).slice(0, 512).map(id => e.ref(id)),
      noteCount: result.notes?.length ?? 0 } : {}),
  }));
}

/** Auxiliary completions do not create user turns, history or approvals. */
export function providerMemoryModel(provider: Provider, model: string, diagnostics?: DiagnosticPort): MemoryModel {
  return {
    ...(diagnostics ? { diagnostics } : {}),
    async complete(request: MemoryModelRequest): Promise<string> {
      let text: string | null = null;
      let turns = 0;
      const scope = identity(request.diagnostic ?? { phase: 'consolidate', operationId: randomUUID(), sources: [] });
      for await (const event of observeModel(diagnostics, scope, provider, {
        model, instructions: request.system, messages: [{ role: 'user', content: request.user }], tools: [],
      }, request.signal)) {
        if (turns > 0) throw new MemoryError('MODEL_INCOMPLETE', 'Memory received output after a final message.');
        if (event.type !== 'turn') continue;
        turns += 1;
        if (event.message.finishReason === 'stop' && event.message.toolCalls.length === 0) text = event.message.content;
      }
      if (request.signal.aborted) throw new MemoryError('ABORTED', 'Memory model call was cancelled.');
      if (turns === 0) throw new MemoryError('MODEL_NO_TURN', 'The provider ended without a final message.');
      if (text === null) throw new MemoryError('MODEL_INCOMPLETE', 'Memory requires one complete tool-free answer.');
      return text;
    },
  };
}
