import { useCallback, useEffect, useRef, useState } from 'react'
import type { GoalControlInput, GoalView } from '../../shared/goal-contract.ts'
import { controlGoal, getGoal } from './api.ts'
import {
  controlSuccessText,
  describeGoalFailure,
  readFailure,
  type GoalFailure,
} from './display.ts'

export interface GoalFeedback {
  readonly tone: 'success' | 'error'
  readonly text: string
  readonly code?: string
  /** Revision named by a successful write; a later projection clears stale success. */
  readonly revision?: number
}

export interface GoalController {
  /** undefined until the first projection for the current Session arrives. */
  readonly view: GoalView | undefined
  readonly loading: boolean
  readonly readError: GoalFailure | undefined
  readonly feedback: GoalFeedback | undefined
  readonly pending: GoalControlInput['action'] | undefined
  refresh(): void
  clearFeedback(): void
  control(input: GoalControlInput): Promise<boolean>
}

interface SessionLoaded {
  readonly sessionId: string
  readonly view: GoalView
}
interface SessionFailure {
  readonly sessionId: string
  readonly failure: GoalFailure
}
interface SessionFeedback {
  readonly sessionId: string
  readonly feedback: GoalFeedback
}
interface SessionPending {
  readonly sessionId: string
  readonly action: GoalControlInput['action']
}

/**
 * Owns one Session's goal projection.
 *
 * - Every late response is checked against the live Session and a request
 *   ticket, so switching Sessions cannot apply an older projection.
 * - Mutations are synchronous-guarded: a second click cannot issue a second
 *   write while the first is in flight.
 * - Reads continue only while the page is visible; hiding the tab stops the
 *   timer and showing it refreshes immediately.
 * - A failed write is never retried automatically. A 409/revision conflict may
 *   trigger a safe read so the person sees the authoritative state before
 *   deciding whether to submit again.
 */
export function useGoalController(sessionId: string, running: boolean): GoalController {
  const [loaded, setLoaded] = useState<SessionLoaded>()
  const [readFailureState, setReadFailureState] = useState<SessionFailure>()
  const [feedbackState, setFeedbackState] = useState<SessionFeedback>()
  const [pendingState, setPendingState] = useState<SessionPending>()
  const [loading, setLoading] = useState(true)
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden')

  const mountedRef = useRef(true)
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const readingRef = useRef(false)
  const mutationRef = useRef(false)
  const mutationSeq = useRef(0)
  const readTicket = useRef(0)
  const readAbort = useRef<AbortController>()

  const load = useCallback(async (reason: string): Promise<void> => {
    void reason
    const target = sessionRef.current
    if (mutationRef.current || readingRef.current) return
    const ticket = ++readTicket.current
    const controller = new AbortController()
    readAbort.current = controller
    readingRef.current = true
    setLoading(true)
    try {
      // A stalled local request must not hold the poll loop forever. This
      // timeout is a read guard only; writes are never retried automatically.
      const next = await getGoal(target, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
      if (!mountedRef.current || sessionRef.current !== target || ticket !== readTicket.current) return
      setLoaded({ sessionId: target, view: next })
      setReadFailureState(current => current?.sessionId === target ? undefined : current)
      setFeedbackState(current => {
        if (current?.sessionId !== target || current.feedback.tone !== 'success') return current
        return current.feedback.revision === next.goal?.revision ? current : undefined
      })
    } catch (error) {
      if (controller.signal.aborted) return
      if (!mountedRef.current || sessionRef.current !== target || ticket !== readTicket.current) return
      setReadFailureState({ sessionId: target, failure: readFailure(error) })
    } finally {
      if (readTicket.current === ticket) {
        readingRef.current = false
        if (mountedRef.current && sessionRef.current === target) setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      readAbort.current?.abort()
      readTicket.current += 1
    }
  }, [])

  useEffect(() => {
    sessionRef.current = sessionId
    readTicket.current += 1
    mutationSeq.current += 1
    readAbort.current?.abort()
    readingRef.current = false
    mutationRef.current = false
    setLoaded(undefined)
    setReadFailureState(undefined)
    setFeedbackState(undefined)
    setPendingState(undefined)
    setLoading(true)
    void load('session')
  }, [sessionId, load])

  useEffect(() => {
    const onVisibility = (): void => {
      const next = document.visibilityState !== 'hidden'
      setVisible(next)
      if (next) void load('visible')
    }
    const onFocus = (): void => {
      if (document.visibilityState !== 'hidden') void load('focus')
    }
    const onOnline = (): void => { void load('online') }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', onFocus)
    window.addEventListener('online', onOnline)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('online', onOnline)
    }
  }, [load])

  // Active continuation changes the observable rounds without a DOM event;
  // a modest visible-only poll keeps the readings honest. No-goal Sessions are
  // checked far less often, and hidden tabs do not poll at all.
  useEffect(() => {
    if (!visible) return
    const delay = viewDelay(loaded?.sessionId === sessionId ? loaded.view : undefined, readFailureState?.sessionId === sessionId)
    const timer = window.setTimeout(() => { void load('poll') }, delay)
    return () => { window.clearTimeout(timer) }
  }, [visible, sessionId, loaded, readFailureState, load])

  const previousRunning = useRef(running)
  useEffect(() => {
    if (previousRunning.current === running) return
    previousRunning.current = running
    void load('activity')
  }, [running, load])

  const control = useCallback(async (input: GoalControlInput): Promise<boolean> => {
    if (mutationRef.current) return false
    const target = sessionRef.current
    const seq = ++mutationSeq.current
    mutationRef.current = true
    readTicket.current += 1
    readAbort.current?.abort()
    readingRef.current = false
    setLoading(false)
    setPendingState({ sessionId: target, action: input.action })
    setFeedbackState(current => current?.sessionId === target ? undefined : current)
    let next: GoalView | undefined
    let failure: GoalFailure | undefined
    try {
      next = await controlGoal(target, input)
    } catch (error) {
      failure = describeGoalFailure(error)
    }
    if (!mountedRef.current || seq !== mutationSeq.current || sessionRef.current !== target) return false
    mutationRef.current = false
    setPendingState(undefined)
    if (next !== undefined) {
      setLoaded({ sessionId: target, view: next })
      setReadFailureState(undefined)
      setFeedbackState({
        sessionId: target,
        feedback: {
          tone: 'success',
          text: controlSuccessText(input.action, next),
          ...(next.goal === null ? {} : { revision: next.goal.revision }),
        },
      })
      return true
    }
    if (failure !== undefined) {
      setFeedbackState({
        sessionId: target,
        feedback: {
          tone: 'error',
          text: failure.text,
          ...(failure.code === undefined ? {} : { code: failure.code }),
        },
      })
      if (failure.reconcile) void load('reconcile')
    }
    return false
  }, [load])

  const clearFeedback = useCallback((): void => {
    setFeedbackState(current => current?.sessionId === sessionRef.current ? undefined : current)
  }, [])

  const view = loaded?.sessionId === sessionId ? loaded.view : undefined
  return {
    view,
    loading,
    readError: readFailureState?.sessionId === sessionId ? readFailureState.failure : undefined,
    feedback: feedbackState?.sessionId === sessionId ? feedbackState.feedback : undefined,
    pending: pendingState?.sessionId === sessionId ? pendingState.action : undefined,
    refresh: () => { void load('manual') },
    clearFeedback,
    control,
  }
}

function viewDelay(view: GoalView | undefined, failed: boolean): number {
  if (failed) return 15_000
  if (view === undefined) return 700
  return view.goal === null ? 20_000 : 4_000
}
