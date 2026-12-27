import assert from 'node:assert/strict';
import test from 'node:test';
import { describeGoal } from '../src/lib/goal-presentation.ts';

test('cancelled goals remain read-only after reload, even with unused rounds or stale driver state', () => {
  for (const armed of [false, true]) {
    for (const roundsUsed of [1, 3]) {
      assert.deepEqual(describeGoal({ status: 'cancelled', roundsUsed, maxRounds: 3 }, armed), {
        label: '目标已取消', tone: 'neutral', terminal: true, primaryAction: null,
      });
    }
  }
  assert.deepEqual(describeGoal({ status: 'complete', roundsUsed: 1, maxRounds: 3 }, true), {
    label: '已报告完成', tone: 'ok', terminal: true, primaryAction: null,
  });
});

test('only unfinished goals permit controls and an in-flight final round can still be paused', () => {
  for (const [status, label] of [
    ['active', '待恢复'], ['paused', '目标已暂停'], ['blocked', '目标受阻'],
  ] as const) {
    const idle = describeGoal({ status, roundsUsed: 1, maxRounds: 3 }, false);
    assert.equal(idle.terminal, false);
    assert.equal(idle.label, label);
    assert.equal(idle.primaryAction, 'resume');
  }
  const last = { status: 'active', roundsUsed: 3, maxRounds: 3 } as const;
  assert.equal(describeGoal(last, true).primaryAction, 'pause');
  assert.deepEqual(describeGoal(last, false), {
    label: '轮次已满', tone: 'warn', terminal: false, primaryAction: null,
  });
});
