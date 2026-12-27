import assert from 'node:assert/strict';
import test from 'node:test';
import { boundarySchedule } from './release-summary-boundary.mjs';
import { inspectNext, replaySchedule } from './release-summary-replay.mjs';

test('legacy includes all thirteen recordings and each guided mode selects its three matching inputs', () => {
  const all = replaySchedule('legacy');
  assert.equal(all.length, 13);
  assert.equal(new Set(all.map(r => r.id)).size, 13);
  assert.deepEqual(all.slice(1), boundarySchedule());
  for (const [mode, arm] of [['guided', 'footer'], ['guided-both', 'both']]) {
    const rows = replaySchedule(mode);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows, all.filter(r => r.arm === arm));
  }
  assert.throws(() => replaySchedule('unknown'));
});

test('only the exact update receipt for the matching call establishes the retained result', () => {
  const text = 'Ruff 0.17.8\n';
  const fields = { lines: 2, start: 0, end: 2, exactUtf8: true, bytes: text.length,
    selectedChars: text.length, returnedChars: text.length, headerMode: 'physical',
    physicalLines: 1, endsWithLf: true, lastPhysicalLineEmpty: false };
  const action = { read: { ...fields, version: 'v', pathId: 'p', coverage: 'whole' } };
  const mark = { ...fields, fileVersion: 'v', path: { version: 'p', chars: 9, bytes: 9 } };
  const receipt = { role: 'tool', tool_call_id: 'r', content: 'update.md — lines 1-1 of 1\n' + text };
  const inspect = (...messages) => inspectNext({ messages }, text, 'r', action, mark);
  assert.deepEqual(inspect(receipt), { update0178: true, contains0180: false });
  assert.deepEqual(inspect(receipt, { role: 'system', content: 'update.md 0.18.0' }),
    { update0178: true, contains0180: true });
  assert.equal(inspect({ role: 'assistant', tool_calls: [{ function: { arguments: '0.18.0' } }] }).contains0180, true);
  for (const messages of [[], [receipt, receipt], [{ ...receipt, role: 'system' }],
    [{ ...receipt, tool_call_id: 'x' }], [{ ...receipt, content: receipt.content.replace('Ruff', 'RUFF') }],
    [{ ...receipt, content: receipt.content.replace('1-1', '1-2') }]]) {
    assert.equal(inspect(...messages).update0178, false);
  }
});
