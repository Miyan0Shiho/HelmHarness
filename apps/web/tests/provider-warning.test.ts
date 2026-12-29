import assert from 'node:assert/strict';
import { test } from 'node:test';
import { providerWarningText, reviewBeforeResend } from '../src/lib/provider-warning.ts';

const run = { runId: 'run-unknown', compactionId: null, seq: 12 };
const compression = { runId: null, compactionId: 'compaction-unknown', seq: 14 };

test('unknown model and summary outcomes ask users to check usage before a manual retry', () => {
  for (const warning of [run, compression]) {
    const text = providerWarningText(warning);
    assert.match(text, warning === run ? /模型请求/ : /压缩请求/);
    assert.match(text, /结果未确认.*可能.*费用.*核对用量.*操作.*手动重试/);
    assert.doesNotMatch(text, /unknown/);
  }
});

test('stops and interruptions do not imply either dispatch or a confirmed charge', () => {
  for (const reason of ['cancelled', 'interrupted'] as const) {
    const text = providerWarningText({ ...run, reason });
    assert.match(text, reason === 'cancelled' ? /已停止/ : /中断/);
    assert.match(text, /如果请求已发出.*可能计费.*不会自动撤销.*核对/);
    assert.doesNotMatch(text, /结果未确认|已经计费/);
  }
});

test('resend review follows journal ownership including continuation rounds inside a turn', () => {
  const ids = [null, 'older-run', 'main-run', 'main-run', run.runId, 'other-run'];
  assert.equal(reviewBeforeResend(run, ids, 2, 5), true);
  assert.equal(reviewBeforeResend(run, ids, 2, 4), false);
  assert.equal(reviewBeforeResend(run, ids, 5, 6), false);
  assert.equal(reviewBeforeResend(compression, ids, 0, 6), false);
  assert.equal(reviewBeforeResend(null, ids, 0, 6), false);
});
