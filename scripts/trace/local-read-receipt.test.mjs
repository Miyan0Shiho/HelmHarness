import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { wholeReadBody } from './local-read-receipt.mjs';

const path = '子目录/watch.csv';
const embedded = runInNewContext('(' + wholeReadBody.toString() + ')', { TextEncoder });
function evidence(body, positions, facts) {
  const select = { lines: positions, start: 0, end: positions, selectedChars: body.length, returnedChars: body.length,
    bytes: Buffer.byteLength(body), exactUtf8: true, ...facts };
  const mark = { ...select, fileVersion: 'v', path: { version: 'file', chars: path.length, bytes: Buffer.byteLength(path) } };
  const read = { ...select, coverage: 'whole', version: 'v', pathId: 'file' };
  return { read, mark };
}

test('verify exactly the count convention that was recorded, including archives before physical metadata', () => {
  const sample = 'id,name\n' + '1,🍃\n'.repeat(26);
  for (const [body, positions, physicalLines, endsWithLf, lastPhysicalLineEmpty] of [
    ['', 1, 0, false, null],
    ['\n', 2, 1, true, true],
    ['\r\n', 2, 1, true, true],
    ['\n\n', 3, 2, true, true],
    ['🍁\r\n\r\n', 3, 2, true, true],
    ['x\n\r', 2, 2, false, false],
    ['x\n \r\n', 3, 2, true, false],
    ['\uFEFF中文\n末行', 2, 2, false, false],
    [sample, 28, 27, true, false],
    [sample.replaceAll('\n','\r\n'), 28, 27, true, false],
    [sample + '\n', 29, 28, true, true],
  ]) {
    const facts = { physicalLines, endsWithLf, lastPhysicalLineEmpty };
    const legacy = path + ' — lines 1-' + positions + ' of ' + positions + '\n' + body;
    const current = path + ' — ' + (physicalLines ? 'lines 1-' + physicalLines + ' of ' + physicalLines : 'EOF (0 lines)') + '\n' + body;
    for (const extra of [{}, facts, { ...facts, headerMode: 'positions' }, { ...facts, headerMode: 'physical' }]) {
      const { read, mark } = evidence(body, positions, extra);
      const value = extra.headerMode === 'physical' ? current : legacy;
      for (const verify of [wholeReadBody, embedded]) {
        assert.equal(verify(path, value, read, mark), body);
        if (current !== legacy) assert.equal(verify(path, value === legacy ? current : legacy, read, mark), null);
      }
    }
  }
});

test('reject partial and inconsistent receipts even with a matching header length or equal byte total', () => {
  const body = 'ab\ncd\n', value = path + ' — lines 1-2 of 2\n' + body;
  const facts = { headerMode: 'physical', physicalLines: 2, endsWithLf: true, lastPhysicalLineEmpty: false };
  const { read, mark } = evidence(body, 3, facts);
  for (const changed of [
    value.replace('watch', 'WATCH'), value.replace('1-2', '2-2'), value.replace('of 2', 'of 3'),
    value.replace('1-2 of 2', '1-3 of 3'), value.replace('lines', 'lines '), value.replace('2\n', '2\r\n'),
    value.replace(body, 'abcde\n'), value.replace(body, 'ab\nc\nd'), value.replace(body, 'abcd\n\n'),
    value.replace(body, 'ab\n\x00d\n'), value.replace('ab', '汉b'), value.trimEnd(), value + '\n... (output truncated)',
  ]) assert.equal(wholeReadBody(path, changed, read, mark), null);
  for (const bad of [
    { lines: 2, end: 2 }, { start: 1 }, { end: 2 }, { returnedChars: 5 }, { selectedChars: 7 }, { exactUtf8: false },
    { bytes: 7 }, { physicalLines: 3 }, { endsWithLf: false }, { lastPhysicalLineEmpty: true },
    { headerMode: 'newer' }, { headerMode: null }, { lastPhysicalLineEmpty: undefined }, { ...facts, physicalLines: undefined },
  ]) {
    assert.equal(wholeReadBody(path, value, { ...read, ...bad }, { ...mark, ...bad }), null);
    assert.equal(wholeReadBody(path, value, read, { ...mark, ...bad }), null);
  }
  for (const coverage of ['selection','clipped','lossy','past_end']) {
    assert.equal(wholeReadBody(path, value, { ...read, coverage }, mark), null);
  }
  const old = evidence(body, 3, {});
  const split = value.replace('1-2 of 2', '1-3 of 3');
  assert.equal(wholeReadBody(path, split, old.read, { ...old.mark, headerMode: 'unknown' }), null);
  assert.equal(wholeReadBody(path, split, { ...old.read, physicalLines: 2 }, { ...old.mark, physicalLines: 2 }), null);
});
