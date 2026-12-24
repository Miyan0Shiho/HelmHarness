import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolsFor, type Exercise } from '../../../scripts/eval/cases.ts';
import { matchesOutput } from '../../../scripts/eval/grade.ts';
import { checkReserve, tasksFor } from '../../../scripts/eval/harness-bench.ts';
import { Budget, limits, workflowLimits, type Call } from '../../../scripts/eval/transport.ts';

test('the workflow profile is opt-in, validates pinned inputs and bounds batch costs', () => {
  assert.throws(() => tasksFor(1, Buffer.from('[]')), /Unknown inputs/);
  assert.throws(() => tasksFor(5, Buffer.from('[]')), /Invalid batch/);
  const panel = new Budget('real_model', { workflows: 4 });
  assert.equal(panel.profile, workflowLimits);
  assert.equal(panel.maxRequests, 36);
  assert.equal(panel.limitFor('core'), 4);
  assert.equal(panel.limitFor('task'), 8);
  assert.equal(new Budget('real_model', 5).profile, limits);
  assert.equal(new Budget('real_model', { pairs: 20 }).profile, limits);
  assert.ok(Math.abs(checkReserve(1, 4) - 3.24) < 1e-9);
  for (const n of [0, 5, 1.1]) assert.throws(() => checkReserve(0, n));
  for (const spent of [-1, 1.77, NaN, Infinity]) assert.throws(() => checkReserve(spent, 4));
  const usage = { promptTokens: 100, completionTokens: 2048, totalTokens: 2148 };
  panel.charge({} as Call, usage);
  assert.throws(() => new Budget('real_model', 1).charge({} as Call, usage), /invalid_usage/);
  assert.throws(() => panel.admit(8, 'task'), /request_limit/);
  assert.throws(() => new Budget('real_model', { workflows: 1 }).charge({} as Call, null), /missing_usage/);
});

test('workflow approval is scoped to declared artifact names and text, excluding sources and executables', () => {
  const task: Exercise = { id: 'fixture', files: { 'input.json': '{}' }, prompt: 'p', answer: '', replay: [],
    outputs: ['output.csv', 'input.json', 'notes.md', 'refs.out.bib', 'output.exe'] };
  const approval = (path: string, toolName = 'write_file', content = 'ok') =>
    matchesOutput(task, {
      approvalId: 'a', sessionId: 's', runId: 'r', toolCallId: 'c', createdAt: 0,
      toolName, input: { path, content },
    });
  assert.deepEqual(toolsFor(task), ['list', 'glob', 'read_file', 'write_file']);
  for (const p of ['output.csv', './notes.md', 'refs.out.bib']) assert.ok(approval(p));
  for (const p of ['input.json', 'output.exe', 'other.md', 'C:/output.csv', '..\\output.csv', 'x/../notes.md']) {
    assert.ok(!approval(p));
  }
  assert.ok(!approval('output.csv', 'shell'));
  assert.ok(!approval('output.csv', 'write_file', '\0'));
  assert.ok(!approval('output.csv', 'write_file', '中'.repeat(12000)));
});
