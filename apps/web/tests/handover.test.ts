import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { compareHandover, isHandoverColumnPair, isHandoverKey } from '../src/lib/handover.ts';

test('the signed version need not be the larger number or the last occurrence', () => {
  const a = '概览\r\nRV35\t录音\t2026\t4\t23K\r\nRV350\t录音\t2026\t1\t22A';
  const b = '交接RV35的录音采用第 1 版，来源第 2 行。';
  assert.equal(compareHandover(a, b, 'RV35').status, 'unknown');
  const diff = compareHandover(a, b, 'RV35', 4);
  assert.equal(diff.status, 'different');
  assert.deepEqual(diff.source, [{ number: 2, text: a.split('\r\n')[1], versions: ['4'] }]);
  assert.deepEqual(diff.target[0]?.versions, ['1']);
  assert.equal(compareHandover('RV35 v1', 'RV35 version 4.', 'RV35').status, 'different');
  assert.equal(compareHandover('RV35 版本号：4.2', 'RV35 rev 4.2', 'RV35').status, 'same');
});

test('ambiguous or absent labels and inconsistent rows cannot produce agreement', () => {
  assert.equal(compareHandover('V35 待核实', 'V35 无记录', 'V35').status, 'unknown');
  assert.equal(compareHandover('V35 版本 7', 'V35 v6', 'V35').status, 'different');
  for (const text of ['RV35 v1 / v2', 'RV35 v1\nRV35 v2', 'RV35 待核实', 'RV35 v1-rc1',
    'RV35 v1.2.3.4.5', 'RV35 v1\nRV35 无版本', 'RV35 version 123456789', 'missing']) {
    assert.equal(compareHandover('RV35 v1', text, 'RV35').status, 'unknown', text);
  }
});

test('exact keys include punctuation and exclude prefixes and neighboring IDs', () => {
  const text = 'RV350 RV35.1 X-RV35 project/RV35 RV35_2 1RV35 rv35 v2\n请核对RV35的版本：2';
  const group = compareHandover('RV35第2版', text, 'RV35');
  assert.equal(group.status, 'same');
  assert.deepEqual(group.target.map(row => row.number), [2]);
  assert.equal(compareHandover('p/RV35 v1', '看p/RV35第 2 版', 'p/RV35').status, 'different');
  for (const bad of [' ', 'a\n', 'x.*', 'A'.repeat(65), 'X+', 'a//x']) assert.equal(isHandoverKey(bad), false);
});

test('a version beside another ID, inside an ID or path, or in a range is inconclusive', () => {
  for (const text of ['RV35 待确认，NX99 第4版', 'RV35 待确认，NX99 第1版', 'RV35 保存在 reports/v4',
    'RV35 v4/5 之间待确认', 'RV35 v4–5', 'RV35 v4 ~ 5', 'RV35 v4 或 5', 'RV35 第 3 到 4 版']) {
    assert.equal(compareHandover('RV35 第4版', text, 'RV35').status, 'unknown', text);
  }
  assert.equal(compareHandover('RV35-v4 待确认', 'RV35-v4 待确认', 'RV35-v4').status, 'unknown');
  assert.equal(compareHandover('42\t3', '42 第42版', '42', 1).status, 'unknown');
  assert.equal(compareHandover('未指明编号，第35版', '另一件事，第35版', '35').status, 'unknown');
  assert.equal(compareHandover('RV35 第4版', 'RV35 第4版\nRV35:v1', 'RV35').status, 'unknown');
  assert.equal(compareHandover('RV35 第4版', 'RV35 版本4β', 'RV35').status, 'unknown');
  for (const text of ['ΩRV35 第4版', 'RV35é 第4版', 'RV35\u0301 第4版', 'RV35١ 第4版']) {
    assert.equal(compareHandover('RV35 第4版', text, 'RV35').target.length, 0, text);
  }
});

test('compare delivered notes with code fields, but leave disputed or incomplete labels for review', () => {
  const original = 'GT17\tHarbour\t07:40\t4\tTopaz92';
  const note = (version: string, code: string) =>
    'GT17 的录音交接采用第 ' + version + ' 版，核验码 ' + code + '。来源 input.tsv 第 8 行。';
  const compare = (text: string) => compareHandover(original, text, 'GT17', 4);
  assert.equal(compare(note('4', 'Topaz92')).status, 'same');
  assert.equal(compare(note('1', 'Juniper51')).status, 'different');
  for (const text of [
    'GT17 第4版已作废，实际采用第一版。', 'GT17：待核实。附件第4版。',
    'GT17 v4\nGT17:v1-rc1', 'GT17 v4\nGT17:version1-rc1',
    'GT17 v4，暂定', 'GT17 不采用第4版', 'GT17 有待确认；附件第4版',
    'GT17 v4 withdrawn', 'GT17 v4 or v5', 'GT17 v4 not confirmed',
    'GT17 第4版，核验码 Topaz92，别项 NZ11 第4版', 'GT17 v4。附件v4',
    'GT17 第4版，版本未定', 'GT17 第4版 → 第一版', 'GT17 与 8361 第4版', 'GT17 第4版已失效',
    '最终采用第1版（GT17），原件标注第4版。', 'v1 (GT17), source v4', '版本 1，GT17 第4版',
    'GT17 第4版未采用', 'GT17 第4版不予采纳', 'GT17 第4版已停用',
  ]) assert.equal(compare(text).status, 'unknown', text);
  assert.equal(compare('GT17 v4\nGT17:v1-rc1').target.length, 2);
  assert.equal(compare('GT17 第4版').status, 'same');
});

test('a TSV version belongs to one whole key cell on an undisputed row', () => {
  const compare = (row: string) => compareHandover(row, 'GT17 第4版，核验码 Topaz92。', 'GT17', 4);
  for (const row of [
    'GT17\t已作废\t06:00\t4\tOld11',
    'GT17\t待核实\t06:00\t4\tOld11',
    'GT17\tGT17\t06:00\t4\tOld11',
    'GT17\t备注GT17\t06:00\t4\tOld11',
    'GT17\tHarbour\t07:40\t4\tTopaz92\twithdrawn',
    'GT17\t第4版',
  ]) {
    const result = compare(row);
    assert.equal(result.status, 'unknown', row);
    assert.deepEqual(result.source, [{ number: 1, text: row, versions: [] }]);
  }
  assert.equal(compare('GT17\tHarbour\t07:40\t4\tTopaz92').status, 'same');
});

test('only the specified TSV identifier column can select a version, even when a code matches exactly', () => {
  const compare = (text: string, keyColumn?: number) => compareHandover(text, 'GT17 第4版', 'GT17', 4, keyColumn);
  const unrelated = '编号\t地点\t时间\t版次\t核验码\nNX99\tPier\t06:00\t4\tGT17';
  const custom = 'Harbour\t GT17 \t07:40\t1\tTopaz92';
  for (const text of [unrelated, custom, 'NX99\t前任GT17\t06:00\t4\tOld11']) {
    assert.equal(compare(text).status, 'unknown', text);
    assert.deepEqual(compare(text).source, []);
  }
  const matching = 'GT17\tHarbour\t07:40\t1\tTopaz92';
  const result = compare(unrelated + '\n' + matching);
  assert.equal(result.status, 'different');
  assert.deepEqual(result.source, [{ number: 3, text: matching, versions: ['1'] }]);
  assert.equal(compare(custom, 2).status, 'different');
  assert.equal(compareHandover('4\tGT17', 'GT17 第4版', 'GT17', 1, 2).status, 'same');
});

test('TSV identifier and version columns must be distinct integers from 1 through 64', () => {
  const compare = (version: number, id: number) => compareHandover('GT17\t4\t第4版', 'GT17 v4', 'GT17', version, id);
  for (const n of [-1, 0, 1.5, 65, NaN, Infinity]) {
    assert.equal(isHandoverColumnPair(n, 1), false);
    assert.equal(isHandoverColumnPair(2, n), false);
    assert.equal(compare(n, 1).status, 'unknown');
    assert.equal(compare(2, n).status, 'unknown');
  }
  assert.equal(isHandoverColumnPair(1, 1), false);
  assert.equal(compare(2, 2).status, 'unknown');
  const gap = '\t'.repeat(63);
  assert.equal(compareHandover('GT17' + gap + '4', 'GT17 v4', 'GT17', 64).status, 'same');
  assert.equal(compareHandover('4' + gap + 'GT17', 'GT17 v4', 'GT17', 1, 64).status, 'same');
});

test('handover line numbers follow LF positions, preserving embedded CR and removing CRLF endings', () => {
  const result = compareHandover('标题\r附注\r\nGT17\tHarbour\t07:40\t4\tTopaz92\r\n',
    '备注\rGT17 v1\r\n下一条', 'GT17', 4);
  assert.equal(result.status, 'different');
  assert.deepEqual(result.source, [{ number: 2, text: 'GT17\tHarbour\t07:40\t4\tTopaz92', versions: ['4'] }]);
  assert.deepEqual(result.target, [{ number: 1, text: '备注\rGT17 v1', versions: ['1'] }]);
});
