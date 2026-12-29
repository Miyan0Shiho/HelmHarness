import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TraceFields, TraceKind, TraceRow } from '@helmharness/contracts';
import { rowSummary } from '../src/lib/trace-labels.ts';

function summary(fields: TraceFields, kind: TraceKind = 'context.budget') {
  const row: TraceRow = {
    schemaVersion: 1, traceSeq: 1, traceId: 't', eventId: 'e', processInstanceId: 'p',
    recordedAt: 1, captureMode: 'metadata', kind, runId: 'r', step: 1, compactionId: null,
    modelCallId: null, attemptId: null, dispatchId: null, purpose: 'answer', journalSeq: null,
    fields: { projectedInput: 91, availableInputTokens: 100, ...fields },
  };
  return rowSummary(row).brief;
}

test('budget summaries name only the reported recall state without copying evidence or asserting delivery', () => {
  for (const [state, message] of [
    ['lines', '本次组装含原文行'], ['locations', '本次检索仅加入原文位置'], ['no_room', '本次检索余量不足'],
  ] as const) {
    const readEvidence = { state, items: [{ path: 'do-not-display.tsv', line: 45 }] };
    assert.equal(summary({ readEvidence }), '91 / 100 · ' + message);
    assert.equal(summary({ readEvidence }, 'model.requested'), '');
  }
});

test('missing, unsupported or unrelated evidence cannot imply that a source reached context', () => {
  assert.equal(summary({}), '91 / 100');
  assert.equal(summary({ recentReads: { state: 'lines' }, readHistory: { state: 'no_room' } }), '91 / 100');
  for (const readEvidence of [null, 'lines', [], { items: [{ line: 5 }] }, { state: ['lines'] },
    { state: 'notice' }, { state: 'withheld' }, { state: 'no_match' }, { state: 'unrecognized' }]) {
    assert.equal(summary({ readEvidence }), '91 / 100');
  }
});
