/**
 * Scripted fixture backend for browser acceptance. It owns fake Sessions and a
 * canned stream; the generic transport in frontend.ts knows none of this.
 *
 * This is explicitly a test fixture, not a production runtime: every method
 * parses its payload with a named Zod schema and returns JsonValue-shaped data.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { BackendFailure, type FrontendBackend } from './backend.ts'
import {
  cancelPayloadSchema,
  createPayloadSchema,
  followPayloadSchema,
  pagePayloadSchema,
  projectionsPayloadSchema,
  promptPayloadSchema,
  workspaceCreatePayloadSchema,
  type JsonObject,
  type JsonValue,
  type SessionProjection,
  type SessionSummary,
  type SessionWireEvent,
  type WorkspaceView,
} from './contracts.ts'

type Sink = (value: JsonValue) => void

interface SessionState {
  readonly id: string
  readonly createdAt: number
  readonly cwd: string
  records: SessionWireEvent[]
  nextSeq: number
  nextTurn: number
  running: boolean
  assistantRevision: number
  cancelToken: number
  title: string
  readonly follow: Set<Sink>
}

export interface FixtureBackendOptions {
  readonly workspacePath?: string
  readonly log?: (event: JsonObject) => void
}

/** One approval request projected as a native Remote Event waterfall. */
export interface FixtureApprovalRequest {
  readonly eventId: string
  readonly agentId: string
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
}

/** Test-only event injection used by the controlled REST fixture. */
export interface FixtureApprovalEvents {
  requestApproval(input: FixtureApprovalRequest): void
  cancelApproval(eventId: string): void
  seedToolCall(sessionId: string, input: {
    readonly callId: string
    readonly name: string
    readonly arguments: string
  }): void
  completeToolCall(sessionId: string, callId: string, content: string, isError: boolean): void
  onApprovalResult(listener: (eventId: string, value: unknown) => void): () => void
}

export interface FixtureBackend {
  readonly backend: FrontendBackend
  readonly workspacePath: string
  readonly events: FixtureApprovalEvents
  dispose(): Promise<void>
}

const remoteEventResultSchema = z.object({
  clientId: z.string(),
  eventId: z.string(),
  outcome: z.object({
    kind: z.string(),
    value: z.unknown().optional(),
  }).passthrough(),
}).passthrough()

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** The Gateway sends one positional object wrapped as { args: ... }; accept both forms. */
function requestPayload(payload: unknown): unknown {
  if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
    const args: unknown = Reflect.get(payload, 'args')
    if (args !== undefined) return args
  }
  return payload
}

function parsePayload<T>(schema: z.ZodType<T>, payload: unknown, method: string): T {
  const parsed = schema.safeParse(payload)
  if (!parsed.success) {
    throw new BackendFailure(
      'fake-host/bad-request',
      'invalid payload for ' + method,
      {
        issues: parsed.error.issues.map(issue => ({
          path: issue.path.map(segment => String(segment)),
          message: issue.message,
        })),
      },
    )
  }
  return parsed.data
}

function blankProjectionValues(title: string): JsonObject {
  return {
    modelSelection: { lastUsed: null, next: null },
    title,
    todos: null,
    permissions: {
      options: [
        {
          value: 'workspace-write',
          name: 'workspace-write',
          description: 'Write inside the workspace and permitted temporary directories; wider retries require approval.',
        },
        {
          value: 'danger-full-access',
          name: 'danger-full-access',
          description: 'Full file access without approval prompts.',
        },
      ],
      currentValue: 'workspace-write',
    },
    plan: { active: false, pending: false },
    goal: null,
    tokenUsage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    contextPressure: {},
    contextBreakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0 },
    sessionStats: { turns: 0, steps: 0, llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 },
    imageLimits: {
      maxImageBytes: 5242880,
      maxImagesPerMessage: 20,
      maxMessageImageBytes: 104857600,
      maxImagePixels: 40000000,
      maxImageDimension: 2000,
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    },
  }
}

function wireEvent(event: SessionWireEvent): JsonObject {
  const value: JsonObject = {
    seq: event.seq,
    time: event.time,
    type: event.type,
    data: event.data,
  }
  if (event.surfaceOp !== undefined) value.surfaceOp = event.surfaceOp
  return value
}

function recordOf(event: SessionWireEvent): JsonObject {
  return { type: 'event', event: wireEvent(event) }
}

function modelCatalog(): JsonObject {
  return {
    default: { provider: 'fake-local', model: 'helm-fake-1' },
    routableProviders: ['fake-local'],
    groups: [{
      id: 'fake-local',
      name: 'Local Fake',
      models: [{ id: 'helm-fake-1', name: 'Helm Fake 1', description: 'Local controlled fake backend' }],
    }],
    failures: [],
  }
}

function settingsDescribe(): JsonObject {
  return { writable: false, hasDocument: false, namespaces: [] }
}

/** Fixture grants mirror the actions the controlled UI actually exercises. */
const GLOBAL_ACCESS_ACTIONS = ['settings/describe'] as const
const SESSION_ACCESS_ACTIONS = ['session/prompt', 'session/cancel', 'fileUploads/upload'] as const
const WORKSPACE_ACCESS_ACTIONS = ['session/create'] as const

function logEvent(log: ((event: JsonObject) => void) | undefined, event: JsonObject): void {
  log?.(event)
}

/** Create the fixture backend and its isolated workspace. */
export function createFixtureBackend(options: FixtureBackendOptions = {}): FixtureBackend {
  const ownsWorkspace = options.workspacePath === undefined
  const workspacePath = options.workspacePath ?? join(tmpdir(), 'helmharness-frontend-fake-' + String(process.pid))
  mkdirSync(workspacePath, { recursive: true })
  const log = options.log

  const sessions = new Map<string, SessionState>()
  const workspaces: WorkspaceView[] = []
  const eventClients = new Set<Sink>()
  const statusClients = new Set<Sink>()
  const workspaceClients = new Set<Sink>()
  const remoteAccessClients = new Set<Sink>()
  const pendingApprovals = new Map<string, JsonObject>()
  const approvalResultListeners = new Set<(eventId: string, value: unknown) => void>()
  const seededToolCalls = new Map<string, { sessionId: string; turn: number; step: number }>()
  let nextSession = 1

  const defaultWorkspace: WorkspaceView = {
    workspaceId: 'ws-fake',
    path: workspacePath,
    title: 'helmharness-fake',
    sessionIds: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  workspaces.push(defaultWorkspace)

  function accessGrant(kind: 'global' | 'session' | 'workspace', id: string | undefined, actions: readonly string[]): JsonObject {
    return {
      resource: kind === 'global' ? { kind } : { kind, id: id ?? '' },
      actions: [...actions],
    }
  }

  function emitAccessUpsert(grant: JsonObject): void {
    const frame: JsonValue = { type: 'upsert', grant }
    for (const sink of remoteAccessClients) sink(frame)
  }

  function accessBaseline(): JsonObject[] {
    return [
      accessGrant('global', undefined, GLOBAL_ACCESS_ACTIONS),
      ...[...sessions.keys()].map(id => accessGrant('session', id, SESSION_ACCESS_ACTIONS)),
      ...workspaces.map(workspace => accessGrant('workspace', workspace.workspaceId, WORKSPACE_ACCESS_ACTIONS)),
    ]
  }

  function createSession(id?: string, cwd?: string): SessionState {
    const sessionId = id ?? 'demo-session-' + String(nextSession++)
    const session: SessionState = {
      id: sessionId,
      createdAt: Date.now(),
      cwd: cwd ?? workspacePath,
      records: [],
      nextSeq: 0,
      nextTurn: 0,
      running: false,
      assistantRevision: 0,
      cancelToken: 0,
      title: '流式验证会话',
      follow: new Set(),
    }
    sessions.set(sessionId, session)
    const workspace = workspaces.find(candidate => candidate.path === session.cwd) ?? defaultWorkspace
    if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.unshift(sessionId)
    workspace.updatedAt = new Date().toISOString()
    if (!workspaces.includes(workspace)) workspaces.push(workspace)
    emitAccessUpsert(accessGrant('session', sessionId, SESSION_ACCESS_ACTIONS))
    logEvent(log, { kind: 'session-created', sessionId })
    return session
  }

  function projectionOf(session: SessionState): SessionProjection {
    return { asOfSeq: session.nextSeq - 1, values: blankProjectionValues(session.title) }
  }

  function summaryOf(session: SessionState): SessionSummary {
    return {
      sessionId: session.id,
      updatedAt: Date.now(),
      running: session.running,
      blank: false,
      cwd: session.cwd,
      projections: {
        kind: 'sequenced',
        asOfSeq: session.nextSeq - 1,
        values: { title: session.title },
      },
    }
  }

  function emitEvent(session: SessionState, type: string, data: JsonValue, surfaceOp?: string): SessionWireEvent {
    const event: SessionWireEvent = {
      seq: session.nextSeq++,
      time: Date.now(),
      type,
      data,
      ...(surfaceOp === undefined ? {} : { surfaceOp }),
    }
    session.records.push(event)
    const item = recordOf(event)
    for (const sink of session.follow) sink(item)
    logEvent(log, {
      kind: 'session-event',
      sessionId: session.id,
      seq: event.seq,
      eventType: type,
      surfaceOp: surfaceOp ?? null,
      data,
    })
    return event
  }

  function emitFrame(session: SessionState, frame: JsonObject): void {
    const item: JsonValue = { type: 'assistant-stream', frame }
    for (const sink of session.follow) sink(item)
    logEvent(log, { kind: 'assistant-frame', sessionId: session.id, frame })
  }

  function emitStatus(session: SessionState, running: boolean): void {
    const frame: JsonValue = { type: 'emit', event: 'api-session/status', args: [session.id, running] }
    for (const sink of eventClients) sink(frame)
    logEvent(log, { kind: 'events-emit', event: 'api-session/status', args: [session.id, running] })
  }

  function emitSessionAdded(session: SessionState): void {
    const frame: JsonValue = { type: 'emit', event: 'api-session/added', args: [summaryOf(session)] }
    for (const sink of eventClients) sink(frame)
    logEvent(log, { kind: 'events-emit', event: 'api-session/added', args: [summaryOf(session)] })
  }

  function emitWorkspaceUpsert(): void {
    for (const workspace of workspaces) {
      const frame: JsonValue = { type: 'upsert', workspace }
      for (const sink of workspaceClients) sink(frame)
    }
  }

  function requestApproval(input: FixtureApprovalRequest): void {
    const frame: JsonObject = {
      type: 'waterfall',
      event: 'approval/request',
      eventId: input.eventId,
      agentId: input.agentId,
      request: {
        toolName: input.toolName,
        ...(input.callId === undefined ? {} : { callId: input.callId }),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      },
    }
    pendingApprovals.set(input.eventId, frame)
    for (const sink of eventClients) sink(frame)
    const session = sessions.get(input.agentId)
    if (session !== undefined) {
      session.running = true
      emitStatus(session, true)
    }
    logEvent(log, { kind: 'approval-request', eventId: input.eventId, agentId: input.agentId, toolName: input.toolName })
  }

  function cancelApproval(eventId: string): void {
    pendingApprovals.delete(eventId)
    for (const sink of eventClients) sink({ type: 'cancel', eventId })
    logEvent(log, { kind: 'approval-cancel', eventId })
  }

  function seedToolCall(sessionId: string, input: { callId: string; name: string; arguments: string }): void {
    const session = sessions.get(sessionId)
    if (session === undefined) throw new BackendFailure('session/not-found', 'unknown session ' + sessionId)
    const turn = session.nextTurn
    const step = 0
    seededToolCalls.set(input.callId, { sessionId, turn, step })
    emitEvent(session, 'turn/start', { turn })
    emitEvent(session, 'step/start', { turn, step })
    emitEvent(session, 'assistant/message', {
      turn,
      step,
      message: {
        id: 'approval-assistant-' + input.callId,
        role: 'assistant',
        content: [{ type: 'tool-call', id: input.callId, name: input.name, arguments: input.arguments }],
        source: { kind: 'model', provider: 'fake-local', model: 'helm-fake-1' },
      },
      usage: null,
      stream: [],
    }, 'append')
    emitEvent(session, 'tool/call', {
      turn,
      step,
      callId: input.callId,
      name: input.name,
      arguments: input.arguments,
    })
    logEvent(log, { kind: 'seed-tool-call', sessionId, callId: input.callId, name: input.name })
  }

  function completeToolCall(sessionId: string, callId: string, content: string, isError: boolean): void {
    const session = sessions.get(sessionId)
    if (session === undefined) return
    const seeded = seededToolCalls.get(callId) ?? { sessionId, turn: trafficTurn(sessionId), step: 0 }
    emitEvent(session, 'tool/result', {
      turn: seeded.turn,
      step: seeded.step,
      message: {
        id: 'approval-tool-result-' + callId,
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: content }],
        isError,
      },
    }, 'append')
    emitEvent(session, 'step/end', { turn: seeded.turn, step: seeded.step })
    emitEvent(session, 'turn/end', { turn: seeded.turn, reason: { kind: 'completed' } })
    session.running = false
    emitStatus(session, false)
  }

  function trafficTurn(sessionId: string): number {
    const session = sessions.get(sessionId)
    return Math.max(0, (session?.nextTurn ?? 1) - 1)
  }

  function replyChunks(text: string): { chunks: JsonObject[]; deltas: string[] } {
    const deltas = [
      '收到你的消息。',
      '这是来自本地受控假后端的',
      '流式回复：第一片、',
      '第二片、第三片，',
      '最后正常终止。',
    ]
    const chunks: JsonObject[] = []
    chunks.push({ type: 'block-start', index: 0, blockType: 'text' })
    for (const delta of deltas) chunks.push({ type: 'text-delta', index: 0, text: delta })
    chunks.push({ type: 'block-end', index: 0, block: { type: 'text', text } })
    chunks.push({ type: 'usage', usage: { inputTokens: 12, outputTokens: 18, cacheReadTokens: 0, cacheWriteTokens: 0 } })
    chunks.push({ type: 'finish', reason: { kind: 'stop' } })
    return { chunks, deltas }
  }

  async function runTurn(session: SessionState, text: string, requestId: string): Promise<void> {
    const token = ++session.cancelToken
    session.running = true
    emitStatus(session, true)
    const turn = session.nextTurn++
    const startedAfterSeq = session.nextSeq - 1
    emitEvent(session, 'turn/start', { turn })
    emitEvent(session, 'user/message', {
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: requestId },
      role: 'user',
      id: randomUUID(),
    }, 'append')
    emitEvent(session, 'step/start', { turn, step: 0 })
    await sleep(120)
    if (token !== session.cancelToken) return

    const fullText = '收到你的消息。这是来自本地受控假后端的流式回复：第一片、第二片、第三片，最后正常终止。'
    const attemptId = 'attempt-' + String(turn) + '-' + randomUUID().slice(0, 8)
    session.assistantRevision += 1
    emitFrame(session, {
      type: 'start',
      attemptId,
      revision: session.assistantRevision,
      startedAfterSeq,
      turn,
      step: 0,
    })

    const { chunks, deltas } = replyChunks(fullText)
    const timed: JsonValue[] = []
    let frameIndex = 0
    for (const [index, chunk] of chunks.entries()) {
      if (token !== session.cancelToken) return
      const time = Date.now()
      session.assistantRevision += 1
      emitFrame(session, {
        type: 'chunk',
        attemptId,
        revision: session.assistantRevision,
        index: frameIndex++,
        time,
        chunk,
      })
      timed.push({ type: 'chunk', time, chunk })
      if (chunk['type'] === 'text-delta') await sleep(300)
      if (index === 0) await sleep(40)
    }

    if (token !== session.cancelToken) return
    const usage: JsonObject = { inputTokens: 12, outputTokens: 18, cacheReadTokens: 0, cacheWriteTokens: 0 }
    const messageEvent = emitEvent(session, 'assistant/message', {
      turn,
      step: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: fullText }],
        source: { kind: 'model', provider: 'fake-local', model: 'helm-fake-1' },
        id: randomUUID(),
      },
      usage,
      stream: timed,
    }, 'append')

    session.assistantRevision += 1
    emitFrame(session, {
      type: 'end',
      attemptId,
      revision: session.assistantRevision,
      index: frameIndex,
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: messageEvent.seq },
    })

    emitEvent(session, 'step/end', { turn, step: 0 })
    emitEvent(session, 'turn/end', { turn, reason: { kind: 'completed' } })
    session.running = false
    emitStatus(session, false)
    logEvent(log, { kind: 'turn-complete', sessionId: session.id, turn, replyChars: fullText.length, deltas: deltas.length })
  }

  function sessionById(payloadSessionId: string | undefined, payloadAddress: { sessionId?: string; childSessionId?: string } | undefined): SessionState {
    const id = payloadSessionId ?? payloadAddress?.sessionId ?? payloadAddress?.childSessionId
    if (id === undefined) throw new BackendFailure('session/not-found', 'payload carries no Session id')
    const session = sessions.get(id)
    if (session === undefined) throw new BackendFailure('session/not-found', 'unknown session ' + id)
    return session
  }

  const backend: FrontendBackend = {
    async call(method, payload): Promise<JsonValue> {
      switch (method) {
        case 'session/list':
          return { items: [...sessions.values()].map(summaryOf) }
        case 'session/create': {
          const parsed = parsePayload(createPayloadSchema, requestPayload(payload), method)
          const existing = parsed.request.sessionId === undefined ? undefined : sessions.get(parsed.request.sessionId)
          if (existing !== undefined) return { sessionId: existing.id }
          const session = createSession(parsed.request.sessionId, parsed.request.cwd)
          emitSessionAdded(session)
          emitWorkspaceUpsert()
          return { sessionId: session.id }
        }
        case 'session/prompt': {
          const parsed = parsePayload(promptPayloadSchema, requestPayload(payload), method)
          const session = sessionById(parsed.request.sessionId, undefined)
          const text = parsed.request.content
            .filter(part => part.type === 'text' && typeof part.text === 'string')
            .map(part => part.text ?? '')
            .join('')
          const requestId = parsed.request.requestId ?? randomUUID()
          logEvent(log, { kind: 'prompt', sessionId: session.id, requestId, text })
          if (text.trim() === '触发失败路径') {
            logEvent(log, { kind: 'prompt-rejected', sessionId: session.id, requestId })
            throw new BackendFailure('fake-host/prompt-rejected', '本地受控假后端拒绝了这次发送（故障注入用例）')
          }
          void runTurn(session, text, requestId)
          return { accepted: true }
        }
        case 'session/cancel': {
          const parsed = parsePayload(cancelPayloadSchema, requestPayload(payload), method)
          const session = sessionById(parsed.request.sessionId, undefined)
          session.cancelToken += 1
          session.running = false
          emitStatus(session, false)
          return { accepted: true }
        }
        case 'session/updateQueue':
          throw new BackendFailure('session/queue-item-not-found', 'fake Host has no pending queue item')
        case 'session/projections': {
          const parsed = parsePayload(projectionsPayloadSchema, requestPayload(payload), method)
          return projectionOf(sessionById(parsed.request.sessionId, undefined))
        }
        case 'session/page': {
          const parsed = parsePayload(pagePayloadSchema, requestPayload(payload), method)
          const session = sessionById(parsed.request.sessionId, parsed.request.address)
          return { records: session.records.map(recordOf), hasMore: false }
        }
        case 'session/modelCatalog':
          return modelCatalog()
        case 'session/attachment':
          throw new BackendFailure('session/attachment-invalid', 'fake Host has no stored attachment', { reason: 'ATTACHMENT_NOT_FOUND' })
        case 'session/canOpenWorkspacePath':
          return true
        case 'session/openWorkspacePath':
          return { opened: true }
        case 'session/markRead':
        case 'session/acknowledge':
          return null
        case 'settings/describe':
          return settingsDescribe()
        case 'settings/openSettingsDocument':
          return { opened: true }
        case 'credentials/describe':
          return {}
        case 'agentPresets/list':
          return { presets: [{ id: 'standard', trust: 'system', isDefault: true }] }
        case 'commands/list':
          return []
        case 'commands/execute':
          return null
        case 'workspace/initializeDefault':
          return null
        case 'workspace/create': {
          const parsed = parsePayload(workspaceCreatePayloadSchema, requestPayload(payload), method)
          const path = parsed.request.path ?? workspacePath
          const existing = workspaces.find(workspace => workspace.path === path)
          if (existing !== undefined) return { workspace: existing, created: false }
          const now = new Date().toISOString()
          const workspace: WorkspaceView = {
            workspaceId: 'ws-' + randomUUID().slice(0, 8),
            path,
            title: path.split('/').filter(Boolean).at(-1) ?? path,
            sessionIds: [],
            createdAt: now,
            updatedAt: now,
          }
          workspaces.unshift(workspace)
          emitAccessUpsert(accessGrant('workspace', workspace.workspaceId, WORKSPACE_ACCESS_ACTIONS))
          emitWorkspaceUpsert()
          return { workspace, created: true }
        }
        case 'remoteConnection/status':
          return {
            url: 'http://127.0.0.1:0/',
            availability: 'unreachable-host',
            loginUrlAllowed: false,
            ticket: 'none',
            pollIntervalMs: 1000,
          }
        case 'remoteConnection/loginUrl':
          throw new BackendFailure('remote-connection/token-unavailable', 'Token login is not enabled for this fake Host.')
        case 'permissionPresets/catalog':
          return {
            options: [
              { value: 'workspace-write', name: 'workspace-write', description: 'Workspace write' },
              { value: 'danger-full-access', name: 'danger-full-access', description: 'Full access' },
            ],
          }
        case 'schedule/catalog':
          return []
        case 'terminal/list':
          return []
        case 'skills/list':
          return { skills: [] }
        case 'web/listProviders':
          return { search: [], fetch: [] }
        case 'dynamicCordisRunner/syncInspectManifest':
          return null
        case 'dynamicCordisRunner/inventory':
          return []
        case 'account/getProfile':
        case 'account/getBalance':
        case 'account/getNotifications':
        case 'account/getNotificationContent':
          return null
        case 'account/reportNotificationEvent':
          return true
        case '$events/result': {
          const parsed = parsePayload(remoteEventResultSchema, requestPayload(payload), '$events/result')
          const value = parsed.outcome.kind === 'result' ? parsed.outcome.value : undefined
          // Only an explicit user decision settles the request. `next`, a
          // framework-rejected reply, and an empty result mean the client did
          // not take over (or its view left); the Host keeps the request
          // pending so a reconnect can present it again.
          const terminal = value === 'allowed-once' || value === 'rejected'
          logEvent(log, {
            kind: 'approval-result',
            eventId: parsed.eventId,
            outcome: parsed.outcome.kind,
            value: typeof value === 'string' ? value : null,
            keptPending: !terminal,
          })
          if (!terminal) return null
          pendingApprovals.delete(parsed.eventId)
          for (const listener of approvalResultListeners) listener(parsed.eventId, value)
          return null
        }
        default:
          logEvent(log, { kind: 'rpc-unimplemented', method })
          throw new BackendFailure('fake-host/unimplemented', 'fake Host does not implement unary endpoint ' + method)
      }
    },

    openStream(method, payload, stream): () => void {
      switch (method) {
        case '$events': {
          stream.emit({ type: 'ready', clientId: 'fake-client-' + randomUUID(), host: { home: '/home/helmharness' } })
          eventClients.add(stream.emit)
          // Re-deliver unresolved waterfalls on every new event client so a
          // reload/reconnect observes the same pending approval.
          for (const frame of pendingApprovals.values()) stream.emit(frame)
          const cleanup = (): void => { eventClients.delete(stream.emit) }
          stream.signal.addEventListener('abort', cleanup, { once: true })
          return cleanup
        }
        case 'session/follow': {
          const parsed = parsePayload(followPayloadSchema, requestPayload(payload), method)
          const session = sessionById(parsed.request.address.sessionId, parsed.request.address)
          stream.emit({
            type: 'snapshot',
            header: { version: 3, id: session.id, createdAt: session.createdAt, cwd: session.cwd, isSeeded: false },
            cursor: session.nextSeq - 1,
            records: session.records.map(recordOf),
            hasMore: false,
            projections: projectionOf(session),
            assistantStream: { revision: session.assistantRevision },
          })
          session.follow.add(stream.emit)
          logEvent(log, { kind: 'session-follow', sessionId: session.id, records: session.records.length })
          const cleanup = (): void => { session.follow.delete(stream.emit) }
          stream.signal.addEventListener('abort', cleanup, { once: true })
          return cleanup
        }
        case 'session/control':
          stream.emit({
            type: 'baseline',
            value: {
              queues: Object.fromEntries([...sessions.keys()].map(id => [id, []])),
              approvals: [],
              questions: [],
              projections: Object.fromEntries([...sessions.values()].map(session => [session.id, projectionOf(session)])),
            },
          })
          return () => {}
        case 'sessionStatus/follow':
          stream.emit({ type: 'baseline', items: [] })
          statusClients.add(stream.emit)
          {
            const cleanup = (): void => { statusClients.delete(stream.emit) }
            stream.signal.addEventListener('abort', cleanup, { once: true })
            return cleanup
          }
        case 'workspace/follow':
          stream.emit({
            type: 'baseline',
            value: { items: workspaces, archivedSessionIds: [], pinnedSessionIds: [] },
          })
          workspaceClients.add(stream.emit)
          {
            const cleanup = (): void => { workspaceClients.delete(stream.emit) }
            stream.signal.addEventListener('abort', cleanup, { once: true })
            return cleanup
          }
        case 'remoteAccess/follow':
          stream.emit({ type: 'baseline', owner: false, grants: accessBaseline() })
          remoteAccessClients.add(stream.emit)
          {
            const cleanup = (): void => { remoteAccessClients.delete(stream.emit) }
            stream.signal.addEventListener('abort', cleanup, { once: true })
            return cleanup
          }
        case 'terminal/watch':
          stream.emit([])
          return () => {}
        case 'connectorAccounts/watch':
          stream.emit({ accounts: [] })
          return () => {}
        case 'pluginEvents/follow':
          return () => {}
        case 'job/list':
          stream.emit({ type: 'rows', jobs: [] })
          return () => {}
        default:
          logEvent(log, { kind: 'stream-unimplemented', endpoint: method })
          stream.end({ code: 'fake-host/unimplemented', message: 'fake Host does not implement stream ' + method })
          return () => {}
      }
    },
  }

  const events: FixtureApprovalEvents = {
    requestApproval,
    cancelApproval,
    seedToolCall,
    completeToolCall,
    onApprovalResult(listener) {
      approvalResultListeners.add(listener)
      return () => { approvalResultListeners.delete(listener) }
    },
  }

  return {
    backend,
    workspacePath,
    events,
    async dispose(): Promise<void> {
      for (const session of sessions.values()) {
        session.cancelToken += 1
        session.follow.clear()
      }
      eventClients.clear()
      statusClients.clear()
      workspaceClients.clear()
      remoteAccessClients.clear()
      if (ownsWorkspace) {
        try { rmSync(workspacePath, { recursive: true, force: true }) } catch { /* best effort */ }
      }
    },
  }
}
