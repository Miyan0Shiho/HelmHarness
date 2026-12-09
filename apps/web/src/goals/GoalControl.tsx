import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Button, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  GOAL_MAX_ROUNDS,
  GOAL_MIN_ROUNDS,
  goalActionAvailability,
  goalBudgetIssue,
  goalDisplayState,
  goalRoundRatio,
  type GoalControlInput,
  type GoalEvidence,
  type GoalProgressEntry,
  type GoalView,
} from '../../shared/goal-contract.ts'
import {
  driverActionLabel,
  formatGoalTime,
  shortGoalId,
  statusHint,
  statusMeta,
  type GoalFailure,
} from './display.ts'
import { useGoalController, type GoalFeedback } from './useGoal.ts'

export interface GoalControlProps {
  readonly sessionId: string
  /** Native Session selector supplied by the conversation header slot. */
  readonly useSession: <T>(selector: (session: { running: boolean }) => T) => T
}

const HAIRLINE = 'var(--dsw-alias-border-l1)'
const MONO = 'var(--ds-font-family-code)'
const BODY: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 18,
  width: 'min(620px, calc(100vw - 40px))',
  maxWidth: '100%',
  maxHeight: 'min(70vh, 640px)',
  overflowY: 'auto',
  paddingRight: 4,
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 13,
  lineHeight: 1.55,
  overflowWrap: 'anywhere',
}
const LEDGER_GRID: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))',
  gap: 22,
  alignItems: 'start',
  borderTop: '1px solid ' + HAIRLINE,
  paddingTop: 16,
}
const SECTION_TITLE: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  justifyContent: 'space-between',
  gap: 10,
  margin: '0 0 8px',
  fontSize: 12,
  fontWeight: 600,
  color: 'var(--dsw-alias-label-secondary)',
}
const HINT: CSSProperties = { margin: 0, fontSize: 12, lineHeight: 1.45, color: 'var(--dsw-alias-label-tertiary)' }
const MONO_TEXT: CSSProperties = { fontFamily: MONO, fontSize: 11, lineHeight: 1.4, color: 'var(--dsw-alias-label-tertiary)' }
const CALLOUT: CSSProperties = {
  margin: 0,
  padding: '8px 10px',
  borderLeft: '2px solid var(--dsw-alias-state-warn-primary)',
  background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 9%, transparent)',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 13,
  lineHeight: 1.5,
  whiteSpace: 'pre-wrap',
}
const SUCCESS_CALLOUT: CSSProperties = {
  ...CALLOUT,
  borderLeftColor: 'var(--dsw-alias-state-success-primary)',
  background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 9%, transparent)',
}
const ERROR_TEXT: CSSProperties = {
  margin: 0,
  color: 'var(--dsw-alias-state-error-primary)',
  fontSize: 12,
  lineHeight: 1.5,
}
const ROW: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }

function ensureGoalStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-helm-goal-style]') !== null) return
  const style = document.createElement('style')
  style.dataset.helmGoalStyle = 'true'
  style.textContent = [
    '@keyframes helm-goal-pulse{0%,100%{opacity:1}50%{opacity:.38}}',
    '@media (prefers-reduced-motion: reduce){[data-helm-goal-pulse]{animation:none !important}}',
    '[data-helm-goal-meter] span{transition:background-color 160ms var(--ds-ease-in-out, ease)}',
  ].join('')
  document.head.append(style)
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const media = window.matchMedia(query)
    const update = (): void => { setMatches(media.matches) }
    update()
    media.addEventListener('change', update)
    return () => { media.removeEventListener('change', update) }
  }, [query])
  return matches
}

function StatusDot({ color, pulse }: { readonly color: string; readonly pulse: boolean }): ReactNode {
  return (
    <span
      aria-hidden="true"
      data-helm-goal-dot
      {...(pulse ? { 'data-helm-goal-pulse': 'true' } : {})}
      style={{
        width: 6,
        height: 6,
        flex: 'none',
        borderRadius: '50%',
        background: color,
        boxShadow: '0 0 0 2px color-mix(in srgb, ' + color + ' 16%, transparent)',
        ...(pulse ? { animation: 'helm-goal-pulse 1.8s ease-in-out infinite' } : {}),
      }}
    />
  )
}

function RoundRuler({ ratio }: { readonly ratio: number }): ReactNode {
  const ticks = 24
  const filled = Math.min(ticks, Math.ceil(ratio * ticks))
  return (
    <div data-helm-goal-meter aria-hidden="true" style={{ display: 'flex', gap: 2, height: 8, width: '100%' }}>
      {Array.from({ length: ticks }, (_, index) => (
        <span
          key={index}
          style={{
            flex: 1,
            minWidth: 0,
            borderRadius: 1,
            background: index < filled ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)',
          }}
        />
      ))}
    </div>
  )
}

function EvidenceEntry({ entry }: { readonly entry: GoalEvidence }): ReactNode {
  return (
    <li style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '7px 0', borderTop: '1px solid ' + HAIRLINE }}>
      <div style={ROW}>
        <time style={MONO_TEXT} dateTime={new Date(entry.at).toISOString()}>{formatGoalTime(entry.at)}</time>
        <span style={{ ...MONO_TEXT, color: 'var(--dsw-alias-label-secondary)' }}>{entry.kind}</span>
      </div>
      <span style={{ fontSize: 12, lineHeight: 1.45 }}>{entry.summary}</span>
      {entry.details !== null && entry.details !== '' && (
        <details>
          <summary style={{ cursor: 'pointer', fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' }}>详情</summary>
          <pre style={{
            margin: '6px 0 0',
            padding: 8,
            maxHeight: 160,
            overflow: 'auto',
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            borderRadius: 8,
            background: 'var(--dsw-alias-bg-layer-2)',
            fontFamily: MONO,
            fontSize: 11,
            lineHeight: 1.45,
            color: 'var(--dsw-alias-label-secondary)',
          }}>{entry.details}</pre>
        </details>
      )}
    </li>
  )
}

function ProgressEntry({ entry }: { readonly entry: GoalProgressEntry }): ReactNode {
  return (
    <li style={{ display: 'flex', gap: 8, padding: '7px 0', borderTop: '1px solid ' + HAIRLINE }}>
      <time style={{ ...MONO_TEXT, flex: 'none', paddingTop: 1 }} dateTime={new Date(entry.at).toISOString()}>
        {formatGoalTime(entry.at)}
      </time>
      <span style={{ fontSize: 12, lineHeight: 1.45 }}>{entry.note}</span>
    </li>
  )
}

interface DetailProps {
  readonly view: GoalView
  readonly state: ReturnType<typeof goalDisplayState>
  readonly feedback: GoalFeedback | undefined
  readonly pending: GoalControlInput['action'] | undefined
  readonly controller: ReturnType<typeof useGoalController>
  readonly budgetOpen: boolean
  readonly budgetDraft: string
  readonly budgetWarning: 'hard' | 'soft' | null
  readonly setBudgetDraft: (value: string) => void
  readonly openBudget: () => void
  readonly cancelBudget: () => void
  readonly saveBudget: () => void
  readonly inputRef: React.RefObject<HTMLInputElement>
  readonly primary: 'resume' | 'pause' | 'budget' | null
}

function GoalDetails({
  view, state, feedback, pending, controller, budgetOpen, budgetDraft, budgetWarning,
  setBudgetDraft, openBudget, cancelBudget, saveBudget, inputRef, primary,
}: DetailProps): ReactNode {
  const goal = view.goal
  const driver = view.driver
  if (goal === null) return null
  const meta = statusMeta(state)
  const availability = goalActionAvailability(view)
  const armed = driver?.armed === true
  const busy = pending !== undefined
  const roundText = String(goal.roundsUsed) + ' / ' + String(goal.maxRounds)
  const pendingRun = driver?.pendingRunId ?? null
  const progress = [...goal.progress].reverse()
  const evidence = [...goal.evidence].reverse()
  const blockers = [...goal.blockers].reverse()

  const showActions = availability.resume || availability.pause || availability.stop
    || (availability.budget && !budgetOpen) || state === 'exhausted'

  const runAction = (action: 'resume' | 'pause' | 'stop'): void => {
    void controller.control({ goalId: goal.goalId, action })
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={ROW}>
          <Tag tone={meta.tag}>{meta.label}</Tag>
          <span style={{ ...MONO_TEXT, fontSize: 11 }} data-goal-armed={armed ? 'true' : 'false'}>
            自动续行 {armed ? '已开启' : '未开启'}
          </span>
          <span style={{ ...MONO_TEXT, fontSize: 11 }} data-goal-pending={pendingRun !== null ? 'true' : 'false'}>
            {pendingRun !== null ? '第 ' + String(goal.roundsUsed) + ' 轮执行中' : '无待执行轮次'}
          </span>
        </div>
        <h3 data-goal-objective style={{ margin: 0, fontSize: 18, lineHeight: 1.45, fontWeight: 600 }}>
          {goal.objective}
        </h3>
        <p data-goal-hint style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' }}>
          {statusHint(view)}
        </p>
        <div style={{ ...ROW, gap: 12 }}>
          <span style={MONO_TEXT}>目标 {shortGoalId(goal.goalId)}</span>
          <span style={MONO_TEXT}>rev {goal.revision}</span>
          <span style={MONO_TEXT}>更新 {formatGoalTime(goal.updatedAt)}</span>
        </div>
      </div>

      {goal.status === 'blocked' && goal.blockedReason !== null && (
        <p data-goal-blocked-reason style={CALLOUT}>{goal.blockedReason}</p>
      )}
      {goal.status === 'complete' && goal.completionSummary !== null && (
        <p data-goal-completion-summary style={SUCCESS_CALLOUT}>{goal.completionSummary}</p>
      )}

      <section aria-label="续行读数" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' }}>续行轮次</span>
          <span data-goal-rounds={roundText} style={{ fontFamily: MONO, fontSize: 12, color: 'var(--dsw-alias-label-primary)' }}>
            {roundText} 轮
          </span>
        </div>
        <RoundRuler ratio={goalRoundRatio(view)} />
        <dl style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
          gap: '8px 14px',
          margin: 0,
        }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <dt style={{ ...HINT, fontSize: 11 }}>驱动状态</dt>
            <dd data-goal-driver-action style={{ margin: 0, fontSize: 12 }}>{driver === null ? '—' : driverActionLabel(driver.lastAction)}</dd>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <dt style={{ ...HINT, fontSize: 11 }}>已用轮次</dt>
            <dd style={{ margin: 0, fontSize: 12 }}>{String(goal.roundsUsed)}</dd>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <dt style={{ ...HINT, fontSize: 11 }}>轮次上限</dt>
            <dd style={{ margin: 0, fontSize: 12 }}>{String(goal.maxRounds)}</dd>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <dt style={{ ...HINT, fontSize: 11 }}>最后驱动事件</dt>
            <dd style={{ margin: 0, fontFamily: MONO, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' }}>
              {driver?.lastEventAt === null || driver?.lastEventAt === undefined ? '—' : formatGoalTime(driver.lastEventAt)}
            </dd>
          </div>
        </dl>
        {driver?.lastError !== null && driver?.lastError !== undefined && (
          <p data-goal-last-error style={ERROR_TEXT}>上次续行错误：{driver.lastError}</p>
        )}
      </section>

      {showActions && (
      <div style={{ ...ROW, borderTop: '1px solid ' + HAIRLINE, paddingTop: 14 }}>
        {availability.resume && (
          <Button size="sm" variant="primary" data-goal-action="resume" disabled={busy}
            {...(primary === 'resume' ? { 'data-modal-autofocus': 'true' } : {})}
            onClick={() => runAction('resume')}>
            {pending === 'resume' ? '恢复中…' : '恢复续行'}
          </Button>
        )}
        {availability.pause && (
          <Button size="sm" variant="primary" data-goal-action="pause" disabled={busy}
            {...(primary === 'pause' ? { 'data-modal-autofocus': 'true' } : {})}
            onClick={() => runAction('pause')}>
            {pending === 'pause' ? '暂停中…' : '暂停续行'}
          </Button>
        )}
        {availability.stop && (
          <Button size="sm" variant="ghost" data-goal-action="stop" disabled={busy}
            style={{ color: 'var(--dsw-alias-state-error-primary)' }}
            onClick={() => runAction('stop')}>
            {pending === 'stop' ? '停止中…' : '停止'}
          </Button>
        )}
        {availability.budget && !budgetOpen && (
          <Button size="sm" variant="ghost" data-goal-action="budget" disabled={busy}
            {...(primary === 'budget' ? { 'data-modal-autofocus': 'true' } : {})}
            onClick={openBudget}>
            调整预算
          </Button>
        )}
        {state === 'exhausted' && (
          <span style={{ ...HINT, flexBasis: '100%' }}>轮次预算已用尽；提高预算后才会出现恢复续行。</span>
        )}
      </div>
      )}

      {budgetOpen && (
        <form
          data-goal-budget-form
          onSubmit={event => { event.preventDefault(); saveBudget() }}
          onKeyDown={event => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            cancelBudget()
          }}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: '12px 0 0',
            borderTop: '1px solid ' + HAIRLINE,
          }}
        >
          <label htmlFor={'helm-goal-budget-' + goal.goalId} style={{ fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' }}>
            续行轮次上限（{GOAL_MIN_ROUNDS}–{GOAL_MAX_ROUNDS}）
          </label>
          <div style={{ ...ROW, alignItems: 'flex-start' }}>
            <div style={{ width: 132 }}>
              <Input
                ref={inputRef}
                id={'helm-goal-budget-' + goal.goalId}
                data-goal-budget-input
                type="number"
                min={GOAL_MIN_ROUNDS}
                max={GOAL_MAX_ROUNDS}
                step={1}
                inputMode="numeric"
                value={budgetDraft}
                disabled={busy}
                aria-invalid={budgetWarning === 'hard' ? 'true' : undefined}
                aria-describedby={'helm-goal-budget-help-' + goal.goalId}
                onChange={event => setBudgetDraft(event.target.value)}
              />
            </div>
            <Button size="sm" variant="primary" type="submit" data-goal-budget-save disabled={busy || budgetWarning === 'hard'}>
              {pending === 'budget' ? '保存中…' : '保存预算'}
            </Button>
            <Button size="sm" variant="ghost" type="button" data-goal-budget-cancel disabled={busy} onClick={cancelBudget}>
              取消
            </Button>
          </div>
          <p id={'helm-goal-budget-help-' + goal.goalId} style={budgetWarning === 'hard' ? ERROR_TEXT : HINT}>
            当前已用 {String(goal.roundsUsed)} 轮。{budgetWarning === 'hard' ? budgetIssueText(budgetDraft) : '保存时会校验目标版本；冲突不会自动重试。'}
          </p>
          {budgetWarning === 'soft' && (
            <p style={{ ...HINT, color: 'var(--dsw-alias-state-warn-primary)' }}>{goalBudgetIssue(Number(budgetDraft), goal.roundsUsed)}</p>
          )}
        </form>
      )}

      {feedback !== undefined && (
        <p
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          data-goal-feedback={feedback.tone}
          style={feedback.tone === 'error' ? ERROR_TEXT : { margin: 0, fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' }}
        >
          {feedback.text}
          {feedback.code !== undefined && <span style={{ ...MONO_TEXT, marginLeft: 6 }}>{feedback.code}</span>}
        </p>
      )}

      {blockers.length > 0 && (
        <section aria-label="阻塞记录">
          <h4 style={SECTION_TITLE}>
            <span>阻塞记录</span>
            <span style={MONO_TEXT}>{String(blockers.length)}</span>
          </h4>
          <ul style={{ margin: 0, padding: 0, listStyle: 'none' }}>
            {blockers.map((blocker, index) => (
              <li key={index} style={{ padding: '7px 0', borderTop: '1px solid ' + HAIRLINE, fontSize: 12, lineHeight: 1.45 }}>
                {blocker}
              </li>
            ))}
          </ul>
        </section>
      )}

      <div style={LEDGER_GRID}>
        <section aria-label="进度记录">
          <h4 style={SECTION_TITLE}>
            <span>进度记录</span>
            <span style={MONO_TEXT}>{String(progress.length)}</span>
          </h4>
          {progress.length === 0
            ? <p style={HINT}>尚无进度记录。</p>
            : <ul style={{ margin: 0, padding: 0, listStyle: 'none' }}>{progress.map(entry => <ProgressEntry key={entry.at + entry.note} entry={entry} />)}</ul>}
        </section>
        <section aria-label="验证证据">
          <h4 style={SECTION_TITLE}>
            <span>验证证据</span>
            <span style={MONO_TEXT}>{String(evidence.length)}</span>
          </h4>
          {evidence.length === 0
            ? <p style={HINT}>尚无验证证据。</p>
            : <ul style={{ margin: 0, padding: 0, listStyle: 'none' }}>{evidence.map(entry => <EvidenceEntry key={entry.at + entry.kind + entry.summary} entry={entry} />)}</ul>}
        </section>
      </div>
    </div>
  )
}

function budgetIssueText(draft: string): string {
  const value = Number(draft)
  if (draft.trim() === '' || !Number.isFinite(value)) return '请输入整数轮次预算。'
  if (!Number.isInteger(value) || value < GOAL_MIN_ROUNDS || value > GOAL_MAX_ROUNDS) {
    return '预算需在 ' + String(GOAL_MIN_ROUNDS) + '–' + String(GOAL_MAX_ROUNDS) + ' 轮之间。'
  }
  return '预算无效。'
}

function EmptyGoal(): ReactNode {
  return (
    <div data-goal-empty style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '8px 0 4px' }}>
      <div style={ROW}>
        <StatusDot color="var(--dsw-alias-label-tertiary)" pulse={false} />
        <strong style={{ fontSize: 14 }}>本会话没有持续目标</strong>
      </div>
      <p style={{ margin: 0, color: 'var(--dsw-alias-label-secondary)' }}>
        当你在对话中明确要求持续工作时，Agent 才会创建目标。读取不会启动续行。
      </p>
      <p style={HINT}>
        目标由 Agent 在你明确要求持续工作后创建；这个面板不会替你发起模型请求。
      </p>
    </div>
  )
}

function LoadingGoal(): ReactNode {
  return <p data-goal-loading style={{ ...HINT, padding: '8px 0' }}>正在读取目标…</p>
}

function ReadError({ failure, onRetry }: { readonly failure: GoalFailure; readonly onRetry: () => void }): ReactNode {
  return (
    <div data-goal-read-error style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '4px 0' }}>
      <p role="alert" style={ERROR_TEXT}>{failure.text}</p>
      {failure.code !== undefined && <span style={MONO_TEXT}>{failure.code}</span>}
      <div><Button size="sm" variant="outline" onClick={onRetry}>重新读取</Button></div>
    </div>
  )
}

function initialBudgetDraft(view: GoalView | undefined): string {
  const goal = view?.goal
  return goal === null || goal === undefined ? '' : String(goal.maxRounds)
}

export function GoalControl({ sessionId, useSession }: GoalControlProps): ReactNode {
  ensureGoalStyles()
  const running = useSession(session => session.running)
  const controller = useGoalController(sessionId, running)
  const [open, setOpen] = useState(false)
  const [budgetOpen, setBudgetOpen] = useState(false)
  const [budgetDraft, setBudgetDraft] = useState('')
  const [budgetWarning, setBudgetWarning] = useState<'hard' | 'soft' | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const budgetInputRef = useRef<HTMLInputElement>(null)
  const compact = useMediaQuery('(max-width: 720px)')

  const state = goalDisplayState(controller.view)
  const meta = statusMeta(state)
  const goal = controller.view?.goal ?? null
  const armed = controller.view?.driver?.armed === true
  const pendingRun = controller.view?.driver?.pendingRunId ?? null
  const availability = goalActionAvailability(controller.view)
  const primary: 'resume' | 'pause' | 'budget' | null = availability.resume
    ? 'resume'
    : availability.pause ? 'pause' : state === 'exhausted' && availability.budget ? 'budget' : null

  useEffect(() => {
    setOpen(false)
    setBudgetOpen(false)
    setBudgetDraft('')
    setBudgetWarning(null)
  }, [sessionId])

  useEffect(() => {
    if (!budgetOpen) return
    const frame = window.requestAnimationFrame(() => {
      budgetInputRef.current?.focus()
      budgetInputRef.current?.select()
    })
    return () => { window.cancelAnimationFrame(frame) }
  }, [budgetOpen])

  const openDetails = (): void => {
    setOpen(true)
    setBudgetOpen(false)
    setBudgetDraft(initialBudgetDraft(controller.view))
    setBudgetWarning(null)
    // Opening is a read. It never arms continuation, but it does refresh the
    // projection so a Session that changed while the tab was idle is current.
    controller.refresh()
  }

  const closeDetails = (): void => {
    setOpen(false)
    setBudgetOpen(false)
    setBudgetWarning(null)
    controller.clearFeedback()
  }

  const openBudget = (): void => {
    if (goal === null) return
    setBudgetDraft(String(goal.maxRounds))
    const valid = validBudgetDraft(String(goal.maxRounds), goal.roundsUsed)
    setBudgetWarning(valid === null ? null : valid)
    setBudgetOpen(true)
  }

  const cancelBudget = (): void => {
    setBudgetOpen(false)
    setBudgetWarning(null)
  }

  const saveBudget = (): void => {
    if (goal === null || controller.pending !== undefined) return
    const value = Number(budgetDraft)
    const warning = validBudgetDraft(budgetDraft, goal.roundsUsed)
    if (warning === 'hard') {
      setBudgetWarning('hard')
      return
    }
    setBudgetWarning(warning)
    void controller.control({
      goalId: goal.goalId,
      action: 'budget',
      expectedRevision: goal.revision,
      maxRounds: value,
    }).then(ok => {
      if (!ok) return
      setBudgetOpen(false)
      setBudgetWarning(null)
    })
  }

  const chipLabel = goal === null ? '目标' : compact ? meta.label : '目标 · ' + meta.label
  const chipTitle = goal === null
    ? '持续目标：无目标'
    : '持续目标：' + meta.label + (armed ? '，自动续行已开启' : '，自动续行未开启') + '，' + String(goal.roundsUsed) + '/' + String(goal.maxRounds) + ' 轮'

  const modalDescription = goal === null ? undefined : '查看续行状态与验证证据。'

  return (
    <>
      <Button
        ref={triggerRef}
        size="sm"
        variant="ghost"
        data-helm-goal-entry
        data-goal-session={sessionId}
        data-goal-status={state}
        data-goal-armed={armed ? 'true' : 'false'}
        data-goal-rounds={goal === null ? '' : String(goal.roundsUsed) + '/' + String(goal.maxRounds)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={chipTitle}
        title={chipTitle}
        onClick={openDetails}
        style={{ gap: 6, minWidth: 0, paddingInline: 8, color: 'var(--dsw-alias-label-secondary)' }}
      >
        <StatusDot color={meta.dot} pulse={armed && pendingRun !== null} />
        <span style={{ whiteSpace: 'nowrap' }}>{chipLabel}</span>
        {goal !== null && !compact && (
          <span style={{ ...MONO_TEXT, color: 'var(--dsw-alias-label-tertiary)' }}>
            {String(goal.roundsUsed)}/{String(goal.maxRounds)}
          </span>
        )}
      </Button>
      <Modal
        open={open}
        onClose={closeDetails}
        title="持续目标"
        closeLabel="关闭"
        description={modalDescription}
        footer={(
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, width: '100%' }}>
            <span style={HINT}>读取不会启动续行。</span>
            <Button size="sm" variant="outline" onClick={closeDetails} data-goal-close {...(primary === null ? { 'data-modal-autofocus': 'true' } : {})}>
              关闭
            </Button>
          </div>
        )}
        onKeyDownCapture={event => {
          if (!budgetOpen || event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          cancelBudget()
        }}
      >
        <div style={BODY} data-helm-goal-dialog data-goal-session={sessionId} data-goal-status={state}>
          {controller.view === undefined
            ? controller.readError === undefined
              ? <LoadingGoal />
              : <ReadError failure={controller.readError} onRetry={controller.refresh} />
            : controller.view.goal === null
              ? <EmptyGoal />
              : (
                <GoalDetails
                  view={controller.view}
                  state={state}
                  feedback={controller.feedback}
                  pending={controller.pending}
                  controller={controller}
                  budgetOpen={budgetOpen}
                  budgetDraft={budgetDraft}
                  budgetWarning={budgetWarning}
                  setBudgetDraft={value => {
                    setBudgetDraft(value)
                    setBudgetWarning(validBudgetDraft(value, goal?.roundsUsed ?? 0))
                  }}
                  openBudget={openBudget}
                  cancelBudget={cancelBudget}
                  saveBudget={saveBudget}
                  inputRef={budgetInputRef}
                  primary={budgetOpen ? null : primary}
                />
              )}
          {controller.readError !== undefined && controller.view !== undefined && (
            <ReadError failure={controller.readError} onRetry={controller.refresh} />
          )}
        </div>
      </Modal>
    </>
  )
}

/** 'hard' blocks submit; 'soft' allows a deliberate below-used budget. */
function validBudgetDraft(draft: string, roundsUsed: number): 'hard' | 'soft' | null {
  const value = Number(draft)
  if (draft.trim() === '' || !Number.isFinite(value) || !Number.isInteger(value) || value < GOAL_MIN_ROUNDS || value > GOAL_MAX_ROUNDS) {
    return 'hard'
  }
  return goalBudgetIssue(value, roundsUsed) === null ? null : 'soft'
}
