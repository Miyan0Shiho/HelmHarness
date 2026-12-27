import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digest, sameInput } from './review-session.mjs';
import { headerDecision, headerSchedule } from './release-header-pairs.mjs';

const csv = 'name\n' + 'x\n'.repeat(26);
const header = 'watch.csv — lines 1-28 of 28\n';
function input(content = 'snapshot\n' + header + csv + '\ngate.json — lines 1-11 of 11\n') {
  const instructions = 'describe the state', model = 'deepseek-flash';
  const request = { model, instructions, messages: [{ role: 'user', content }], tools: [] };
  const body = { model, thinking: { type: 'enabled' }, reasoning_effort: 'low', max_tokens: 8192,
    messages: [{ role: 'system', content: instructions }, ...structuredClone(request.messages)] };
  const raw = JSON.stringify(body);
  const meta = { system: digest(instructions), tools: digest('[]'), fingerprint: sameInput(raw),
    bytes: Buffer.byteLength(raw), q: 19, purpose: 'summary', phase: 2, study: 'ruff-pressure', cap: 8192 };
  return { meta, request, body };
}

test('six balanced pairs differ only in two ASCII digits and the input fingerprint', () => {
  const list = headerSchedule();
  assert.equal(list.length, 12);
  assert.equal(new Set(list.map(v => v.id)).size, 12);
  for (let i = 1; i <= 6; i++) {
    const group = list.filter(e => e.repeat === i);
    assert.deepEqual(group.map(g => g.arm), i % 2 ? ['positions', 'physical'] : ['physical', 'positions']);
  }
  const source = input();
  const old = headerDecision(source, 'positions', csv), now = headerDecision(source, 'physical', csv);
  assert.deepEqual(old, input());
  assert.deepEqual(source, old);
  assert.deepEqual(now, input(old.request.messages[0].content.replace(header, 'watch.csv — lines 1-27 of 27\n')));
  const bytes = x => Buffer.from(JSON.stringify(x.body));
  const a = bytes(old), b = bytes(now);
  assert.equal(a.length, b.length);
  assert.deepEqual([...a].flatMap((v, i) => v === b[i] ? [] : [[v, b[i]]]), [[56, 55], [56, 55]]);
});

test('refuse ambiguous, partial or changed transcripts and ineligible requests', () => {
  for (const x of [header + csv, header + csv + '\n' + header, header + 'z' + csv + '\n', csv, '']) {
    assert.throws(() => headerDecision(input(x), 'physical', csv));
  }
  for (const x of [csv.slice(0, -1), csv + '\n', csv.replace('x', ''), csv.replaceAll('\n', '\r\n')]) {
    assert.throws(() => headerDecision(input(header + x + '\n'), 'physical', x));
  }
  assert.throws(() => headerDecision(input(), 'other', csv));
  for (const change of [
    v => v.request.tools.push({ name: 'write_file' }), v => v.meta.q++, v => v.meta.bytes--,
    v => v.body.messages[1].content += 'x', v => v.request.messages[0].content += 'x',
    v => v.meta.purpose = 'answer', v => v.request.instructions = 'different',
  ]) {
    const v = input();
    change(v);
    assert.throws(() => headerDecision(v, 'positions', csv));
  }
});
