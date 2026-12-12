/**
 * REST client for the frozen HelmHarness service contract. Every response is
 * parsed with Zod; no fixture data or DSH internals are used here.
 */
import { z } from 'zod'

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(jsonValueSchema),
  z.record(z.string(), jsonValueSchema),
]))

export type JsonPrimitive = string | number | boolean | null
export type JsonObject = { [key: string]: JsonValue }
export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject

export const sessionRecordSchema = z.object({
  sessionId: z.string(),
  cwd: z.string(),
  title: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
}).passthrough()
export type SessionRecord = z.infer<typeof sessionRecordSchema>

export const runSchema = z.object({
  runId: z.string(),
  sessionId: z.string(),
  requestId: z.string(),
  status: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
}).passthrough()
export type RunRecord = z.infer<typeof runSchema>

export const approvalSchema = z.object({
  approvalId: z.string(),
  runId: z.string(),
  sessionId: z.string(),
  toolCallId: z.string(),
  toolName: z.string(),
  input: jsonValueSchema,
  createdAt: z.number(),
}).passthrough()
export type ApprovalRequest = z.infer<typeof approvalSchema>

export const activitySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('idle') }).strict(),
  z.object({ kind: z.literal('run'), run: runSchema }).strict(),
  z.object({ kind: z.literal('compaction'), compactionId: z.string() }).strict(),
])
export type SessionActivity = z.infer<typeof activitySchema>

export const sessionViewSchema = z.object({
  session: sessionRecordSchema,
  messages: z.array(z.unknown()),
  checkpoint: z.unknown().nullable(),
  approvals: z.array(approvalSchema),
  activity: activitySchema,
  /** Optional durable event cursor; when present, a stream resumes after it instead of replaying from zero. */
  lastSeq: z.number().int().nonnegative().optional(),
}).passthrough()
export type SessionView = z.infer<typeof sessionViewSchema>

export const serviceInfoSchema = z.object({
  demo: z.boolean(),
  configured: z.boolean(),
  model: z.string(),
  defaultWorkspace: z.string(),
}).strict()
export type ServiceInfo = z.infer<typeof serviceInfoSchema>

export const providerSettingsSchema = z.object({
  baseUrl: z.string(),
  model: z.string(),
  reasoningEffort: z.string(),
  contextWindow: z.number(),
  maxOutputTokens: z.number(),
}).passthrough()
export type ProviderSettings = z.infer<typeof providerSettingsSchema>

export const settingsSchema = z.object({
  provider: providerSettingsSchema,
  hasApiKey: z.boolean(),
  credentialSource: z.string(),
}).strict()
export type SettingsView = z.infer<typeof settingsSchema>

export interface SettingsUpdate {
  readonly provider?: Partial<ProviderSettings>
  readonly apiKey?: string | null
}

const errorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }).strict(),
}).strict()

export const streamRecordSchema = z.object({
  seq: z.number(),
  event: z.unknown(),
}).passthrough()
export type StreamRecord = z.infer<typeof streamRecordSchema>

export class HarnessApiError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'HarnessApiError'
    this.code = code
    this.status = status
  }
}

async function request<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init?.headers,
    },
    credentials: 'same-origin',
  })
  const text = await response.text()
  let body: unknown
  try {
    body = text === '' ? null : JSON.parse(text)
  } catch {
    throw new HarnessApiError('invalid-json', 'Service returned invalid JSON', response.status)
  }
  if (!response.ok) {
    const parsed = errorBodySchema.safeParse(body)
    throw new HarnessApiError(
      parsed.success ? parsed.data.error.code : 'http-' + String(response.status),
      parsed.success ? parsed.data.error.message : 'Service request failed',
      response.status,
    )
  }
  return schema.parse(body)
}

export function getInfo(signal?: AbortSignal): Promise<ServiceInfo> {
  return request('/api/info', serviceInfoSchema, { signal })
}

export function getSettings(signal?: AbortSignal): Promise<SettingsView> {
  return request('/api/settings', settingsSchema, { signal })
}

export function putSettings(update: SettingsUpdate): Promise<SettingsView> {
  return request('/api/settings', settingsSchema, {
    method: 'PUT',
    body: JSON.stringify(update),
  })
}

export function listSessions(signal?: AbortSignal): Promise<SessionRecord[]> {
  return request('/api/sessions', z.array(sessionRecordSchema), { signal })
}

export function createSession(input: { cwd?: string; title?: string }): Promise<SessionRecord> {
  return request('/api/sessions', sessionRecordSchema, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function getSession(sessionId: string, signal?: AbortSignal): Promise<SessionView> {
  return request('/api/sessions/' + encodeURIComponent(sessionId), sessionViewSchema, { signal })
}

export function cancelSession(sessionId: string): Promise<{ ok: true }> {
  return request('/api/sessions/' + encodeURIComponent(sessionId) + '/cancel', z.object({ ok: z.literal(true) }), {
    method: 'POST',
    body: '{}',
  })
}

export function compactSession(sessionId: string, requestId: string): Promise<{ compactionId: string }> {
  return request('/api/sessions/' + encodeURIComponent(sessionId) + '/compact', z.object({ compactionId: z.string() }), {
    method: 'POST',
    body: JSON.stringify({ requestId }),
  })
}

export function decideApproval(approvalId: string, decision: 'approve' | 'deny'): Promise<{ ok: true }> {
  return request('/api/approvals/' + encodeURIComponent(approvalId), z.object({ ok: z.literal(true) }), {
    method: 'POST',
    body: JSON.stringify({ decision }),
  })
}

export function streamPath(sessionId: string, after = 0): string {
  return '/api/sessions/' + encodeURIComponent(sessionId) + '/stream?after=' + String(after)
}

export const workflowViewSchema = z.object({
  profile: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('work') }),
    z.object({ kind: z.literal('review'), headCommit: z.string(), baseCommit: z.string().nullable(), files: z.array(z.string()) }),
  ]),
  lineage: z.unknown(),
  execution: z.object({ mode: z.string(), network: z.string() }),
})
export function getWorkflow(sessionId: string, signal?: AbortSignal) {
  return request('/api/sessions/' + encodeURIComponent(sessionId) + '/workflow', workflowViewSchema, { signal })
}
export function steerSession(sessionId: string, runId: string, requestId: string, text: string) {
  return request('/api/sessions/' + encodeURIComponent(sessionId) + '/steer', z.object({ runId: z.string(), duplicate: z.boolean() }), {
    method: 'POST', body: JSON.stringify({ runId, requestId, text }),
  })
}
export function forkSession(sessionId: string, worktree: boolean) {
  return request('/api/sessions/' + encodeURIComponent(sessionId) + '/fork', sessionRecordSchema, {
    method: 'POST', body: JSON.stringify({ worktree }),
  })
}
export function startReview(sessionId: string, target: { kind: 'uncommitted' } | { kind: 'commit'; commit: string } | { kind: 'base'; base: string }) {
  return request('/api/sessions/' + encodeURIComponent(sessionId) + '/review', z.object({ session: sessionRecordSchema, run: runSchema }), {
    method: 'POST', body: JSON.stringify({ target }),
  })
}
