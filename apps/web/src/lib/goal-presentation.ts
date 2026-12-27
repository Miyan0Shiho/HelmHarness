import type { GoalRecord } from '../api/types.ts';

interface GoalPresentation {
  readonly label: string;
  readonly tone: 'ok' | 'warn' | 'accent' | 'neutral';
  readonly terminal: boolean;
  readonly primaryAction: 'pause' | 'resume' | null;
}

export function describeGoal(
  goal: Pick<GoalRecord, 'status' | 'roundsUsed' | 'maxRounds'>,
  armed: boolean,
): GoalPresentation {
  // The server returns the most recent closed goal when no unfinished goal exists.
  // Its durable status takes precedence over the budget and transient driver state.
  if (goal.status === 'cancelled') {
    return { label: '目标已取消', tone: 'neutral', terminal: true, primaryAction: null };
  }
  if (goal.status === 'complete') {
    return { label: '已报告完成', tone: 'ok', terminal: true, primaryAction: null };
  }

  const running = goal.status === 'active' && armed;
  const exhausted = goal.maxRounds > 0 && goal.roundsUsed >= goal.maxRounds;
  const label = goal.status === 'paused' ? '目标已暂停'
    : goal.status === 'blocked' ? '目标受阻'
      : exhausted ? '轮次已满'
        : running ? '持续目标' : '待恢复';
  return {
    label,
    tone: goal.status === 'blocked' || exhausted ? 'warn' : running ? 'accent' : 'neutral',
    terminal: false,
    // The final round can already consume the full budget while still in flight.
    primaryAction: running ? 'pause' : exhausted ? null : 'resume',
  };
}
