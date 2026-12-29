import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../src/api/client.ts';
import { resolveApproval } from '../src/api/endpoints.ts';

const reviewId = '6e67fc18-db50-443b-ae76-199fd0ce0769';

test('every Web grant asks for a source check; denying does not need access to sources', async t => {
  const sent: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true });
  });
  for (const decision of ['approve', 'approve_session', 'approve_rule'] as const) {
    await resolveApproval('pending', decision);
    assert.deepEqual(sent.at(-1), { decision, evidenceReview: 'check' });
    await resolveApproval('pending', decision, { reviewId });
    assert.deepEqual(sent.at(-1), { decision, evidenceReview: reviewId });
  }
  await resolveApproval('pending', 'deny', { reviewId, reason: '  请核对版本  ' });
  assert.deepEqual(sent.at(-1), { decision: 'deny', reason: '请核对版本' });
  assert.equal(sent.length, 7);
});

test('a conflict remains pending instead of issuing a second approval request', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({
    error: { code: 'EVIDENCE_REVIEW_REQUIRED', message: '重新核对', detail: { reviewId } },
  }, { status: 409 }));
  await assert.rejects(resolveApproval('pending', 'approve_rule'), error =>
    error instanceof ApiError && error.status === 409 && error.code === 'EVIDENCE_REVIEW_REQUIRED'
    && (error.detail as {reviewId: string}).reviewId === reviewId);
  assert.equal(mock.mock.callCount(), 1);
});
