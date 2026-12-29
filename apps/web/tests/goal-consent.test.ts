import assert from 'node:assert/strict';
import test from 'node:test';
import { getApprovalRuleScope, needsGoalConsent as serverPolicy } from '@helmharness/contracts';
import { needsGoalConsent } from '@helmharness/contracts/goal-consent';

test('the first approval prompt and the server share the same one-off goal policy', () => {
  assert.equal(needsGoalConsent, serverPolicy);
  for (const [tool, request] of [
    ['create_goal', {}], ['update_goal', { action: 'edit' }], ['update_goal', { action: 'resume' }],
  ] as const) {
    assert.equal(needsGoalConsent(tool, request), true);
    assert.deepEqual(getApprovalRuleScope(tool, request), { kind: 'unsupported' });
  }
  for (const action of ['progress', 'complete', 'blocked', 'pause']) {
    assert.equal(needsGoalConsent('update_goal', { action }), false);
  }
  assert.equal(needsGoalConsent('get_goal', { action: 'resume' }), false);
  assert.equal(needsGoalConsent('update_goal', null), false);
});
