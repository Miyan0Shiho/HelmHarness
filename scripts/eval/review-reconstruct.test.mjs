import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { offlineGate } from './review-offline.mjs';
import { reviewFrame } from './review-page.mjs';
import { corePlan } from './review-plans.mjs';
import { predict } from './review-predict.mjs';
import { reconstruct } from './review-reconstruct.mjs';
import { runStudy } from './review-session.mjs';
import { verifyPrediction } from './review-verify.mjs';

// End stage one at Q2. Normally Q3 is a manual compression, then a large
// tool receipt at Q10 forces automatic compression. In the early case the
// second prompt alone forces compression before the first answer request.
async function summaryStudy(t, { early = false, blocked = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hh-summary-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const dir = join(root, 'study'), isolated = join(root, 'isolated');
  // This historic fixture repeats the same read six times to reach the Q11
  // summary. The default loop guard intentionally stops that sequence earlier.
  const plan = { ...corePlan(), id: 'summary-review', inputBudget: 3400, maxRequests: blocked ? 10 : 11,
    steps: 12, readLoopPolicy: 'off' };
  plan.stages[0].compact = !early;
  plan.stages[1].text = 'Read the cumulative records. '.repeat(early ? 430 : 1);
  plan.stages[1].add = { 'long.txt': 'record '.repeat(2100) };
  const read = path => [['read_file', { path }]];
  const gate = offlineGate(plan, [[read('verification.txt'), 'read'], [
    ...Array.from({ length: 6 }, () => read('verification.txt')), read('long.txt'),
  ]]);
  await runStudy(plan, dir, { ...gate, async send(...args) {
    const response = await gate.send(...args);
    const meta = args[2];
    if (meta.purpose !== 'summary' || (!early && meta.q === 3)) return response;
    const truncated = (await response.text()).replace('"finish_reason":"stop"', '"finish_reason":"length"');
    return new Response(truncated, { headers: response.headers });
  } });
  const seal = predict(dir, isolated);
  assert.deepEqual(verifyPrediction(dir, isolated, seal.digest).differences, []);
  return reviewFrame(dir);
}

test('a terminal automatic summary counts at forwarding, a manual summary only in the next phase', async t => {
  const frame = await summaryStudy(t);
  const p = reconstruct(frame);
  assert.deepEqual(p.summaries.map(s => [s.trigger, s.requests, s.result]),
    [['manual', [3], 'completed'], ['auto_budget', [11], 'failed']]);
  assert.equal(p.sources.at(-1).finish, 'length');
  assert.deepEqual(p.phases.map(s => [s.status, s.q, s.lastAttemptQ, s.finalText]),
    [['completed', 2, 2, 'read'], ['failed', 11, 11, null]]);
  const sent = frame.data.events.filter(e => e.kind === 'transport.forwarded');
  const at = through => {
    const cursor = reconstruct({ ...frame, through });
    return [cursor.calls, cursor.phases.map(s => s.q)];
  };
  assert.deepEqual(at(sent[2].traceSeq), [3, [2]]);
  assert.deepEqual(at(sent[10].traceSeq - 1), [10, [2, 10]]);
  assert.deepEqual(at(sent[10].traceSeq), [11, [2, 11]]);
});

test('a locally blocked summary remains the last attempt without increasing the sent count', async t => {
  const p = reconstruct(await summaryStudy(t, { blocked: true }));
  assert.deepEqual(p.summaries.at(-1).requests, [11]);
  assert.equal(p.sources.at(-1).forwarded, false);
  assert.equal(p.sources.at(-1).localStop.reason, 'request_limit');
  assert.ok(!p.signals.some(s => s.code === 'unverified_request'));
  assert.equal(p.calls, 10);
  assert.deepEqual(p.phases.map(s => [s.q, s.lastAttemptQ]), [[2, 2], [10, 11]]);
});

test('automatic compression before the first answer retains prior calls and no prior reply', async t => {
  const p = reconstruct(await summaryStudy(t, { early: true }));
  assert.deepEqual(p.sources.map(s => s.purpose), ['answer', 'answer', 'summary']);
  assert.deepEqual(p.phases.map(s => [s.status, s.q, s.lastAttemptQ, s.finalText]),
    [['completed', 2, 2, 'read'], ['failed', 3, 3, null]]);
});
