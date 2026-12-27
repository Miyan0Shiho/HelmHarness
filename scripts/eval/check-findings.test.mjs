import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateIndex } from './check-findings.mjs';

const index = JSON.parse(readFileSync(new URL('../../docs/work/v0.6.0-findings.json', import.meta.url), 'utf8'));

test('public index distinguishes two accounting sequences from local stops without opening private files', () => {
  const result = validateIndex(index);
  assert.equal(result.verified, null);
  assert.deepEqual(result.counts, { short: 60, field: 411 });
  assert.equal(result.anchors, 116);
  assert.equal(result.archives, 83);
  assert.equal(index.endpoints['short/custody:1'].usage, 'provisional');
  for (const name of ['river:121', 'ruff-pressure:39', 'ruff-carry:32']) {
    assert.equal(index.endpoints[name].no, null);
    assert.equal(index.endpoints[name].totalTokens, null);
  }
});

test('reject duplicate, orphaned, unsafe, replayed, unversioned or misbilled anchors', () => {
  for (const edit of [
    d => { d.findings[1].id = d.findings[0].id; },
    d => { d.findings[1].evidence = ['unknown:1']; },
    d => { d.findings[1].evidence.push(d.findings[1].evidence[0]); },
    d => { d.endpoints['core:100'] = d.endpoints['river:121']; },
    d => { d.archives['../elsewhere'] = d.archives.core; },
    d => { d.archives.core.sha256 = d.archives.river.sha256; },
    d => { d.archives['ruff-lines'].firstQ = 15; },
    d => { d.archives['ruff-lines'].firstNo++; },
    d => { d.findings[0].limit = ' '; },
    d => { d.findings[0].changes = []; },
    d => { d.endpoints['ruff-carry:32'].no = 360; },
    d => { d.endpoints['river:121'].totalTokens = 0; },
    d => { d.endpoints['short/transfer:17'].seq = 9999; },
    d => { d.endpoints['short/transfer:17'].no++; },
  ]) {
    const copy = structuredClone(index);
    edit(copy);
    assert.throws(() => validateIndex(copy), assert.AssertionError, edit.toString());
  }
});
