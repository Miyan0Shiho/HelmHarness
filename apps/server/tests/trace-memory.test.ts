import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MEMORY_BACKGROUND, noteMemory, providerMemoryModel } from '../src/memory/model.ts';
import { TraceStore } from '../src/observability/trace-store.ts';
import { MemoryError } from '../src/memory/types.ts';
import type { FinishReason } from '@helmharness/runtime';

test('memory extraction and consolidation are disjoint and incomplete text cannot become a memory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-memory-trace-'));
  const store = new TraceStore(dir);
  const source = { sessionId: 'private-source' };
  store.record(source, 'session.opened', () => ({}));
  let finishReason: FinishReason = 'length';
  const model = providerMemoryModel({
    id: 'fake',
    async *stream() {
      yield { type: 'turn', message: { role: 'assistant', content: 'private-memo', reasoning: '',
        finishReason, toolCalls: [] }, usage: { promptTokens: 20, completionTokens: 6, totalTokens: 26 } };
    },
  }, 'fake', store);
  const request = { system: 'private-instructions', user: 'private-rollout', signal: new AbortController().signal };
  try {
    const diagnostic = { phase: 'extract' as const, sources: [source.sessionId], operationId: randomUUID() };
    await assert.rejects(model.complete({ ...request, diagnostic }),
      error => error instanceof MemoryError && error.code === 'MODEL_INCOMPLETE');
    noteMemory(model, diagnostic, 'failed');
    finishReason = 'stop';
    const other = { phase: 'consolidate' as const, sources: [source.sessionId, 'private-other'], operationId: randomUUID() };
    assert.equal(await model.complete({ ...request, diagnostic: other }), 'private-memo');
    noteMemory(model, other, 'stored');
    const extraction = store.export(source, 0);
    const background = store.export({ sessionId: MEMORY_BACKGROUND }, 0, true);
    for (const ledger of [extraction, background]) {
      assert.equal(ledger.overview.overall.modelCalls, 1);
      assert.equal(ledger.overview.purposes.memory.totalTokens, 26);
      assert.equal(ledger.overview.purposes.answer.totalTokens, 0);
      assert.ok(ledger.events.every(r => r.runId === null));
      assert.ok(!JSON.stringify(ledger).includes('private-'));
    }
    assert.equal(extraction.overview.overall.nonStopFinishes, 1);
    assert.equal(extraction.events.at(-1)?.fields['outcome'], 'failed');
    assert.equal(background.manifest.scope, 'memory');
    assert.equal(background.events.at(-1)?.fields['outcome'], 'stored');
    assert.equal((background.events.at(-1)?.fields['sources'] as unknown[]).length, 2);
  } finally {
    store.close();
    rmSync(dir, { force: true, recursive: true, maxRetries: 3 });
  }
});
