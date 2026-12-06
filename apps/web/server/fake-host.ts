/**
 * Composition root for the local controlled fake Host: generic transport +
 * explicit fixture backend. This file is a test fixture, not a runtime.
 */
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { dirname, resolve } from 'node:path'
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { BackendFailure, wireError, type FrontendBackend } from './backend.ts'
import { jsonValueSchema, type JsonObject, type JsonValue } from './contracts.ts'
import { createWebFrontend, type AllowRequest, type FrontendEvent, type WebFrontend } from './frontend.ts'
import { createFixtureBackend, type FixtureBackend } from './fixture-backend.ts'
import { createProductionRestFixture } from './production-rest-fixture.ts'
import { createMcpRestFixture } from './mcp-rest-fixture.ts'
import { createGoalRestFixture, type GoalRestFixture } from './goal-fixture.ts'

export interface FakeHostOptions {
  /** Built shell directory (apps/web/dist). */
  readonly distDir: string
  /** Package root whose installed @deepseek-ai packages supply plugin bundles. */
  readonly packageRoot: string
  /** Optional JSONL evidence log destination. */
  readonly logFile?: string
  /** Optional fixed workspace path; a temporary one is used otherwise. */
  readonly workspacePath?: string
  /** Optional caller policy; defaults to the transport's loopback policy. */
  readonly allowRequest?: AllowRequest
}

export interface FakeHost {
  readonly server: Server
  readonly frontend: WebFrontend
  readonly fixture: FixtureBackend
  /** Test-only goal REST surface, independent of the DSH wire fixture. */
  readonly goals: GoalRestFixture
  readonly workspacePath: string
  readonly logPath: string | undefined
  readonly pid: number
  listen(port: number): Promise<number>
  close(): Promise<void>
  logEntries(): JsonObject[]
}

function transportEvent(event: FrontendEvent): JsonObject {
  switch (event.kind) {
    case 'http':
      return { kind: event.kind, method: event.method, path: event.path, status: event.status }
    case 'plugin-serve':
      return { kind: event.kind, path: event.path, bytes: event.bytes }
    case 'plugin-miss':
      return { kind: event.kind, path: event.path }
    case 'ws-reject':
      return { kind: event.kind, reason: event.reason }
    case 'stream-open':
      return { kind: event.kind, streamId: event.streamId, endpoint: event.endpoint }
    case 'stream-close':
      return { kind: event.kind, streamId: event.streamId, reason: event.reason }
    case 'ws-open':
    case 'ws-close':
      return { kind: event.kind }
  }
}

/** Create the fake Host around the shared transport and the fixture backend. */
export function createFakeHost(options: FakeHostOptions): FakeHost {
  const distDir = resolve(options.distDir)
  const packageRoot = resolve(options.packageRoot)
  const logEntries: JsonObject[] = []
  let logFd: number | undefined
  if (options.logFile !== undefined) {
    mkdirSync(dirname(resolve(options.logFile)), { recursive: true })
    logFd = openSync(options.logFile, 'w')
  }
  const record = (event: JsonObject): void => {
    const row: JsonObject = { t: Date.now(), ...event }
    logEntries.push(row)
    if (logFd !== undefined) writeSync(logFd, JSON.stringify(row) + '\n')
  }

  const fixture = createFixtureBackend({
    ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
    log: record,
  })

  const loggedPayload = (payload: unknown): JsonValue => {
    const parsed = jsonValueSchema.safeParse(payload)
    return parsed.success ? parsed.data : null
  }

  // `HELM_FAKE_MODE=normal` keeps the controlled fixture but reports a normal,
  // unconfigured service so the narrow no-key guidance can be exercised.
  const rest = createProductionRestFixture(fixture, { demo: process.env.HELM_FAKE_MODE !== 'normal' })
  const mcp = createMcpRestFixture()
  const goals = createGoalRestFixture()

  const backend: FrontendBackend = {
    async call(method, payload, callOptions): Promise<JsonValue> {
      try {
        const value = await fixture.backend.call(method, payload, callOptions)
        const validated = jsonValueSchema.safeParse(value)
        if (!validated.success) {
          throw new BackendFailure('fake-host/invalid-json', 'fixture returned a non-JSON value')
        }
        record({ kind: 'rpc', method, args: loggedPayload(payload), result: 'ok' })
        return validated.data
      } catch (error) {
        record({ kind: 'rpc', method, args: loggedPayload(payload), result: wireError(error).code })
        throw error
      }
    },
    openStream(method, payload, streamOptions): () => void {
      record({ kind: 'stream-open', endpoint: method, payload: loggedPayload(payload) })
      return fixture.backend.openStream(method, payload, streamOptions)
    },
  }

  const frontend = createWebFrontend({
    distDir,
    packageRoot,
    backend,
    ...(options.allowRequest === undefined ? {} : { allowRequest: options.allowRequest }),
    onEvent: event => { record(transportEvent(event)) },
  })

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      if (await mcp.handle(req, res)) return
      if (await goals.handle(req, res)) return
      if (await rest.handle(req, res)) return
      await frontend.handleHttp(req, res)
    })().catch((error: unknown) => {
      record({ kind: 'http-error', message: String(error) })
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('fake host error')
      }
    })
  })
  const detach = frontend.attach(server)

  return {
    server,
    frontend,
    fixture,
    goals,
    workspacePath: fixture.workspacePath,
    logPath: options.logFile,
    pid: process.pid,
    listen(port: number): Promise<number> {
      return new Promise((resolveListen) => {
        server.listen(port, '127.0.0.1', () => {
          const address = server.address()
          const actual = typeof address === 'object' && address !== null ? address.port : port
          record({
            kind: 'listening',
            pid: process.pid,
            port: actual,
            graphRev: frontend.graph.rev,
            pluginCount: frontend.packages.length,
          })
          resolveListen(actual)
        })
      })
    },
    async close(): Promise<void> {
      mcp.close()
      goals.close()
      rest.close()
      await frontend.close()
      detach()
      await new Promise<void>((resolveClose) => { server.close(() => { resolveClose() }) })
      await fixture.dispose()
      record({ kind: 'closed', pid: process.pid })
      if (logFd !== undefined) closeSync(logFd)
    },
    logEntries(): JsonObject[] {
      return [...logEntries]
    },
  }
}
