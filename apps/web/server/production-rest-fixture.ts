/**
 * Test-only production REST fixture for the control-plane plugin. It exposes
 * the frozen service contract over HTTP and creates matching DSH sessions in
 * the local wire fixture so native navigation can open them. It is not imported
 * by the production plugin and is not a production runtime.
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { FixtureBackend } from './fixture-backend.ts'
import type { JsonObject, JsonValue } from './contracts.ts'

interface SessionRecord {
  sessionId: string
  cwd: string
  title: string | null
  createdAt: number
  updatedAt: number
}

interface RunRecord {
  runId: string
  sessionId: string
  requestId: string
  status: string
  createdAt: number
  updatedAt: number
}

interface ApprovalRequest {
  approvalId: string
  runId: string
  sessionId: string
  toolCallId: string
  toolName: string
  input: JsonValue
  createdAt: number
}

type Activity =
  | { kind: 'idle' }
  | { kind: 'run'; run: RunRecord }
  | { kind: 'compaction'; compactionId: string }

interface SessionView {
  session: SessionRecord
  messages: unknown[]
  checkpoint: JsonObject | null
  approvals: ApprovalRequest[]
  activity: Activity
}

interface SettingsView {
  provider: {
    baseUrl: string
    model: string
    reasoningEffort: string
    contextWindow: number
    maxOutputTokens: number
  }
  hasApiKey: boolean
  credentialSource: string
}

export interface ProductionRestFixture {
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>
  close(): void
}

interface RestSession {
  record: SessionRecord
  view: SessionView
}

const MAX_BODY = 1_000_000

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

function record(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? Reflect.get(value, key) : undefined
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export interface ProductionRestFixtureOptions {
  /** The controlled demo mode is explicitly marked; a normal fixture can exercise no-key guidance. */
  readonly demo?: boolean
}

/** Create the controlled REST fixture and its DSH-session bridge. */
export function createProductionRestFixture(fixture: FixtureBackend, options: ProductionRestFixtureOptions = {}): ProductionRestFixture {
  const demo = options.demo ?? true
  const settings: SettingsView = {
    provider: {
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      contextWindow: 1_048_576,
      maxOutputTokens: 8192,
    },
    hasApiKey: false,
    credentialSource: 'none',
  }
  const sessions = new Map<string, RestSession>()
  const streams = new Map<ServerResponse, string>()
  const sequence = new Map<string, number>()
  const compactions = new Map<string, { id: string; timer: ReturnType<typeof setTimeout> }>()
  const compactionHistory = new Map<string, { seq: number; data: string }[]>()
  const emitCompaction = (sessionId: string, type: string, compactionId: string): void => {
    const seq = (sequence.get(sessionId) ?? 0) + 1
    sequence.set(sessionId, seq)
    const data = JSON.stringify({ seq, event: { type, id: randomUUID(), at: Date.now(), sessionId, runId: null, compactionId } })
    const history = compactionHistory.get(sessionId) ?? []
    history.push({ seq, data })
    compactionHistory.set(sessionId, history)
    for (const [response, target] of streams) {
      if (target === sessionId && !response.writableEnded) response.write('id: ' + String(seq) + '\nevent: record\ndata: ' + data + '\n\n')
    }
  }
  const approvalsByEvent = new Map<string, { sessionId: string; approval: ApprovalRequest }>()

  function initialView(recordValue: SessionRecord): SessionView {
    const now = Date.now()
    const run: RunRecord = {
      runId: 'run-' + randomUUID().slice(0, 8),
      sessionId: recordValue.sessionId,
      requestId: 'req-' + randomUUID().slice(0, 8),
      status: 'awaiting_approval',
      createdAt: now,
      updatedAt: now,
    }
    const longContent = Array.from({ length: 80 }, (_, index) => 'line ' + String(index + 1) + ' ' + 'x'.repeat(40)).join('\n') + '\nEND-OF-LONG-CONTENT'
    const approval: ApprovalRequest = {
      approvalId: 'approval-' + randomUUID().slice(0, 8),
      runId: run.runId,
      sessionId: recordValue.sessionId,
      toolCallId: 'call-' + randomUUID().slice(0, 8),
      toolName: 'write_file',
      input: {
        path: recordValue.cwd + '/approval-demo.txt',
        content: recordValue.cwd.includes('long-content') ? longContent : 'approval fixture content',
      },
      createdAt: now,
    }
    return {
      session: recordValue,
      messages: [],
      checkpoint: null,
      approvals: [approval],
      activity: { kind: 'run', run },
    }
  }

  function registerApproval(sessionId: string, approval: ApprovalRequest): void {
    const eventId = 'evt-' + randomUUID().slice(0, 12)
    // Runtime requests approval before tool.started, so the client must not
    // see a chat tool-call record yet. The approval input is read from REST.
    fixture.events.requestApproval({
      eventId,
      agentId: sessionId,
      toolName: approval.toolName,
      callId: approval.toolCallId,
      reason: '工具 ' + approval.toolName + ' 请求执行：' + JSON.stringify(approval.input),
    })
    approvalsByEvent.set(eventId, { sessionId, approval })
  }

  function settleApproval(sessionId: string, approvalId: string, decision: 'approve' | 'deny'): void {
    const session = sessions.get(sessionId)
    if (session === undefined) return
    const approval = session.view.approvals.find(item => item.approvalId === approvalId)
    session.view = {
      ...session.view,
      approvals: session.view.approvals.filter(item => item.approvalId !== approvalId),
      activity: { kind: 'idle' },
    }
    for (const [eventId, entry] of approvalsByEvent) {
      if (entry.approval.approvalId !== approvalId) continue
      approvalsByEvent.delete(eventId)
      fixture.events.cancelApproval(eventId)
    }
    if (approval !== undefined) {
      // The tool call starts only after the decision, matching the runtime's
      // approval-before-tool.started order.
      fixture.events.seedToolCall(sessionId, {
        callId: approval.toolCallId,
        name: approval.toolName,
        arguments: JSON.stringify(approval.input),
      })
      fixture.events.completeToolCall(
        sessionId,
        approval.toolCallId,
        decision === 'approve' ? 'approved once (controlled fixture)' : 'rejected (controlled fixture)',
        decision !== 'approve',
      )
    }
  }

  fixture.events.onApprovalResult((eventId, value) => {
    if (value !== 'allowed-once' && value !== 'rejected') return
    const entry = approvalsByEvent.get(eventId)
    if (entry === undefined) return
    approvalsByEvent.delete(eventId)
    settleApproval(entry.sessionId, entry.approval.approvalId, value === 'allowed-once' ? 'approve' : 'deny')
  })

  function synthesise(sessionId: string): RestSession {
    const existing = sessions.get(sessionId)
    if (existing !== undefined) return existing
    const now = Date.now()
    const recordValue: SessionRecord = {
      sessionId,
      cwd: fixture.workspacePath,
      title: null,
      createdAt: now,
      updatedAt: now,
    }
    const session: RestSession = {
      record: recordValue,
      view: { session: recordValue, messages: [], checkpoint: null, approvals: [], activity: { kind: 'idle' } },
    }
    sessions.set(sessionId, session)
    return session
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const method = req.method ?? 'GET'

    if (path === '/api/info') {
      if (method !== 'GET') { sendError(res, 405, 'method-not-allowed', 'GET required'); return true }
      sendJson(res, 200, {
        demo,
        configured: settings.hasApiKey,
        model: settings.provider.model,
        defaultWorkspace: fixture.workspacePath,
      })
      return true
    }

    if (path === '/api/settings') {
      if (method === 'GET') { sendJson(res, 200, settings); return true }
      if (method !== 'PUT') { sendError(res, 405, 'method-not-allowed', 'GET or PUT required'); return true }
      let body: unknown
      try { body = await readBody(req) } catch { sendError(res, 400, 'invalid-json', 'Invalid JSON body'); return true }
      const provider = record(body, 'provider')
      const previousOrigin = settings.provider.baseUrl
      if (provider !== undefined) {
        settings.provider = {
          baseUrl: stringOr(record(provider, 'baseUrl'), settings.provider.baseUrl),
          model: stringOr(record(provider, 'model'), settings.provider.model),
          reasoningEffort: stringOr(record(provider, 'reasoningEffort'), settings.provider.reasoningEffort),
          contextWindow: numberOr(record(provider, 'contextWindow'), settings.provider.contextWindow),
          maxOutputTokens: numberOr(record(provider, 'maxOutputTokens'), settings.provider.maxOutputTokens),
        }
      }
      const apiKey = record(body, 'apiKey')
      if (apiKey === null) {
        settings.hasApiKey = false
        settings.credentialSource = 'none'
      } else if (typeof apiKey === 'string' && apiKey.trim() !== '') {
        settings.hasApiKey = true
        settings.credentialSource = 'saved'
      } else if (settings.provider.baseUrl !== previousOrigin) {
        // The credential is origin-bound; changing the origin without a new
        // key leaves the provider unconfigured.
        settings.hasApiKey = false
        settings.credentialSource = 'none'
      }
      sendJson(res, 200, settings)
      return true
    }

    if (path === '/api/sessions' && method === 'GET') {
      sendJson(res, 200, [...sessions.values()].map(session => session.record))
      return true
    }

    if (path === '/api/sessions' && method === 'POST') {
      let body: unknown
      try { body = await readBody(req) } catch { sendError(res, 400, 'invalid-json', 'Invalid JSON body'); return true }
      const sessionId = 'web-' + randomUUID().slice(0, 8)
      const cwd = stringOr(record(body, 'cwd'), fixture.workspacePath)
      try {
        await fixture.backend.call('session/create', { request: { sessionId, cwd } }, { signal: new AbortController().signal })
      } catch (error) {
        sendError(res, 500, 'session-create-failed', error instanceof Error ? error.message : String(error))
        return true
      }
      const now = Date.now()
      const recordValue: SessionRecord = {
        sessionId,
        cwd,
        title: typeof record(body, 'title') === 'string' ? String(record(body, 'title')) : null,
        createdAt: now,
        updatedAt: now,
      }
      const session: RestSession = { record: recordValue, view: initialView(recordValue) }
      sessions.set(sessionId, session)
      const approval = session.view.approvals[0]
      if (approval !== undefined) registerApproval(sessionId, approval)
      sendJson(res, 201, recordValue)
      return true
    }

    const sessionMatch = /^\/api\/sessions\/([^/]+)(?:\/(cancel|compact|stream))?$/u.exec(path)
    if (sessionMatch !== null) {
      const sessionId = decodeURIComponent(sessionMatch[1] ?? '')
      const action = sessionMatch[2]
      const session = synthesise(sessionId)
      if (action === undefined && method === 'GET') {
        sendJson(res, 200, session.view)
        return true
      }
      if (action === 'cancel' && method === 'POST') {
        for (const approval of session.view.approvals) settleApproval(sessionId, approval.approvalId, 'deny')
        const compaction = compactions.get(sessionId)
        if (compaction !== undefined) {
          clearTimeout(compaction.timer)
          compactions.delete(sessionId)
          emitCompaction(sessionId, 'compaction.cancelled', compaction.id)
        }
        session.view = { ...session.view, activity: { kind: 'idle' }, approvals: [] }
        sendJson(res, 200, { ok: true })
        return true
      }
      if (action === 'compact' && method === 'POST') {
        let body: unknown
        try { body = await readBody(req) } catch { sendError(res, 400, 'invalid-json', 'Invalid JSON body'); return true }
        const compactionId = 'compact-' + randomUUID().slice(0, 8)
        session.view = { ...session.view, activity: { kind: 'compaction', compactionId } }
        emitCompaction(sessionId, 'compaction.started', compactionId)
        const finish = (): void => {
          if (compactions.get(sessionId)?.id === compactionId) compactions.delete(sessionId)
          session.view = { ...session.view, activity: { kind: 'idle' }, checkpoint: {
            checkpointId: compactionId,
            sessionId,
            summary: 'fixture summary',
            cutIndex: 0,
            coveredMessages: 0,
            createdAt: Date.now(),
            estimatedTokensBefore: 10,
            estimatedTokensAfter: 5,
          } }
          emitCompaction(sessionId, 'compaction.completed', compactionId)
        }
        if (session.record.cwd.includes('instant-compact')) {
          // Test-only race: the terminal SSE record reaches the browser before
          // the HTTP response that names its compactionId.
          finish()
          void body
          sendJson(res, 200, { compactionId })
          return true
        }
        const timer = setTimeout(() => {
          if (compactions.get(sessionId)?.id !== compactionId) return
          finish()
        }, 1_500)
        compactions.set(sessionId, { id: compactionId, timer })
        void body
        sendJson(res, 200, { compactionId })
        return true
      }
      if (action === 'stream' && method === 'GET') {
        if (res.writableEnded) return true
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        })
        res.write('retry: 1000\n\n')
        const after = Number(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('after') ?? 0) || 0
        for (const row of compactionHistory.get(sessionId) ?? []) {
          if (row.seq > after) res.write('id: ' + String(row.seq) + '\nevent: record\ndata: ' + row.data + '\n\n')
        }
        streams.set(res, sessionId)
        req.on('close', () => { streams.delete(res) })
        return true
      }
      sendError(res, 405, 'method-not-allowed', 'Unsupported Session method')
      return true
    }

    const approvalMatch = /^\/api\/approvals\/([^/]+)$/u.exec(path)
    if (approvalMatch !== null) {
      if (method !== 'POST') { sendError(res, 405, 'method-not-allowed', 'POST required'); return true }
      let body: unknown
      try { body = await readBody(req) } catch { sendError(res, 400, 'invalid-json', 'Invalid JSON body'); return true }
      const decision = record(body, 'decision')
      if (decision !== 'approve' && decision !== 'deny') {
        sendError(res, 400, 'invalid-decision', 'decision must be approve or deny')
        return true
      }
      const approvalId = decodeURIComponent(approvalMatch[1] ?? '')
      for (const [sessionId, session] of sessions) {
        const approval = session.view.approvals.find(item => item.approvalId === approvalId)
        if (approval === undefined) continue
        settleApproval(sessionId, approvalId, decision)
        sendJson(res, 200, { ok: true })
        return true
      }
      sendError(res, 404, 'approval-not-found', 'Unknown approval')
      return true
    }

    return false
  }

  return {
    handle,
    close(): void {
      for (const item of compactions.values()) clearTimeout(item.timer)
      compactions.clear()
      for (const stream of streams.keys()) stream.end()
      streams.clear()
    },
  }
}
