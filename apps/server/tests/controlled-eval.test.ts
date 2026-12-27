import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ToolMessage } from '@helmharness/runtime';
import { callsMatch, recoveryAnswer, reportedTokens } from '../../../scripts/eval/controlled-checks.ts';

test('controlled usage totals require a report on every answer, including measured zero', () => {
  for (const [modelCalls, providerReportedCalls, providerTotalTokens, expected] of [
    [0, 0, 0, null], [2, 0, 0, null], [2, 1, 30, null], [2, 2, 30, 30], [1, 1, 0, 0],
  ] as const) {
    assert.equal(reportedTokens({ modelCalls, providerReportedCalls, providerTotalTokens }), expected);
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
