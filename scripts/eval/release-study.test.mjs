import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Budget, releaseLimits, fieldLimits } from './transport.ts';
import { ledger } from './review-ledger.mjs';
import { releasePlan, releaseMaterials } from './release-study.mjs';

test('release review keeps its ordinary transport ceiling and money trail separate', t => {
  const dir = mkdtempSync(join(tmpdir(),'hh-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const b = new Budget('real_model', { release: 8192 });
  assert.equal(b.profile, releaseLimits);
  assert.equal(b.profile.bytes, 240000);
  assert.equal(b.profile.retries, 0);
  assert.equal(fieldLimits.bytes, 96000);
  assert.throws(() => b.admit(60,'ruff-pressure'), /request_limit/);
  assert.throws(() => new Budget('real_model', { release: 2048 }));
  const meta = { attemptId: 'release', cap: 8192, bytes: 240000 };
  const m = ledger(dir, 3, 10, 0, 'release');
  assert.throws(() => ledger(dir, 3, 10, 120, 'release').reserve(meta));
  assert.throws(() => ledger(dir, 9.41, 10, 0, 'release').reserve(meta));
  assert.throws(() => ledger(dir, 3, 10, 0, 'field').reserve(meta));
  assert.throws(() => m.reserve({ ...meta, bytes: 240001 }));
  assert.throws(() => m.reserve({ ...meta, cap: 2048 }));
  m.reserve(meta);
  const pending = ledger(dir, 3, 10, 0, 'release').status();
  assert.equal(pending.held, 0.6);
  assert.equal(pending.bound, 3.6);
  assert.equal(pending.stopped, 'unknown_usage');
  assert.throws(() => ledger(dir, 3, 10, 0, 'field').status());
  assert.throws(() => m.reserve({ ...meta, attemptId: 'extra' }));
  assert.equal(m.settle(meta, null).stopped, 'unknown_usage');
  assert.throws(() => m.reserve({ ...meta, attemptId: 'even-later' }));
});

test('the two release arms refuse arbitrary upstream content and unknown window settings', () => {
  assert.throws(() => releasePlan('abc','license','other'));
  assert.throws(() => releasePlan('abc','license','pressure'), /unexpected upstream/);
  assert.throws(() => releaseMaterials('## 0.17.8\n'.repeat(585), 'license'), /unexpected upstream/);
});
