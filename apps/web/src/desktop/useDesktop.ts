import { useCallback, useEffect, useRef, useState } from 'react'
import type { DesktopControlActionKind, DesktopPermissionsView } from '../../shared/desktop-contract.ts'
import { controlDesktop, probeDesktopPermissions, readDesktop, type DesktopSnapshot } from './api.ts'

export type DesktopOperation = DesktopControlActionKind | 'recover' | 'permissions'
interface PermissionSample { readonly value: DesktopPermissionsView; readonly at: number; readonly generation: number }
interface Feedback { readonly text: string; readonly revision: number; readonly generation: number }

const SUCCESS: Record<Exclude<DesktopOperation, 'permissions'>, string> = {
  take: '桌面已交给你控制。', release: '桌面已交还 Agent。',
  release_inputs: '按住的键与按钮已释放。', recover: '连接已重置，下次使用时重新连接。',
}

export function useDesktop(sessionId: string, open: boolean) {
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null)
  const [permissions, setPermissions] = useState<PermissionSample | null>(null)
  const [pending, setPending] = useState<DesktopOperation | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [uncertain, setUncertain] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const current = useRef(sessionId)
  const epoch = useRef(0)
  if (current.current !== sessionId) { current.current = sessionId; epoch.current += 1 }
  const ticket = useRef(0)
  const readAbort = useRef<AbortController | null>(null)
  const writing = useRef(false)
  const mounted = useRef(true)
  const visible = useRef(open)
  visible.current = open

  const refresh = useCallback(async (): Promise<void> => {
    const owner = sessionId
    const generation = epoch.current
    const serial = ++ticket.current
    readAbort.current?.abort()
    const abort = new AbortController()
    readAbort.current = abort
    try {
      const next = await readDesktop(owner, AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]))
      if (!mounted.current || current.current !== owner || generation !== epoch.current || serial !== ticket.current) return
      setSnapshot(next)
      setError(null)
      setActionError(null)
      setUncertain(false)
      setFeedback(previous => previous !== null && next.manager.revision > previous.revision ? null : previous)
    } catch (failure) {
      if (abort.signal.aborted || !mounted.current || current.current !== owner || generation !== epoch.current || serial !== ticket.current) return
      setError(failure instanceof Error ? failure.message : '无法读取桌面状态。')
      setUncertain(true)
    } finally {
      if (readAbort.current === abort) readAbort.current = null
    }
  }, [sessionId])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; ++ticket.current; readAbort.current?.abort() }
  }, [])

  useEffect(() => {
    ++ticket.current
    readAbort.current?.abort()
    setSnapshot(null); setPermissions(null); setError(null); setActionError(null); setFeedback(null); setUncertain(false)
  }, [sessionId])

  useEffect(() => {
    if (!open) { ++ticket.current; readAbort.current?.abort(); setSnapshot(null); setFeedback(null); return }
    const update = (): void => {
      if (document.visibilityState === 'visible' && !writing.current && readAbort.current === null) void refresh()
    }
    update()
    const timer = window.setInterval(update, 2000)
    window.addEventListener('focus', update)
    window.addEventListener('online', update)
    document.addEventListener('visibilitychange', update)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', update)
      window.removeEventListener('online', update)
      document.removeEventListener('visibilitychange', update)
      ++ticket.current; readAbort.current?.abort()
    }
  }, [open, refresh])

  const perform = async (operation: DesktopOperation): Promise<void> => {
    if (writing.current) return
    writing.current = true
    const owner = sessionId
    const generation = epoch.current
    ++ticket.current; readAbort.current?.abort()
    setPending(operation); setError(null); setActionError(null); setFeedback(null)
    try {
      if (operation === 'permissions') {
        const value = await probeDesktopPermissions(owner)
        if (mounted.current && current.current === owner && generation === epoch.current) setPermissions({ value, at: Date.now(), generation })
        if (mounted.current && current.current === owner && generation === epoch.current) await refresh()
      } else {
        const next = await controlDesktop(owner, operation)
        if (!mounted.current || current.current !== owner || generation !== epoch.current) return
        if (visible.current) setSnapshot(next)
        setUncertain(false)
        if (operation === 'recover') setPermissions(null)
        setFeedback({ text: SUCCESS[operation], revision: next.manager.revision, generation })
      }
    } catch (failure) {
      if (mounted.current && current.current === owner && generation === epoch.current) {
        setActionError(failure instanceof Error ? failure.message : '桌面操作未完成，请重新读取状态。')
        setUncertain(true)
      }
    } finally {
      writing.current = false
      if (mounted.current) setPending(null)
    }
  }

  const owned = snapshot?.session.sessionId === sessionId ? snapshot : null
  return { snapshot: owned, permissions: permissions?.generation === epoch.current ? permissions : null,
    pending, error: actionError ?? error, uncertain,
    feedback: feedback?.generation === epoch.current ? feedback.text : null,
    refresh: () => { setActionError(null); void refresh() }, perform: (operation: DesktopOperation) => { void perform(operation) } }
}
