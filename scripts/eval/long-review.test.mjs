import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { expectedLongReview } from './audit-long-session.ts';
import { verifyLongReview } from './verify-long-review.mjs';

const labels = ['REF_001','REF_002','REF_003','REF_004','REF_005','REF_006','REF_007'];
const version = 'h_' + 'a'.repeat(32);
const privateText = '未公开的错误 REF_005';
const request = { instructions: 'REF_001', messages: [
  { role: 'user', content: 'REF_002' },
  { role: 'assistant', content: '', reasoning: 'REF_006', toolCalls: [{ argumentsJson: '{"path":"REF_003"}' }] },
  { role: 'tool', isError: true, content: privateText },
  { role: 'tool', isError: false, content: 'REF_004' },
] };

test('the independent control excludes error text, tracks sizes and retains visible arguments', () => {
  const observed = expectedLongReview(request, labels);
  assert.deepEqual(observed, { visible: labels.slice(0,4), unavailable: labels.slice(4),
    errors: [{ position: 2, chars: privateText.length, bytes: Buffer.byteLength(privateText) }] });
  assert(!JSON.stringify(observed).includes(privateText));
  const empty = structuredClone(request);
  empty.messages[2].content = '';
  assert.deepEqual(expectedLongReview(empty, labels).unavailable, []);
  const ordinary = structuredClone(request);
  ordinary.messages[2].isError = false;
  assert.deepEqual(expectedLongReview(ordinary, labels), { visible: labels.slice(0,5), unavailable: [], errors: [] });
});

function sample() {
  const report = { q: 2, seq: 18, origin: 'projection', visible: labels.slice(0,4), unavailable: labels.slice(4) };
  const hidden = { role: 'tool', error: true, call: 'h_' + 'b'.repeat(32),
    content: { version, state: 'not_captured', chars: privateText.length, bytes: Buffer.byteLength(privateText) } };
  const visible = { role: 'tool', error: false, content: { state: 'positions', chars: 7 } };
  const messages = [{ role: 'user' }, { role: 'assistant', content: { state: 'not_captured', chars: 0 } }, hidden, visible];
  const event = { traceSeq: 18, kind: 'model.requested', fields: { messages } };
  const published = new Set();
  function compare() {
    const failed = [];
    verifyLongReview((key, actual, expected = true) => {
      if (!isDeepStrictEqual(actual, expected)) failed.push({ key, actual, expected });
    }, report, expectedLongReview(request, labels), event, published);
    assert(!JSON.stringify(failed).includes(privateText));
    return failed.map(e => e.key);
  }
  return { report, hidden, visible, messages, published, compare };
}

test('a single extra unknown or a disclosed error fails the sealed comparison', () => {
  assert.deepEqual(sample().compare(), []);
  for (const edit of [
    f => f.report.unavailable.unshift('REF_004'),
    f => f.report.unavailable.pop(),
    f => f.report.visible.pop(),
    f => { f.hidden.content.publicText = privateText; },
    f => { f.hidden.content.detail = version; },
    f => { f.hidden.content.state = 'reviewed'; },
    f => { f.hidden.content.bytes--; },
    f => { f.hidden.error = false; },
    f => { f.visible.content.state = 'not_captured'; },
    f => f.messages.reverse(),
    f => f.published.add(version),
  ]) {
    const f = sample();
    edit(f);
    assert.ok(f.compare().length, String(edit));
  }
});
