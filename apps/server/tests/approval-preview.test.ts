import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getApprovalRuleScope } from '@helmharness/contracts';

test('approval scope previews name the exact prefix, literal target or entire tool', () => {
  for (const name of ['shell', 'task_start']) {
    assert.deepEqual(getApprovalRuleScope(name, { command: 'pnpm test --filter web' }), { kind: 'command', pattern: 'pnpm test' });
    assert.deepEqual(getApprovalRuleScope(name, { command: 'pwd' }), { kind: 'command', pattern: 'pwd' });
    for (const command of ['git status && git diff', 'git status\ngit diff', 'node -v | cat', 'python3 -c code', '']) {
      assert.deepEqual(getApprovalRuleScope(name, { command }), { kind: 'unsupported' });
    }
  }
  assert.deepEqual(getApprovalRuleScope('write_file', { path: 'one.md' }), { kind: 'tool' });
  assert.deepEqual(getApprovalRuleScope('web_fetch', { url: 'https://example.test' }), { kind: 'tool' });
  assert.deepEqual(getApprovalRuleScope('read_file', { path: 'one.md' }), { kind: 'pattern', pattern: 'one.md' });
  assert.deepEqual(getApprovalRuleScope('read_file', { path: 'docs/*' }), { kind: 'unsupported' });
  assert.deepEqual(getApprovalRuleScope('tool_*', {}), { kind: 'unsupported' });
});
