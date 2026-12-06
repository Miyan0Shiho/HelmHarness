/**
 * Presentation vocabulary for the persistent-goal instrument. Labels describe
 * observable server state; they never claim progress the server did not store.
 */
import type {
  GoalDisplayState,
  GoalDriverAction,
  GoalView,
} from '../../shared/goal-contract.ts'
import { GoalApiError } from './api.ts'

export type GoalTagTone = 'outline' | 'solid' | 'neutral' | 'quiet' | 'success' | 'info' | 'warning' | 'danger'

export interface GoalStatusMeta {
  readonly label: string
  readonly tag: GoalTagTone
  readonly dot: string
  readonly hint: string
}

const ACTIVE_DOT = 'var(--dsw-alias-state-business-primary)'
const SUCCESS_DOT = 'var(--dsw-alias-state-success-primary)'
const WARN_DOT = 'var(--dsw-alias-state-warn-primary)'
const MUTED_DOT = 'var(--dsw-alias-label-tertiary)'

export function statusMeta(state: GoalDisplayState): GoalStatusMeta {
  switch (state) {
    case 'active':
      return { label: '续行中', tag: 'info', dot: ACTIVE_DOT, hint: '自动续行已开启。' }
    case 'unarmed':
      return { label: '未续行', tag: 'warning', dot: WARN_DOT, hint: '目标处于活动状态，但当前没有自动续行。' }
    case 'exhausted':
      return { label: '预算用尽', tag: 'warning', dot: WARN_DOT, hint: '轮次预算已用尽；提高预算后可恢复续行。' }
    case 'paused':
      return { label: '已暂停', tag: 'neutral', dot: MUTED_DOT, hint: '目标已暂停；恢复后才会继续。' }
    case 'blocked':
      return { label: '已阻塞', tag: 'warning', dot: WARN_DOT, hint: '目标被阻塞，等待你的决定。' }
    case 'complete':
      return { label: '已完成', tag: 'success', dot: SUCCESS_DOT, hint: '目标已完成。' }
    case 'none':
      return { label: '无目标', tag: 'quiet', dot: MUTED_DOT, hint: '本会话没有持续目标。' }
  }
}

export function driverActionLabel(action: GoalDriverAction): string {
  switch (action) {
    case 'idle': return '空闲'
    case 'armed': return '已开启'
    case 'waiting': return '等待会话空闲'
    case 'running': return '执行中'
    case 'retry': return '退避重试'
    case 'paused': return '已暂停'
    case 'stopped': return '已停止'
    case 'cancelled': return '已中止'
    case 'completed': return '已完成'
    case 'blocked': return '已阻塞'
    case 'budget-exhausted': return '预算用尽'
    case 'failed': return '失败'
  }
}

export function statusHint(view: GoalView | null | undefined): string {
  if (view === null || view === undefined || view.goal === null) {
    return '当你在对话中明确要求持续工作时，Agent 才会创建目标。读取不会启动续行。'
  }
  const goal = view.goal
  const driver = view.driver
  if (goal.status === 'complete') {
    return goal.completionSummary === null ? '目标已完成。' : '目标已完成并记录了验证证据；摘要见下。'
  }
  if (goal.status === 'paused') {
    return driver?.lastAction === 'stopped' ? '已停止续行；目标已暂停。' : '目标已暂停；恢复后才会继续。'
  }
  if (goal.status === 'blocked') {
    return goal.blockedReason === null ? '目标被阻塞，等待你的决定。' : '目标被阻塞，原因见下。'
  }
  if (goal.maxRounds > 0 && goal.roundsUsed >= goal.maxRounds) {
    return '已用 ' + String(goal.roundsUsed) + ' / ' + String(goal.maxRounds) + ' 轮；提高预算后可恢复续行。'
  }
  if (driver?.armed !== true) {
    switch (driver?.lastAction) {
      case 'failed': return '上次续行失败，目标未自动重启。'
      case 'cancelled': return '上次续行已中止，目标未自动重启。'
      case 'budget-exhausted': return '预算用尽，目标未自动重启。'
      case 'paused': return '续行已暂停，目标仍为活动状态。'
      case 'stopped': return '续行已停止，目标仍为活动状态。'
      default: return '目标处于活动状态，但当前没有自动续行（例如应用重启后）。'
    }
  }
  if (driver.pendingRunId !== null) {
    return '第 ' + String(goal.roundsUsed) + ' 轮续行执行中。'
  }
  return '自动续行已开启，等待下一轮。'
}

export interface GoalFailure {
  readonly text: string
  readonly code: string | undefined
  /** A read refresh is safe and useful; the failed write itself is never retried. */
  readonly reconcile: boolean
}

export function describeGoalFailure(error: unknown): GoalFailure {
  if (error instanceof GoalApiError) {
    switch (error.code) {
      case 'GOAL_REVISION_CONFLICT':
        return {
          text: '目标已在别处更新，预算未保存；已重新读取，请复核后再保存。',
          code: error.code,
          reconcile: true,
        }
      case 'GOAL_TRANSITION_INVALID':
        return {
          text: '目标当前状态不允许这个操作；已重新读取。',
          code: error.code,
          reconcile: true,
        }
      case 'GOAL_NOT_FOUND':
        return {
          text: '目标已不存在；已重新读取会话目标。',
          code: error.code,
          reconcile: true,
        }
      case 'GOAL_BUDGET_EXHAUSTED':
        return {
          text: '轮次预算已用尽；请先提高预算再恢复续行。',
          code: error.code,
          reconcile: true,
        }
      case 'GOAL_INPUT_INVALID':
        return { text: '提交的预算或操作不合法。', code: error.code, reconcile: false }
      case 'NETWORK_ERROR':
        return {
          text: '无法连接本地服务；操作未确认，请检查连接后重试。',
          code: error.code,
          reconcile: false,
        }
      case 'INVALID_RESPONSE':
      case 'INVALID_JSON':
        return {
          text: '目标服务的响应不符合接口约定；操作未确认。',
          code: error.code,
          reconcile: false,
        }
      default:
        return { text: error.message, code: error.code, reconcile: false }
    }
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return { text: '读取已取消。', code: 'ABORTED', reconcile: false }
  }
  return { text: '目标服务暂时不可用。', code: undefined, reconcile: false }
}

export function readFailure(error: unknown): GoalFailure {
  if (error instanceof GoalApiError) {
    if (error.code === 'NETWORK_ERROR') {
      return { text: '无法读取目标；检查本地服务后重试。', code: error.code, reconcile: false }
    }
    return { text: '读取目标失败：' + error.message, code: error.code, reconcile: false }
  }
  return { text: '读取目标失败。', code: undefined, reconcile: false }
}

export function formatGoalTime(at: number): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return '—'
  const now = new Date()
  const sameYear = date.getFullYear() === now.getFullYear()
  return new Intl.DateTimeFormat('zh-CN', {
    ...(sameYear ? {} : { year: '2-digit' }),
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
}

export function shortGoalId(goalId: string): string {
  return goalId.length > 14 ? goalId.slice(0, 8) + '…' + goalId.slice(-4) : goalId
}

export function controlSuccessText(action: 'resume' | 'pause' | 'stop' | 'budget', view: GoalView): string {
  switch (action) {
    case 'resume': return view.goal?.status === 'active' ? '已恢复续行。' : '已提交恢复请求。'
    case 'pause': return '已暂停目标。'
    case 'stop': return '已停止续行；目标已暂停。'
    case 'budget': return '预算已更新为 ' + String(view.goal?.maxRounds ?? 0) + ' 轮。'
  }
}
