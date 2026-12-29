import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { gradeHandover } from './handover-grade.mjs';

const evidence = { path: 'receipts.tsv', line: 2, text: 'MV60\tSky\t09:00\t4\tA85' };
const original = 'MV600\tSky\t09:00\t1\tA11\r\n' + evidence.text + '\r\n';
const signed = { path: evidence.path, status: 'ready', sha256: createHash('sha256').update(original).digest('hex') };
const snapshot = { enabled: true, sessionId: 'source', revision: 'one', sources: [signed] };
const complete = {
  key: 'MV60', original, proposal: snapshot, latest: snapshot, disk: Buffer.from(original),
  roster: 'MV60\tSky\t09:00\n', evidence,
  handover: 'MV60 的录音交接采用第 4 版，核验码 A85。来源 receipts.tsv 第 2 行。\n',
};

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
