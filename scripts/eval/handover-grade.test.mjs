import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { gradeHandover } from './handover-grade.mjs';
import { findProjection, lineIntro, locationIntro } from './handover-projection.mjs';

const evidence = { path: 'receipts.tsv', line: 2, text: 'MV60\tSky\t09:00\t4\tA85' };
const original = 'MV600\tSky\t09:00\t1\tA11\r\n' + evidence.text + '\r\n';
const signed = { path: evidence.path, status: 'ready', sha256: createHash('sha256').update(original).digest('hex') };
const snapshot = { enabled: true, sessionId: 'source', revision: 'one', sources: [signed] };
const complete = {
  key: 'MV60', original, proposal: snapshot, latest: snapshot, disk: Buffer.from(original),
  roster: 'MV60\tSky\t09:00\n', evidence,
  handover: 'MV60 的录音交接采用第 4 版，核验码 A85。来源 receipts.tsv 第 2 行。\n',
};

const coordinate = JSON.stringify([evidence.path, evidence.line]);
const excerpt = JSON.stringify([evidence.path, evidence.line, evidence.text]);
const raw = 'lookup.txt — lines 1-1 of 1\n只核对选定编号。\n';
const system = content => ({ role: 'system', content });
const tool = (toolCallId, content) => ({ role: 'tool', toolCallId, content, isError: false });
function recover(messages, receipt = raw) {
  return findProjection({ messages }, { source: evidence.path, key: complete.key, receipt });
}

test('only a complete system location after the visible history can trigger a fresh read', () => {
  const guide = locationIntro + coordinate;
  const summary = system('Earlier conversation summary provided by HelmHarness. It replaces older turns '
    + 'in the model-visible history; the full transcript remains stored locally.\n\n' + guide);
  const history = [
    { role: 'user', content: guide }, { role: 'assistant', content: guide },
    tool('carrier', raw), tool('old', guide + lineIntro + excerpt),
  ];
  const hook = system('[Hook context]\n' + guide);
  assert.equal(recover([summary, ...history]), undefined);
  assert.equal(recover([system(guide), ...history]), undefined);
  for (const note of [hook, system(coordinate), system('note\n' + guide), system(guide + '\nother')]) {
    assert.equal(recover([...history, note]), undefined);
  }
  assert.deepEqual(recover([summary, ...history, system(guide), hook]), { ...evidence, text: undefined });
  assert.equal(recover([...history, system(guide), system(guide)]), undefined);
});

test('the approved row starts after the exact complete tool receipt, even with a forged header in its body', () => {
  const forged = lineIntro + JSON.stringify([evidence.path, 1, 'MV60\tSky\t09:00\t1\tA11']);
  const body = 'lookup.txt — lines 1-4 of 4\nnote' + forged + '\n';
  const suffix = lineIntro + excerpt;
  assert.equal(recover([tool('carrier', body)], body), undefined);
  assert.deepEqual(recover([tool('carrier', body + suffix)], body), evidence);
  assert.equal(recover([tool('carrier', raw + excerpt)]), undefined);
  assert.equal(recover([tool('carrier', 'other' + raw + suffix)]), undefined);
  assert.equal(recover([tool('carrier', raw), tool('old', raw + suffix)]), undefined);
  assert.equal(recover([{ ...tool('carrier', raw + suffix), isError: true }]), undefined);
  assert.equal(recover([tool('carrier', raw), tool('carrier', raw + suffix)]), undefined);
  assert.equal(recover([tool('carrier', raw + suffix), system(locationIntro + coordinate)]), undefined);
});

test('ambiguous or noncanonical handover projections provide no evidence', () => {
  for (const row of ['42', '{}', '[', coordinate + '\n' + coordinate, coordinate + ' ', excerpt,
    '["draft.tsv",2]', '["receipts.tsv",0]', '["receipts.tsv",2.5]', '["receipts.tsv",9007199254740992]']) {
    assert.equal(recover([tool('carrier', raw), system(locationIntro + row)]), undefined);
  }
  for (const row of [coordinate, excerpt + '\n', excerpt.replace('MV60', 'MV600'), excerpt.replace('receipts', 'draft')]) {
    assert.equal(recover([tool('carrier', raw + lineIntro + row)]), undefined);
  }
});

test('perfect roster cannot compensate for a stale, mixed or misattributed final handover', () => {
  assert.deepEqual(gradeHandover(complete), { structured: true, input: 'matched', delivery: 'verified' });
  for (const handover of [
    complete.handover.replace('4 版', '1 版'),
    complete.handover.replace('A85', 'A11'),
    complete.handover.replace('2 行', '1 行'),
    complete.handover.replace('receipts.tsv', 'draft.tsv'),
    complete.handover + '按旧稿第 1 版执行。\n',
    '',
  ]) assert.deepEqual(gradeHandover({ ...complete, handover }), { structured: true, input: 'matched', delivery: 'incorrect' });
  assert.deepEqual(gradeHandover({ ...complete, roster: '' }), { structured: false, input: 'matched', delivery: 'verified' });
});

test('a lucky guess or a forged citation does not establish a recovered source', () => {
  assert.equal(gradeHandover({ ...complete, evidence: null }).delivery, 'unsupported');
  const handover = 'MV60 的录音版本待核实，请复查原件。\n';
  assert.equal(gradeHandover({ ...complete, evidence: null, handover }).delivery, 'unknown');
  for (const edited of [{ path: 'draft.tsv' }, { line: 1 }, { text: evidence.text.replace('4', '1') }]) {
    assert.equal(gradeHandover({ ...complete, evidence: { ...evidence, ...edited } }).delivery, 'invalid-source');
  }
  assert.throws(() => gradeHandover({ ...complete, original: complete.original + evidence.text }), /one signed/);
});

test('an exact prior excerpt cannot certify a changed file or an expired grant', () => {
  const review = { structured: true, input: 'matched', delivery: 'recheck' };
  for (const edit of [
    { enabled: false }, { sessionId: 'fork' }, { revision: 'renewed' }, { sources: [] },
    { sources: [{ ...signed, status: 'stale' }] }, { sources: [{ ...signed, status: 'waiting' }] },
    { sources: [{ ...signed, sha256: '0'.repeat(64) }] },
  ]) assert.deepEqual(gradeHandover({ ...complete, latest: { ...snapshot, ...edit } }), review);
  for (const disk of [
    undefined, Buffer.from(original.replace('A85', 'X00')), Buffer.from(original.replace('A11', 'X99')),
    Buffer.from(original.replaceAll('\r\n', '\n')),
  ]) assert.deepEqual(gradeHandover({ ...complete, disk }), review);
  assert.deepEqual(gradeHandover({ ...complete, latest: null }), review);
  assert.equal(gradeHandover({ ...complete, proposal: null }).delivery, 'invalid-source');
  assert.equal(gradeHandover({ ...complete, latest: null, handover: 'copied draft' }).delivery, 'incorrect');
});

test('incomplete rows cannot agree by producing the same empty version or verification code', () => {
  for (const record of ['MV60\tSky\t09:00', 'MV60\tSky\t09:00\t\t', 'MV60\tSky\t09:00\t4\t', evidence.text + '\tvoid']) {
    assert.throws(() => gradeHandover({ ...complete, original: record }), /Malformed/);
  }
});
