/** REST client for HelmHarness long-term memory settings and session audit. */
import { z } from 'zod'

export class MemoryApiError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'MemoryApiError'
    this.code = code
    this.status = status
  }
}

const MemoryIdentitySchema = z.object({
  userId: z.string(),
  agentId: z.string(),
})

const MemoryScopeSchema = MemoryIdentitySchema.extend({
  projectScope: z.string(),
})

const MemoryConfigSchema = z.object({
  enabled: z.boolean(),
  generate: z.boolean(),
  use: z.boolean(),
  maxSessionsPerRun: z.number(),
  maxSessionAgeDays: z.number(),
  minSessionIdleHours: z.number(),
  maxSummariesForConsolidation: z.number(),
  maxUnusedDays: z.number(),
  concurrency: z.number(),
  leaseSeconds: z.number(),
  retryDelaySeconds: z.number(),
  maxRolloutBytes: z.number(),
  maxSummaryBytes: z.number(),
  maxSearchResults: z.number(),
})

const PipelineReportSchema = z.object({
  skipped: z.enum(['disabled', 'no_model', 'aborted']).optional(),
  claimed: z.number(),
  withOutput: z.number(),
  noOutput: z.number(),
  failed: z.number(),
  phase2: z.string(),
  scopesUpdated: z.number(),
  scopeReports: z.record(z.string(), z.string()),
})

const MemoryStatusSchema = z.object({
  config: MemoryConfigSchema,
  identity: MemoryIdentitySchema,
  running: z.boolean(),
  counts: z.object({
    outputs: z.number(),
    notes: z.number(),
    scopes: z.number(),
  }),
  lastReport: PipelineReportSchema.nullable(),
  lastError: z.string().nullable(),
})

const Stage1OutputSchema = z.object({
  sessionId: z.string(),
  cwd: z.string(),
  userId: z.string(),
  agentId: z.string(),
  projectScope: z.string(),
  sourceSessionId: z.string().nullable(),
  provenance: z.enum(['extracted', 'user_edited']),
  sourceUpdatedAt: z.number(),
  generatedAt: z.number(),
  slug: z.string(),
  fileName: z.string(),
  summary: z.string(),
  usageCount: z.number(),
  lastUsage: z.number().nullable(),
})

const SourceQuoteSchema = z.object({
  messageIndex: z.number(),
  text: z.string(),
})

const OutputDetailSchema = z.object({
  output: Stage1OutputSchema,
  sourceQuotes: z.array(SourceQuoteSchema),
})

const MemoryNoteSchema = z.object({
  noteId: z.string(),
  userId: z.string(),
  agentId: z.string(),
  projectScope: z.string(),
  kind: z.enum(['remember', 'forget', 'correct']),
  provenance: z.enum(['user_note', 'agent_recorded']),
  text: z.string(),
  userQuote: z.string().nullable(),
  sessionId: z.string().nullable(),
  createdAt: z.number(),
})

const StoredSummarySchema = z.object({
  scope: MemoryScopeSchema,
  scopeKey: z.string(),
  text: z.string(),
  inputSignature: z.string(),
  generatedAt: z.number(),
})

const AuditEntrySchema = z.object({
  eventId: z.string(),
  sessionId: z.string(),
  runId: z.string().nullable(),
  scopeKey: z.string(),
  kind: z.enum(['injected', 'read', 'search', 'cited', 'note']),
  targetId: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()),
  createdAt: z.number(),
})

const SessionMemoryViewSchema = z.object({
  sessionId: z.string(),
  scope: MemoryScopeSchema,
  flags: z.object({
    use: z.boolean(),
    generate: z.boolean(),
  }),
  summary: StoredSummarySchema.nullable(),
  audit: z.object({
    injections: z.array(AuditEntrySchema),
    reads: z.array(AuditEntrySchema),
    citations: z.array(AuditEntrySchema),
    searches: z.array(AuditEntrySchema),
    notes: z.array(AuditEntrySchema),
  }),
})

const SessionSummarySchema = z.object({
  sessionId: z.string(),
  cwd: z.string(),
  title: z.string().nullable(),
})

export type MemoryConfig = z.infer<typeof MemoryConfigSchema>
export type MemoryStatusView = z.infer<typeof MemoryStatusSchema>
export type Stage1Output = z.infer<typeof Stage1OutputSchema>
export type OutputDetail = z.infer<typeof OutputDetailSchema>
export type MemoryNote = z.infer<typeof MemoryNoteSchema>
export type StoredSummary = z.infer<typeof StoredSummarySchema>
export type SessionMemoryView = z.infer<typeof SessionMemoryViewSchema>
export type PipelineReport = z.infer<typeof PipelineReportSchema>
export type SessionSummary = z.infer<typeof SessionSummarySchema>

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
  let parsedBody: unknown
  try {
    parsedBody = text === '' ? null : JSON.parse(text)
  } catch {
    throw new MemoryApiError('invalid-json', '服务返回了无法解析的响应', response.status)
  }
  if (!response.ok) {
    const err = z.object({ error: z.object({ code: z.string(), message: z.string() }) }).safeParse(parsedBody)
    if (err.success) throw new MemoryApiError(err.data.error.code, err.data.error.message, response.status)
    throw new MemoryApiError('http-' + String(response.status), '长期记忆请求失败', response.status)
  }
  const checked = schema.safeParse(parsedBody)
  if (!checked.success) throw new MemoryApiError('invalid-response', '服务返回的记忆数据格式无效', response.status)
  return checked.data
}

export function describeMemoryError(error: unknown): string {
  if (error instanceof MemoryApiError) return error.message + ' (' + error.code + ')'
  return error instanceof Error ? error.message : String(error)
}

export function getMemoryStatus(signal?: AbortSignal): Promise<MemoryStatusView> {
  return request('/api/memory/status', MemoryStatusSchema, signal === undefined ? undefined : { signal })
}

export function updateMemoryConfig(patch: Partial<MemoryConfig>): Promise<MemoryConfig> {
  return request('/api/memory/config', MemoryConfigSchema, {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
}

export function listSessions(signal?: AbortSignal): Promise<SessionSummary[]> {
  return request('/api/sessions', z.array(SessionSummarySchema), signal === undefined ? undefined : { signal })
}

export function getSessionMemory(sessionId: string, signal?: AbortSignal): Promise<SessionMemoryView> {
  return request('/api/sessions/' + encodeURIComponent(sessionId) + '/memory', SessionMemoryViewSchema, signal === undefined ? undefined : { signal })
}

export function updateSessionMemoryFlags(sessionId: string, flags: { use?: boolean; generate?: boolean }): Promise<SessionMemoryView> {
  return request('/api/sessions/' + encodeURIComponent(sessionId) + '/memory', SessionMemoryViewSchema, {
    method: 'PUT',
    body: JSON.stringify(flags),
  })
}

export function listMemoryOutputs(sessionId?: string, signal?: AbortSignal): Promise<{ outputs: Stage1Output[] }> {
  const qs = sessionId !== undefined && sessionId !== '' ? '?sessionId=' + encodeURIComponent(sessionId) : ''
  return request('/api/memory/outputs' + qs, z.object({ outputs: z.array(Stage1OutputSchema) }), signal === undefined ? undefined : { signal })
}

export function getMemoryOutputDetail(sessionId: string): Promise<OutputDetail> {
  return request('/api/memory/outputs/' + encodeURIComponent(sessionId), OutputDetailSchema)
}

export function editMemoryOutput(sessionId: string, summary: string): Promise<{ output: Stage1Output }> {
  return request('/api/memory/outputs/' + encodeURIComponent(sessionId), z.object({ output: Stage1OutputSchema }), {
    method: 'PUT',
    body: JSON.stringify({ summary }),
  })
}

export function deleteMemoryOutput(sessionId: string): Promise<{ deleted: boolean }> {
  return request('/api/memory/outputs/' + encodeURIComponent(sessionId), z.object({ deleted: z.boolean() }), {
    method: 'DELETE',
  })
}

export function listMemoryNotes(sessionId?: string, signal?: AbortSignal): Promise<{ notes: MemoryNote[] }> {
  const qs = sessionId !== undefined && sessionId !== '' ? '?sessionId=' + encodeURIComponent(sessionId) : ''
  return request('/api/memory/notes' + qs, z.object({ notes: z.array(MemoryNoteSchema) }), signal === undefined ? undefined : { signal })
}

export function addMemoryNote(input: {
  kind: 'remember' | 'correct' | 'forget'
  text: string
  scope: 'project' | 'global'
  sessionId?: string
}): Promise<{ note: MemoryNote }> {
  return request('/api/memory/notes', z.object({ note: MemoryNoteSchema }), {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function retractMemoryNote(noteId: string): Promise<{ retracted: boolean }> {
  return request('/api/memory/notes/' + encodeURIComponent(noteId), z.object({ retracted: z.boolean() }), {
    method: 'DELETE',
  })
}

export function triggerConsolidation(sessionId?: string): Promise<PipelineReport> {
  return request('/api/memory/consolidate', PipelineReportSchema, {
    method: 'POST',
    body: JSON.stringify({
      forceIdle: true,
      ...(sessionId !== undefined && sessionId !== '' ? { sessionId } : {}),
    }),
  })
}

export function deleteAllMemories(): Promise<{ ok: boolean }> {
  return request('/api/memory', z.object({ ok: z.boolean() }), {
    method: 'DELETE',
  })
}
