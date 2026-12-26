import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkForkIndex } from './check-summary-forks.mjs';

const index = JSON.parse(readFileSync(new URL('../../docs/work/v0.6.0-summary-forks.json', import.meta.url), 'utf8'));

test('the 36 additional calls have a disjoint sequence and distinct archives without reading their raw evidence', () => {
  assert.equal(checkForkIndex(index), 36);
  for (const change of [
    x => x.pop(), x => x[0].no = 411, x => x[23].id = x[24].id, x => x[0].seq = -1,
    x => x[8].trace = x[5].trace, x => x[6].seal = x[0].seal, x => x[0].seal = x[0].trace,
    x => x[7].tokens = 0, x => x[24].rev = x[0].rev, x => x[6].trace = 'missing',
  ]) {
    const copy = structuredClone(index);
    change(copy.archives);
    assert.throws(() => checkForkIndex(copy));
  }
});
