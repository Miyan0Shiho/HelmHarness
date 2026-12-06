/**
 * REST client for the persistent-goal endpoints. Every response and error body
 * crosses a Zod boundary; the production service owns the frozen wire shape.
 *
 * There is deliberately no create call here: the UI never asks a model to
 * create a goal. create_goal is a user-authorized Agent tool.
 */
import { z } from 'zod'
import type {
  GoalControlInput,
  GoalDriverAction,
  GoalEvidence,
  GoalProgressEntry,
  GoalRecord,
  GoalStatus,
  GoalView,
} from '../../shared/goal-contract.ts'

const goalStatusSchema = z.enum(['active', 'paused', 'blocked', 'complete'])

const progressSchema: z.ZodType<GoalProgressEntry> = z.object({
  at: z.number().finite(),
  note: z.string(),
}).passthrough()

const evidenceSchema: z.ZodType<GoalEvidence> = z.object({
  at: z.number().finite(),
  kind: z.string(),
  summary: z.string(),
  details: z.string().nullable(),
}).passthrough()

const goalRecordSchema: z.ZodType<GoalRecord> = z.object({
  goalId: z.string(),
  sessionId: z.string(),
  objective: z.string(),
  sourceRequest: z.string(),
  status: goalStatusSchema,
  revision: z.number().int().min(1),
  roundsUsed: z.number().int().nonnegative(),
  maxRounds: z.number().int().positive(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
  progress: z.array(progressSchema),
  blockers: z.array(z.string()),
  evidence: z.array(evidenceSchema),
  completionSummary: z.string().nullable(),
  blockedReason: z.string().nullable(),
}).passthrough()

const driverActionSchema = z.enum([
  'idle', 'armed', 'waiting', 'running', 'retry', 'paused', 'stopped',
  'cancelled', 'completed', 'blocked', 'budget-exhausted', 'failed',
]) satisfies z.ZodType<GoalDriverAction>

const driverSchema = z.object({
  goalId: z.string(),
  sessionId: z.string(),
  armed: z.boolean(),
  status: goalStatusSchema,
  revision: z.number().int().min(1),
  roundsUsed: z.number().int().nonnegative(),
  maxRounds: z.number().int().positive(),
  pendingRunId: z.string().nullable(),
  lastAction: driverActionSchema,
  lastError: z.string().nullable(),
  lastEventAt: z.number().finite().nullable(),
}).passthrough()

export const goalViewSchema: z.ZodType<GoalView> = z.object({
  goal: goalRecordSchema.nullable(),
  driver: driverSchema.nullable(),
}).passthrough()

const errorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }).strict(),
}).strict()

export class GoalApiError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'GoalApiError'
    this.code = code
    this.status = status
  }
}

function endpoint(sessionId: string): string {
  return '/api/sessions/' + encodeURIComponent(sessionId) + '/goal'
}

async function request<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(path, {
      ...init,
      headers: {
        ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...init?.headers,
      },
      credentials: 'same-origin',
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new GoalApiError('NETWORK_ERROR', '无法连接本地服务。', 0)
  }
  const text = await response.text()
  let body: unknown
  try {
    body = text === '' ? null : JSON.parse(text)
  } catch {
    throw new GoalApiError('INVALID_JSON', '目标服务返回了无法解析的响应。', response.status)
  }
  if (!response.ok) {
    const parsed = errorBodySchema.safeParse(body)
    throw new GoalApiError(
      parsed.success ? parsed.data.error.code : 'HTTP_' + String(response.status),
      parsed.success ? parsed.data.error.message : '目标请求失败。',
      response.status,
    )
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    throw new GoalApiError('INVALID_RESPONSE', '目标服务的响应不符合接口约定。', response.status)
  }
  return parsed.data
}

/** Read-only projection. This never arms or resumes continuation. */
export function getGoal(sessionId: string, signal?: AbortSignal): Promise<GoalView> {
  return request(endpoint(sessionId), goalViewSchema, { signal })
}

/** Explicit user control; the caller must decide how to present a failed write. */
export function controlGoal(sessionId: string, input: GoalControlInput): Promise<GoalView> {
  return request(endpoint(sessionId) + '/control', goalViewSchema, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}
