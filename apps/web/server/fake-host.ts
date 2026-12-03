/**
 * Local controlled fake backend for the real DeepSeek Harness Web client.
 *
 * It implements only the transport surface the client actually uses:
 *   - static shell + published plugin bundles under /plugins
 *   - boot graph injection (window.__DSH_BOOT__ and the __ModuleLoader__ facade)
 *   - unary RPC at POST /api/<method>
 *   - logical streams over one WebSocket at /api/remote.mux
 *
 * It imports no upstream Host, agent loop, LLM client, or provider SDK.
 * No network egress is performed; every reply is generated in this file.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { WebSocketServer } from 'ws'
import type { WebSocket } from 'ws'
import { bootInjectionHtml, composeBootGraph, type BootGraph, type ClientPackage } from './boot-graph.ts'

type Json = any
type Send = (value: Json) => void

const MUX_PATH = '/api/remote.mux'
const PLUGIN_PREFIX = '/plugins/'
const HOME = '/home/helmharness'

/** Runtime limits: bounded request bodies and in-memory evidence log. */
const MAX_BODY_BYTES = 4 * 1024 * 1024

interface FakeHostOptions {
  /** Built shell directory (apps/web/dist). */
  readonly distDir: string
  /** Package root whose installed @deepseek-ai packages supply plugin bundles. */
  readonly packageRoot: string
  /** Optional JSONL evidence log destination. */
  readonly logFile?: string
  /** Optional fixed workspace path; a temporary one is used otherwise. */
  readonly workspacePath?: string
}

interface StreamHandler {
  readonly close: () => void
}

interface StreamChannel {
  readonly item: (value: Json) => void
  readonly error: (code: string, message: string, details?: Json) => void
}

interface SessionState {
  readonly id: string
  readonly createdAt: number
  readonly cwd: string
  records: Json[]
  nextSeq: number
  nextTurn: number
  running: boolean
  assistantRevision: number
  cancelToken: number
  title: string
  readonly follow: Set<Send>
}

interface WorkspaceView {
  readonly workspaceId: string
  readonly path: string
  title: string
  sessionIds: string[]
  readonly createdAt: string
  updatedAt: string
}

export interface FakeHost {
  readonly server: Server
  readonly graph: BootGraph
  readonly packages: readonly ClientPackage[]
  readonly workspacePath: string
  readonly logPath: string | undefined
  readonly pid: number
  listen(port: number): Promise<number>
  close(): Promise<void>
  logEntries(): Json[]
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function errorResult(code: string, message: string, details: Json = {}): Json {
  return { ok: false, error: { code, message, details } }
}

function okResult(value?: Json): Json {
  return { ok: true, value }
}

function isRecord(value: unknown): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Fresh blank-session projection values; shape copied from the upstream assembled fixture. */
function blankProjectionValues(title: string): Json {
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

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

function mediaType(file: string): string {
  return MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        rejectBody(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { resolveBody(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', rejectBody)
  })
}

function packageAssetPath(pkg: ClientPackage, relative: string): string | undefined {
  const manifest = JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf8')) as Json
  const exportsField = manifest['exports']
  if (!isRecord(exportsField)) return undefined
  const assetExport = exportsField['./assets/*']
  let target: string | undefined
  if (typeof assetExport === 'string') target = assetExport
  else if (isRecord(assetExport) && typeof assetExport['default'] === 'string') target = assetExport['default']
  if (target === undefined || !target.includes('*')) return undefined
  return resolve(pkg.dir, target.replace('*', relative))
}

/**
 * Create the fake Host. Nothing is written outside dist/test output; the
 * workspace directory is a disposable temporary directory.
 */
export async function createFakeHost(options: FakeHostOptions): Promise<FakeHost> {
  const distDir = resolve(options.distDir)
  const packageRoot = resolve(options.packageRoot)
  const { graph, packages } = composeBootGraph(packageRoot)
  const injected = bootInjectionHtml(graph)
  const indexPath = join(distDir, 'index.html')
  const indexHtml = readFileSync(indexPath, 'utf8')
  if (!indexHtml.includes('</head>')) throw new Error('shell index.html has no </head>')
  const servedIndex = indexHtml.replace('</head>', '    ' + injected + '\n  </head>')

  const workspacePath = options.workspacePath ?? join(tmpdir(), 'helmharness-frontend-fake-' + String(process.pid))
  mkdirSync(workspacePath, { recursive: true })

  const logEntries: Json[] = []
  const { closeSync, openSync, writeSync } = await import('node:fs')
  let logFd: number | undefined
  if (options.logFile !== undefined) {
    mkdirSync(dirname(resolve(options.logFile)), { recursive: true })
    logFd = openSync(options.logFile, 'w')
  }

  const record = (entry: Json): void => {
    const row = { t: Date.now(), ...entry }
    logEntries.push(row)
    if (logFd !== undefined) writeSync(logFd, JSON.stringify(row) + '\n')
  }

  const sessions = new Map<string, SessionState>()
  const workspaces: WorkspaceView[] = []
  const eventClients = new Set<(frame: Json) => void>()
  const statusClients = new Set<(frame: Json) => void>()
  const workspaceClients = new Set<(frame: Json) => void>()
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
    record({ kind: 'session-created', sessionId })
    return session
  }

  function summaryOf(session: SessionState): Json {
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

  function emitEvent(session: SessionState, type: string, data: Json, surfaceOp?: string): Json {
    const event: Json = {
      seq: session.nextSeq++,
      time: Date.now(),
      type,
      data,
      ...(surfaceOp === undefined ? {} : { surfaceOp }),
    }
    session.records.push(event)
    const item = { type: 'event', event }
    for (const sink of session.follow) sink(item)
    record({ kind: 'session-event', sessionId: session.id, seq: event.seq, eventType: type, surfaceOp: surfaceOp ?? null, data })
    return event
  }

  function emitAssistantFrame(session: SessionState, frame: Json): void {
    for (const sink of session.follow) sink({ type: 'assistant-stream', frame })
    record({ kind: 'assistant-frame', sessionId: session.id, frame })
  }

  function emitStatus(session: SessionState, running: boolean): void {
    const frame = { type: 'emit', event: 'api-session/status', args: [session.id, running] }
    for (const sink of eventClients) sink(frame)
    record({ kind: 'events-emit', event: frame.event, args: frame.args })
  }

  function emitSessionAdded(session: SessionState): void {
    const frame = { type: 'emit', event: 'api-session/added', args: [summaryOf(session)] }
    for (const sink of eventClients) sink(frame)
    record({ kind: 'events-emit', event: frame.event, args: frame.args })
  }

  function emitWorkspaceUpsert(): void {
    for (const workspace of workspaces) {
      const frame = { type: 'upsert', workspace }
      for (const sink of workspaceClients) sink(frame)
    }
  }

  function projectionOf(session: SessionState): Json {
    return { asOfSeq: session.nextSeq - 1, values: blankProjectionValues(session.title) }
  }

  /** Build the four streaming text chunks plus terminal chunks for one reply. */
  function replyChunks(text: string): { chunks: Json[]; deltas: string[] } {
    const deltas = [
      '收到你的消息。',
      '这是来自本地受控假后端的',
      '流式回复：第一片、',
      '第二片、第三片，',
      '最后正常终止。',
    ]
    const chunks: Json[] = []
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
    emitAssistantFrame(session, {
      type: 'start',
      attemptId,
      revision: session.assistantRevision,
      startedAfterSeq,
      turn,
      step: 0,
    })

    const { chunks, deltas } = replyChunks(fullText)
    const timed: Json[] = []
    let frameIndex = 0
    for (const [index, chunk] of chunks.entries()) {
      if (token !== session.cancelToken) return
      const time = Date.now()
      session.assistantRevision += 1
      emitAssistantFrame(session, {
        type: 'chunk',
        attemptId,
        revision: session.assistantRevision,
        index: frameIndex++,
        time,
        chunk,
      })
      timed.push({ type: 'chunk', time, chunk })
      if (chunk.type === 'text-delta') await sleep(140)
      if (index === 0) await sleep(40)
    }

    if (token !== session.cancelToken) return
    const usage = { inputTokens: 12, outputTokens: 18, cacheReadTokens: 0, cacheWriteTokens: 0 }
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
    emitAssistantFrame(session, {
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
    record({ kind: 'turn-complete', sessionId: session.id, turn, replyChars: fullText.length, deltas: deltas.length })
  }

  function dispatchUnary(method: string, payload: Json): Json {
    const rawArgs = payload?.args
    const arg = Array.isArray(rawArgs) ? rawArgs[0] : rawArgs
    switch (method) {
      case 'session/list':
        return okResult({ items: [...sessions.values()].map(summaryOf) })
      case 'session/create': {
        const request = isRecord(arg) && isRecord(arg.request) ? arg.request : {}
        const requested = typeof request.sessionId === 'string' ? request.sessionId : undefined
        const cwd = typeof request.cwd === 'string' ? request.cwd : workspacePath
        const existing = requested === undefined ? undefined : sessions.get(requested)
        if (existing !== undefined) return okResult({ sessionId: existing.id })
        const session = createSession(requested, cwd)
        emitSessionAdded(session)
        emitWorkspaceUpsert()
        return okResult({ sessionId: session.id })
      }
      case 'session/prompt': {
        const request = isRecord(arg) && isRecord(arg.request) ? arg.request : {}
        const session = sessions.get(String(request.sessionId))
        if (session === undefined) return errorResult('session/not-found', 'unknown session ' + String(request.sessionId))
        const content = Array.isArray(request.content) ? request.content : []
        const text = content
          .filter((part: Json) => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
          .map((part: Json) => String(part.text))
          .join('')
        const requestId = typeof request.requestId === 'string' ? request.requestId : randomUUID()
        record({ kind: 'prompt', sessionId: session.id, requestId, text })
        if (text.trim() === '触发失败路径') {
          record({ kind: 'prompt-rejected', sessionId: session.id, requestId })
          return errorResult('fake-host/prompt-rejected', '本地受控假后端拒绝了这次发送（故障注入用例）')
        }
        void runTurn(session, text, requestId)
        return okResult({ accepted: true })
      }
      case 'session/cancel': {
        const request = isRecord(arg) && isRecord(arg.request) ? arg.request : {}
        const session = sessions.get(String(request.sessionId))
        if (session !== undefined) {
          session.cancelToken += 1
          session.running = false
          emitStatus(session, false)
        }
        return okResult({ accepted: true })
      }
      case 'session/updateQueue':
        return errorResult('session/queue-item-not-found', 'fake Host has no pending queue item')
      case 'session/projections': {
        const request = isRecord(arg) && isRecord(arg.request) ? arg.request : {}
        const session = sessions.get(String(request.sessionId))
        return session === undefined
          ? errorResult('session/not-found', 'unknown session')
          : okResult(projectionOf(session))
      }
      case 'session/page': {
        const request = isRecord(arg) && isRecord(arg.request) ? arg.request : {}
        const session = sessions.get(String(request.sessionId ?? request.address?.sessionId))
        if (session === undefined) return errorResult('session/not-found', 'unknown session')
        return okResult({ records: session.records.map(event => ({ type: 'event', event })), hasMore: false })
      }
      case 'session/modelCatalog':
        return okResult({
          default: { provider: 'fake-local', model: 'helm-fake-1' },
          routableProviders: ['fake-local'],
          groups: [{
            id: 'fake-local',
            name: 'Local Fake',
            models: [{ id: 'helm-fake-1', name: 'Helm Fake 1', description: 'Local controlled fake backend' }],
          }],
          failures: [],
        })
      case 'session/attachment':
        return errorResult('session/attachment-invalid', 'fake Host has no stored attachment', { reason: 'ATTACHMENT_NOT_FOUND' })
      case 'session/canOpenWorkspacePath':
        return okResult(true)
      case 'session/openWorkspacePath':
        return okResult({ opened: true })
      case 'session/markRead':
      case 'session/acknowledge':
        return okResult(undefined)
      case 'settings/describe':
        return okResult({ writable: false, hasDocument: false, namespaces: [] })
      case 'settings/openSettingsDocument':
        return okResult({ opened: true })
      case 'credentials/describe':
        return okResult({})
      case 'agentPresets/list':
        return okResult({
          presets: [{ id: 'standard', trust: 'system', isDefault: true }],
        })
      case 'commands/list':
        return okResult([])
      case 'commands/execute':
        return okResult(undefined)
      case 'workspace/initializeDefault':
        return okResult(undefined)
      case 'workspace/create': {
        const request = isRecord(arg) && isRecord(arg.request) ? arg.request : {}
        const path = typeof request.path === 'string' ? request.path : workspacePath
        const existing = workspaces.find(workspace => workspace.path === path)
        if (existing !== undefined) return okResult({ workspace: existing, created: false })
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
        emitWorkspaceUpsert()
        return okResult({ workspace, created: true })
      }
      case 'remoteConnection/status':
        return okResult({
          url: 'http://127.0.0.1:0/',
          availability: 'unreachable-host',
          loginUrlAllowed: false,
          ticket: 'none',
          pollIntervalMs: 1000,
        })
      case 'remoteConnection/loginUrl':
        return errorResult('remote-connection/token-unavailable', 'Token login is not enabled for this fake Host.')
      case 'permissionPresets/catalog':
        return okResult({
          options: [
            { value: 'workspace-write', name: 'workspace-write', description: 'Workspace write' },
            { value: 'danger-full-access', name: 'danger-full-access', description: 'Full access' },
          ],
        })
      case 'schedule/catalog':
        return okResult([])
      case 'terminal/list':
        return okResult([])
      case 'skills/list':
        return okResult({ skills: [] })
      case 'web/listProviders':
        return okResult({ search: [], fetch: [] })
      case 'dynamicCordisRunner/syncInspectManifest':
        return okResult(null)
      case 'dynamicCordisRunner/inventory':
        return okResult([])
      case 'account/getProfile':
      case 'account/getBalance':
      case 'account/getNotifications':
      case 'account/getNotificationContent':
        return okResult(null)
      case 'account/reportNotificationEvent':
        return okResult(true)
      case '$events/result':
        return okResult(undefined)
      default:
        record({ kind: 'rpc-unimplemented', method })
        return errorResult('fake-host/unimplemented', 'fake Host does not implement unary endpoint ' + method)
    }
  }

  function openStream(endpoint: string, payload: Json, channel: StreamChannel, streamId: string): StreamHandler {
    const rawArgs = payload?.args
    const arg = Array.isArray(rawArgs) ? rawArgs[0] : rawArgs
    record({ kind: 'stream-open', streamId, endpoint, payload })
    switch (endpoint) {
      case '$events': {
        channel.item({ type: 'ready', clientId: 'fake-client-' + randomUUID(), host: { home: HOME } })
        const sink: Send = frame => channel.item(frame)
        eventClients.add(sink)
        return { close: () => { eventClients.delete(sink) } }
      }
      case 'session/follow': {
        const request = isRecord(arg) && isRecord(arg.request) ? arg.request : {}
        const address = isRecord(request.address) ? request.address : {}
        const sessionId = typeof address.sessionId === 'string' ? address.sessionId : ''
        const session = sessions.get(sessionId)
        if (session === undefined) {
          channel.error('session/not-found', 'unknown session ' + sessionId)
          return { close: () => {} }
        }
        channel.item({
          type: 'snapshot',
          header: { version: 3, id: session.id, createdAt: session.createdAt, cwd: session.cwd, isSeeded: false },
          cursor: session.nextSeq - 1,
          records: session.records.map(event => ({ type: 'event', event })),
          hasMore: false,
          projections: projectionOf(session),
          assistantStream: { revision: session.assistantRevision },
        })
        const sessionSink: Send = value => channel.item(value)
        session.follow.add(sessionSink)
        record({ kind: 'session-follow', sessionId: session.id, records: session.records.length })
        return { close: () => { session.follow.delete(sessionSink) } }
      }
      case 'session/control':
        channel.item({
          type: 'baseline',
          value: {
            queues: Object.fromEntries([...sessions.keys()].map(id => [id, []])),
            approvals: [],
            questions: [],
            projections: Object.fromEntries([...sessions.values()].map(session => [session.id, projectionOf(session)])),
          },
        })
        return { close: () => {} }
      case 'sessionStatus/follow':
        channel.item({ type: 'baseline', items: [] })
        const statusSink: Send = value => channel.item(value)
        statusClients.add(statusSink)
        return { close: () => { statusClients.delete(statusSink) } }
      case 'workspace/follow':
        channel.item({
          type: 'baseline',
          value: {
            items: workspaces,
            archivedSessionIds: [],
            pinnedSessionIds: [],
          },
        })
        const workspaceSink: Send = value => channel.item(value)
        workspaceClients.add(workspaceSink)
        return { close: () => { workspaceClients.delete(workspaceSink) } }
      case 'remoteAccess/follow':
        channel.item({ type: 'baseline', owner: true })
        return { close: () => {} }
      case 'terminal/watch':
        channel.item([])
        return { close: () => {} }
      case 'connectorAccounts/watch':
        channel.item({ accounts: [] })
        return { close: () => {} }
      case 'pluginEvents/follow':
        return { close: () => {} }
      case 'job/list':
        channel.item({ type: 'rows', jobs: [] })
        return { close: () => {} }
      default:
        record({ kind: 'stream-unimplemented', endpoint })
        channel.error('fake-host/unimplemented', 'fake Host does not implement stream ' + endpoint)
        return { close: () => {} }
    }
  }

  const httpServer = createServer((req, res) => {
    void handleHttp(req, res).catch((error: unknown) => {
      record({ kind: 'http-error', message: String(error) })
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('fake host error')
      }
    })
  })

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = decodeURIComponent(url.pathname)

    if (pathname.startsWith('/api/')) {
      const method = pathname.slice('/api/'.length)
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'text/plain' })
        res.end('method not allowed')
        return
      }
      const text = await readBody(req)
      let body: Json
      try {
        body = JSON.parse(text)
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'server-response', rpcId: null, result: errorResult('fake-host/bad-json', 'invalid JSON') }))
        return
      }
      const rpcId = body?.rpcId
      const result = dispatchUnary(method, body?.payload)
      record({ kind: 'rpc', method, rpcId, args: body?.payload?.args, result: result.ok ? 'ok' : result.error.code })
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'server-response', rpcId, result }))
      return
    }

    if (pathname.startsWith(PLUGIN_PREFIX)) {
      const rest = pathname.slice(PLUGIN_PREFIX.length)
      const pkg = [...packages].sort((a, b) => b.id.length - a.id.length).find(candidate => rest.startsWith(candidate.id + '/'))
      if (pkg === undefined) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('unknown plugin package')
        record({ kind: 'plugin-miss', path: pathname })
        return
      }
      const relative = rest.slice(pkg.id.length + 1)
      let file: string | undefined
      if (relative.startsWith('assets/')) {
        file = packageAssetPath(pkg, relative.slice('assets/'.length))
      } else if (/^client(?:\.[A-Za-z0-9._-]+)?\.js(?:\.map)?$/.test(relative)) {
        file = join(pkg.dir, 'lib', relative)
      }
      if (file === undefined || !existsSync(file) || !file.startsWith(pkg.dir + sep)) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('plugin file not found')
        record({ kind: 'plugin-miss', path: pathname })
        return
      }
      const body = readFileSync(file)
      record({ kind: 'plugin-serve', path: pathname, bytes: body.length })
      res.writeHead(200, {
        'content-type': mediaType(file),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      res.end(body)
      return
    }

    if (pathname === '/' || pathname === '/index.html') {
      record({ kind: 'http', method: req.method, path: pathname, status: 200 })
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(servedIndex)
      return
    }

    const file = resolve(distDir, '.' + pathname)
    if (!file.startsWith(distDir + sep) || !existsSync(file) || !statSync(file).isFile()) {
      record({ kind: 'http', method: req.method, path: pathname, status: 404 })
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    record({ kind: 'http', method: req.method, path: pathname, status: 200 })
    res.writeHead(200, { 'content-type': mediaType(file), 'cache-control': 'no-store' })
    res.end(readFileSync(file))
  }

  const wss = new WebSocketServer({ noServer: true })
  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== MUX_PATH) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => { wss.emit('connection', ws, req) })
  })

  wss.on('connection', (ws: WebSocket) => {
    const streams = new Map<string, StreamHandler>()
    record({ kind: 'ws-open' })
    ws.on('message', (data) => {
      let message: Json
      try {
        message = JSON.parse(String(data))
      } catch {
        record({ kind: 'ws-bad-frame' })
        return
      }
      record({ kind: 'ws-in', message: message.type === 'item' ? message.type : message })
      if (message.type === 'open') {
        const streamId = String(message.streamId)
        const channel: StreamChannel = {
          item: (value) => {
            if (ws.readyState !== 1) return
            ws.send(JSON.stringify({ type: 'item', streamId, value }))
          },
          error: (code, errorMessage, details = {}) => {
            if (ws.readyState !== 1) return
            ws.send(JSON.stringify({ type: 'error', streamId, error: { code, message: errorMessage, details } }))
          },
        }
        const handler = openStream(String(message.endpoint), message.payload, channel, streamId)
        streams.set(streamId, handler)
        return
      }
      if (message.type === 'cancel' || message.type === 'end') {
        const handler = streams.get(String(message.streamId))
        handler?.close()
        streams.delete(String(message.streamId))
        return
      }
      if (message.type === 'item') return
    })
    ws.on('close', () => {
      for (const handler of streams.values()) handler.close()
      streams.clear()
      record({ kind: 'ws-close' })
    })
    ws.on('error', (error) => { record({ kind: 'ws-error', message: String(error) }) })
  })


  return {
    server: httpServer,
    graph,
    packages,
    workspacePath,
    logPath: options.logFile,
    pid: process.pid,
    listen(port: number): Promise<number> {
      return new Promise((resolveListen) => {
        httpServer.listen(port, '127.0.0.1', () => {
          const address = httpServer.address()
          const actual = typeof address === 'object' && address !== null ? address.port : port
          record({ kind: 'listening', pid: process.pid, port: actual, graphRev: graph.rev, pluginCount: packages.length })
          resolveListen(actual)
        })
      })
    },
    async close(): Promise<void> {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>((resolveClose) => { wss.close(() => { resolveClose() }) })
      await new Promise<void>((resolveClose) => { httpServer.close(() => { resolveClose() }) })
      record({ kind: 'closed', pid: process.pid })
      if (logFd !== undefined) closeSync(logFd)
      if (options.workspacePath === undefined) {
        try { rmSync(workspacePath, { recursive: true, force: true }) } catch { /* best effort */ }
      }
    },
    logEntries(): Json[] {
      return [...logEntries]
    },
  }
}
