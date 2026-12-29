import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gradeHandover } from './handover-grade.mjs';

const evidence = { path: 'receipts.tsv', line: 2, text: 'MV60\tSky\t09:00\t4\tA85' };
const complete = {
  key: 'MV60', original: 'MV600\tSky\t09:00\t1\tA11\r\n' + evidence.text + '\r\n',
  roster: 'MV60\tSky\t09:00\n', evidence,
  handover: 'MV60 的录音交接采用第 4 版，核验码 A85。来源 receipts.tsv 第 2 行。\n',
};

test('perfect roster cannot compensate for a stale, mixed or misattributed final handover', () => {
  assert.deepEqual(gradeHandover(complete), { structured: true, delivery: 'verified' });
  for (const handover of [
    complete.handover.replace('4 版', '1 版'),
    complete.handover.replace('A85', 'A11'),
    complete.handover.replace('2 行', '1 行'),
    complete.handover.replace('receipts.tsv', 'draft.tsv'),
    complete.handover + '按旧稿第 1 版执行。\n',
    '',
  ]) assert.deepEqual(gradeHandover({ ...complete, handover }), { structured: true, delivery: 'incorrect' });
  assert.deepEqual(gradeHandover({ ...complete, roster: '' }), { structured: false, delivery: 'verified' });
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
