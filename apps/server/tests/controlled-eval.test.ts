import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ToolMessage } from '@helmharness/runtime';
import {
  callsMatch, carriedFact, comparisonsComplete, readAnswer, readFixture, readPlan, recoveryAnswer, reportedTokens,
} from '../../../scripts/eval/controlled-checks.ts';
import type { EvalComparisonResult } from '../../../scripts/eval/types.ts';

test('controlled usage totals require a report on every answer, including measured zero', () => {
  for (const [modelCalls, providerReportedCalls, providerTotalTokens, expected] of [
    [0, 0, 0, null], [2, 0, 0, null], [2, 1, 30, null], [2, 2, 30, 30], [1, 1, 0, 0],
  ] as const) {
    assert.equal(reportedTokens({ modelCalls, providerReportedCalls, providerTotalTokens }), expected);
  }
});

test('a unique fact must come from the expected side of a compaction cut', () => {
  const original = { role: 'user', content: 'KEY=42' } as const;
  const summary = { role: 'system', content: 'Summary: KEY=42' } as const;
  assert.ok(carriedFact([original], 'KEY=42', false));
  assert.ok(carriedFact([summary], 'KEY=42', true));
  assert.ok(!carriedFact([original], 'KEY=42', true));
  assert.ok(!carriedFact([summary, original], 'KEY=42', true));
  assert.ok(!carriedFact([summary], 'KEY=42', false));
  assert.ok(!carriedFact([{ ...summary, content: 'lost' }], 'KEY=42', true));
  assert.ok(!carriedFact([{ ...summary, content: 'KEY=420' }], 'KEY=42', true));
});

test('a failed read, wrong filtering or leaked file body invalidates a Code Mode result', () => {
  const direct = readPlan('direct_batch').proposals.map(({ id }, i): ToolMessage => ({
    role: 'tool', toolCallId: id, isError: false,
    content: 'mod-' + (i + 1) + '.ts — lines 1-12 of 12\n' + readFixture(i + 1),
  }));
  const filtered: ToolMessage = { role: 'tool', toolCallId: 'cm-1', content: '["mod-5.ts"]', isError: false };
  const result = 'Found TODO in mod-5.ts';
  assert.equal(readAnswer('code_mode_batch', [filtered]), result);
  assert.equal(readAnswer('direct_batch', direct), result);
  assert.equal(readAnswer('direct_batch', direct.slice(1)), null);
  assert.equal(readAnswer('direct_batch', direct.map((t, i) => i === 2 ? { ...t, isError: true } : t)), null);
  assert.equal(readAnswer('code_mode_batch', [{ ...filtered, content: '["mod-5.ts","mod-7.ts"]' }]), null);
  assert.equal(readAnswer('code_mode_batch', [{ ...filtered, isError: true }]), null);
  assert.equal(readAnswer('code_mode_batch', [{ ...filtered, structuredContent: { leak: readFixture(2) } }]), null);
  assert.equal(readAnswer('code_mode_batch', [filtered, ...direct]), null);
  const single = { ...filtered, content: 'true', toolCallId: 'cms-1' };
  assert.equal(readAnswer('code_mode_small', [single]), 'Has TODO: true');
  assert.equal(readAnswer('code_mode_small', [{ ...single, content: 'false' }]), null);
  assert.equal(readAnswer('direct_small', [{ ...direct[4]!, toolCallId: 'ds-1' }]), 'Has TODO: true');
});

test('comparison count alone cannot conceal a missing, failed or inconclusive arm', () => {
  const arm = { label: 'sample', succeeded: true, modelCalls: 1, toolCalls: 0, estimatedInputTokens: 10,
    extraAuxiliaryCalls: 0, durationMs: 1, notes: '' };
  const items = ['memory_on_vs_off', 'compaction_vs_uncompacted', 'code_mode_vs_direct_batch', 'code_mode_vs_direct_single_file']
    .map((id, i): EvalComparisonResult => ({
      id, title: '', hypothesis: '', baseline: { ...arm, succeeded: i !== 0 }, treatment: arm,
      delta: { estimatedInputTokens: 0, modelCalls: 0, extraAuxiliaryCalls: 0 }, verdict: 'mixed_tradeoff', takeaway: '',
    }));
  assert.ok(comparisonsComplete(items));
  assert.ok(!comparisonsComplete(items.slice(1)));
  for (const invalid of [items[1]!, { ...items[0]!, baseline: arm },
    { ...items[0]!, verdict: 'inconclusive' as const }, { ...items[0]!, treatment: { ...arm, succeeded: false } }]) {
    assert.ok(!comparisonsComplete([invalid, ...items.slice(1)]));
  }
});

test('a recovery reply requires the failed read and actual content of the second read in order', () => {
  const first: ToolMessage = { role: 'tool', toolCallId: 'r-fail', isError: true, content: 'missing' };
  const second: ToolMessage = {
    role: 'tool', toolCallId: 'r-ok', isError: false, content: 'notes.txt — lines 1-1 of 1\nok-recovery\n',
  };
  assert.equal(recoveryAnswer([first, second]), 'Recovered after missing file error: ok-recovery');
  for (const bad of [[second], [first], [second, first], [first, second, second],
    [first, { ...second, isError: true }], [first, { ...second, content: 'ok-recovery\nwrong body' }],
    [{ ...first, isError: false }, second], [first, { ...second, toolCallId: 'r-fail' }]]) {
    assert.equal(recoveryAnswer(bad), null);
  }
});

test('an interrupted run, inferred retry or wrong parent cannot satisfy the controlled tool sequence', () => {
  const expected = [{ id: 'r-fail', name: 'read_file', execution: 'execution_error' }, { id: 'r-ok', name: 'read_file' }] as const;
  const second = {
    toolCallId: 'r-ok', toolName: 'read_file', parentToolCallId: null, approvalId: null, approvalDecision: null,
    isError: false, execution: 'returned', executionMs: 0, isRetry: false, retryOfToolCallId: null,
  } as const;
  const first = { ...second, toolCallId: 'r-fail', isError: true, execution: 'execution_error' } as const;
  const run = { status: 'completed', tools: [first, second] } as const;
  assert.ok(callsMatch([run], expected));
  assert.ok(!callsMatch([run, run], expected));
  assert.ok(!callsMatch([{ ...run, status: 'interrupted' }], expected));
  assert.ok(!callsMatch([{ ...run, tools: [second, first] }], expected));
  for (const change of [
    { isRetry: true }, { retryOfToolCallId: 'r-fail' }, { parentToolCallId: 'parent' }, { approvalId: 'old' },
    { executionMs: null }, { toolName: 'other' }, { execution: 'unknown' }, { isError: true },
  ] as const) {
    assert.ok(!callsMatch([{ ...run, tools: [first, { ...second, ...change }] }], expected));
  }
});
