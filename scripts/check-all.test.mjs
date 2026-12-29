import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkAll } from './check-all.mjs';

test('one failing suite does not mask the remaining project checks', () => {
  const seen = [];
  const failures = checkAll(gate => {
    seen.push(gate);
    return { status: gate === 'test' || gate === 'typecheck' ? 1 : 0 };
  });
  assert.deepEqual(seen, ['test', 'test:scripts', 'typecheck', 'check:architecture', 'check:docs']);
  assert.deepEqual(failures, ['test', 'typecheck']);
  assert.deepEqual(checkAll(() => ({ status: 0 })), []);
});

test('interrupted checks stop without launching additional children or reporting success', () => {
  for (const result of [{ signal: 'SIGINT' }, { error: new Error('spawn') }, { status: 130 }, { status: 143 }, { status: 0xc000013a }]) {
    let runs = 0;
    assert.deepEqual(checkAll(() => { runs++; return result; }), ['test']);
    assert.equal(runs, 1);
  }
});
