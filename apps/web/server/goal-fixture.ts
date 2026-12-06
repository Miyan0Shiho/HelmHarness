/**
 * Test-only REST goal fixture. It exposes the same GoalView shape as the real
 * service so the browser exercises the production UI path without a model call.
 * It is deliberately independent of the DSH wire fixture: a Session id from
 * the REST bridge is enough to attach a goal.
 *
 * This is a controlled fixture, not a runtime. It proves UI behaviour and wire
 * shape; the real service/SQLite/driver path is verified separately.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type {
  GoalControlInput,
  GoalDriverAction,
  GoalDriverReport,
  GoalEvidence,
  GoalProgressEntry,
  GoalRecord,
  GoalStatus,
  GoalView,
} from '../shared/goal-contract.ts'

export interface GoalSeed {
  readonly goalId?: string
  readonly objective?: string
  readonly sourceRequest?: string
  readonly status?: GoalStatus
  readonly revision?: number
  readonly roundsUsed?: number
  readonly maxRounds?: number
  readonly createdAt?: number
  readonly updatedAt?: number
  readonly progress?: readonly GoalProgressEntry[]
  readonly blockers?: readonly string[]
  readonly evidence?: readonly GoalEvidence[]
  readonly completionSummary?: string | null
  readonly blockedReason?: string | null
  readonly armed?: boolean
  readonly pendingRunId?: string | null
  readonly lastAction?: GoalDriverAction
  readonly lastError?: string | null
  readonly lastEventAt?: number | null
}

export interface GoalRequestRecord {
  readonly kind: 'get' | 'control'
  readonly sessionId: string
  readonly at: number
  readonly action?: string
  readonly ok: boolean
  readonly status: number
}

export interface GoalRestFixture {
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>
  seed(sessionId: string, input?: GoalSeed): GoalRecord
  get(sessionId: string): GoalRecord | null
  view(sessionId: string): GoalView
  remove(sessionId: string): void
  setArmed(sessionId: string, armed: boolean): GoalRecord
  setLatency(sessionId: string, ms: number): void
  bumpRevision(sessionId: string): GoalRecord
  advanceRound(sessionId: string, count?: number): GoalRecord
  failNext(kind: 'get' | 'control', status?: number, code?: string): void
  readonly requests: readonly GoalRequestRecord[]
  counts(): { readonly get: number; readonly control: number }
  close(): void
}

interface Entry {
  goal: GoalRecord
  armed: boolean
  pendingRunId: string | null
  lastAction: GoalDriverAction
  lastError: string | null
  lastEventAt: number | null
}

const MAX_BODY = 100_000

const controlSchema = z.discriminatedUnion('action', [
  z.object({ goalId: z.string().min(1), action: z.enum(['resume', 'pause', 'stop']) }).strict(),
  z.object({
    goalId: z.string().min(1),
    action: z.literal('budget'),
    expectedRevision: z.number().int().positive(),
    maxRounds: z.number().int().min(1).max(1000),
  }).strict(),
])

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } })
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        rejectBody(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text === '') { resolveBody({}); return }
      try { resolveBody(JSON.parse(text) as unknown) } catch { rejectBody(new Error('invalid JSON')) }
    })
    req.on('error', rejectBody)
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function createGoalRestFixture(options: { readonly now?: () => number } = {}): GoalRestFixture {
  const clock = options.now ?? (() => Date.now())
  const entries = new Map<string, Entry>()
  const latencies = new Map<string, number>()
  const failures = new Map<'get' | 'control', { status: number; code: string }[]>()
  const requestLog: GoalRequestRecord[] = []

  function driverOf(entry: Entry): GoalDriverReport {
    return {
      goalId: entry.goal.goalId,
      sessionId: entry.goal.sessionId,
      armed: entry.armed,
      status: entry.goal.status,
      revision: entry.goal.revision,
      roundsUsed: entry.goal.roundsUsed,
      maxRounds: entry.goal.maxRounds,
      pendingRunId: entry.pendingRunId,
      lastAction: entry.lastAction,
      lastError: entry.lastError,
      lastEventAt: entry.lastEventAt,
    }
  }

  function viewOf(entry: Entry | undefined): GoalView {
    if (entry === undefined) return { goal: null, driver: null }
    return { goal: { ...entry.goal }, driver: driverOf(entry) }
  }

  function requireEntry(sessionId: string): Entry | undefined {
    return entries.get(sessionId)
  }

  function mutate(entry: Entry, patch: Partial<GoalRecord>): Entry {
    const at = clock()
    const next: Entry = {
      ...entry,
      goal: { ...entry.goal, ...patch, revision: entry.goal.revision + 1, updatedAt: at },
      lastEventAt: at,
    }
    entries.set(next.goal.sessionId, next)
    return next
  }

  function seed(sessionId: string, input: GoalSeed = {}): GoalRecord {
    const at = input.updatedAt ?? clock()
    const createdAt = input.createdAt ?? at - 60_000
    const goalId = input.goalId ?? 'goal-' + randomUUID().slice(0, 8)
    const status = input.status ?? 'active'
    const roundsUsed = input.roundsUsed ?? 2
    const maxRounds = input.maxRounds ?? 20
    const goal: GoalRecord = {
      goalId,
      sessionId,
      objective: input.objective ?? '把持续目标控制面板接到真实 DSH 前端',
      sourceRequest: input.sourceRequest ?? '用户明确要求持续推进这项工作',
      status,
      revision: input.revision ?? 3,
      roundsUsed,
      maxRounds,
      createdAt,
      updatedAt: at,
      progress: input.progress ?? [
        { at: at - 50_000, note: '已读取目标与控制接口，确认读取不会启动续行。' },
        { at: at - 20_000, note: '完成入口与按需详情，准备真实 DSH 渲染验证。' },
      ],
      blockers: input.blockers ?? [],
      evidence: input.evidence ?? [
        { at: at - 40_000, kind: 'test', summary: '受控 fixture 暴露 GET/control 与 GoalView 契约。', details: null },
      ],
      completionSummary: input.completionSummary ?? null,
      blockedReason: input.blockedReason ?? null,
    }
    const armed = input.armed ?? (status === 'active' && roundsUsed < maxRounds)
    const entry: Entry = {
      goal,
      armed,
      pendingRunId: input.pendingRunId ?? null,
      lastAction: input.lastAction ?? defaultAction(status, armed, roundsUsed, maxRounds),
      lastError: input.lastError ?? null,
      lastEventAt: input.lastEventAt ?? at,
    }
    entries.set(sessionId, entry)
    return { ...goal }
  }

  function setArmed(sessionId: string, armed: boolean): GoalRecord {
    const entry = requireEntry(sessionId)
    if (entry === undefined) throw new Error('goal fixture: no goal for ' + sessionId)
    const next = mutate(entry, {})
    next.armed = armed
    next.lastAction = armed ? (next.pendingRunId === null ? 'waiting' : 'running') : 'idle'
    return { ...next.goal }
  }

  function bumpRevision(sessionId: string): GoalRecord {
    const entry = requireEntry(sessionId)
    if (entry === undefined) throw new Error('goal fixture: no goal for ' + sessionId)
    return { ...mutate(entry, {}).goal }
  }

  function advanceRound(sessionId: string, count = 1): GoalRecord {
    const entry = requireEntry(sessionId)
    if (entry === undefined) throw new Error('goal fixture: no goal for ' + sessionId)
    if (entry.goal.status !== 'active') throw new Error('goal fixture: only active goals consume rounds')
    const roundsUsed = Math.min(entry.goal.maxRounds, entry.goal.roundsUsed + Math.max(1, count))
    const exhausted = roundsUsed >= entry.goal.maxRounds
    const next: Entry = {
      ...entry,
      goal: { ...entry.goal, roundsUsed, revision: entry.goal.revision + 1, updatedAt: clock() },
      armed: exhausted ? false : entry.armed,
      pendingRunId: null,
      lastAction: exhausted ? 'budget-exhausted' : 'waiting',
      lastEventAt: clock(),
    }
    entries.set(sessionId, next)
    return { ...next.goal }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const match = /^\/api\/sessions\/([^/]+)\/goal(\/control)?$/u.exec(url.pathname)
    if (match === null) return false
    const sessionId = decodeURIComponent(match[1] ?? '')
    const control = match[2] !== undefined
    const method = req.method ?? 'GET'
    const latency = latencies.get(sessionId) ?? 0

    if (!control && method !== 'GET') {
      sendError(res, 405, 'METHOD_NOT_ALLOWED', 'GET required')
      return true
    }
    if (control && method !== 'POST') {
      sendError(res, 405, 'METHOD_NOT_ALLOWED', 'POST required')
      return true
    }

    if (latency > 0) await sleep(latency)
    const kind: 'get' | 'control' = control ? 'control' : 'get'
    const queued = failures.get(kind)
    const failure = queued?.shift()
    if (failure !== undefined) {
      requestLog.push({ kind, sessionId, at: clock(), ok: false, status: failure.status })
      sendError(res, failure.status, failure.code, 'controlled goal fixture failure')
      return true
    }

    const entry = requireEntry(sessionId)
    if (entry === undefined) {
      if (!control) {
        requestLog.push({ kind, sessionId, at: clock(), ok: true, status: 200 })
        sendJson(res, 200, { goal: null, driver: null } satisfies GoalView)
        return true
      }
      requestLog.push({ kind, sessionId, at: clock(), ok: false, status: 404 })
      sendError(res, 404, 'GOAL_NOT_FOUND', 'Goal not found in this session.')
      return true
    }

    if (!control) {
      requestLog.push({ kind, sessionId, at: clock(), ok: true, status: 200 })
      sendJson(res, 200, viewOf(entry))
      return true
    }

    let body: unknown
    try { body = await readBody(req) } catch {
      requestLog.push({ kind, sessionId, at: clock(), ok: false, status: 400 })
      sendError(res, 400, 'GOAL_INPUT_INVALID', 'Invalid JSON body')
      return true
    }
    const parsed = controlSchema.safeParse(body)
    if (!parsed.success) {
      requestLog.push({ kind, sessionId, at: clock(), ok: false, status: 400 })
      sendError(res, 400, 'GOAL_INPUT_INVALID', 'Request fields are invalid.')
      return true
    }
    const input: GoalControlInput = parsed.data
    if (input.goalId !== entry.goal.goalId) {
      requestLog.push({ kind, sessionId, at: clock(), action: input.action, ok: false, status: 404 })
      sendError(res, 404, 'GOAL_NOT_FOUND', 'Goal not found in this session.')
      return true
    }

    if (input.action === 'budget') {
      if (input.expectedRevision !== entry.goal.revision) {
        requestLog.push({ kind, sessionId, at: clock(), action: input.action, ok: false, status: 409 })
        sendError(res, 409, 'GOAL_REVISION_CONFLICT', 'The goal changed since it was read; fetch it again.')
        return true
      }
      const maxRounds = input.maxRounds
      const next: Entry = {
        ...entry,
        goal: { ...entry.goal, maxRounds, revision: entry.goal.revision + 1, updatedAt: clock() },
        lastAction: entry.lastAction === 'budget-exhausted' && maxRounds > entry.goal.roundsUsed ? 'idle' : entry.lastAction,
        lastEventAt: clock(),
      }
      entries.set(sessionId, next)
      requestLog.push({ kind, sessionId, at: clock(), action: input.action, ok: true, status: 200 })
      sendJson(res, 200, viewOf(next))
      return true
    }

    if (input.action === 'resume' && entry.goal.status === 'complete') {
      requestLog.push({ kind, sessionId, at: clock(), action: input.action, ok: false, status: 409 })
      sendError(res, 409, 'GOAL_TRANSITION_INVALID', 'A completed goal cannot be resumed.')
      return true
    }

    const at = clock()
    let next: Entry = entry
    if (input.action === 'resume') {
      next = {
        ...entry,
        goal: { ...entry.goal, status: 'active', blockedReason: null, revision: entry.goal.revision + 1, updatedAt: at },
        armed: entry.goal.roundsUsed < entry.goal.maxRounds,
        pendingRunId: null,
        lastAction: entry.goal.roundsUsed < entry.goal.maxRounds ? 'armed' : 'budget-exhausted',
        lastError: null,
        lastEventAt: at,
      }
    } else if (input.action === 'pause') {
      next = {
        ...entry,
        goal: { ...entry.goal, status: entry.goal.status === 'complete' ? 'complete' : 'paused', revision: entry.goal.revision + 1, updatedAt: at },
        armed: false,
        pendingRunId: null,
        lastAction: 'paused',
        lastEventAt: at,
      }
    } else {
      next = {
        ...entry,
        goal: { ...entry.goal, status: entry.goal.status === 'complete' ? 'complete' : 'paused', revision: entry.goal.revision + 1, updatedAt: at },
        armed: false,
        pendingRunId: null,
        lastAction: 'stopped',
        lastEventAt: at,
      }
    }
    entries.set(sessionId, next)
    requestLog.push({ kind, sessionId, at, action: input.action, ok: true, status: 200 })
    sendJson(res, 200, viewOf(next))
    return true
  }

  return {
    handle,
    seed,
    get(sessionId) {
      const entry = requireEntry(sessionId)
      return entry === undefined ? null : { ...entry.goal }
    },
    view(sessionId) {
      return viewOf(requireEntry(sessionId))
    },
    remove(sessionId) {
      entries.delete(sessionId)
      latencies.delete(sessionId)
    },
    setArmed,
    setLatency(sessionId, ms) {
      if (ms <= 0) latencies.delete(sessionId)
      else latencies.set(sessionId, ms)
    },
    bumpRevision,
    advanceRound,
    failNext(kind, status = 503, code = 'SERVICE_UNAVAILABLE') {
      const queue = failures.get(kind) ?? []
      queue.push({ status, code })
      failures.set(kind, queue)
    },
    get requests() { return [...requestLog] },
    counts() {
      return {
        get: requestLog.filter(row => row.kind === 'get').length,
        control: requestLog.filter(row => row.kind === 'control').length,
      }
    },
    close() {
      entries.clear()
      latencies.clear()
      failures.clear()
      requestLog.length = 0
    },
  }
}

function defaultAction(status: GoalStatus, armed: boolean, roundsUsed: number, maxRounds: number): GoalDriverAction {
  if (status === 'complete') return 'completed'
  if (status === 'blocked') return 'blocked'
  if (status === 'paused') return 'paused'
  if (roundsUsed >= maxRounds) return 'budget-exhausted'
  return armed ? 'waiting' : 'idle'
}
