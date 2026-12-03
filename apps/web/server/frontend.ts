/**
 * Generic Web frontend transport: boot injection, static shell, published
 * plugin bundles, unary RPC, and /api/remote.mux logical streams.
 *
 * It owns no Session, model, or fixture state. A FrontendBackend supplies one
 * unary answer or stream per call. HTTP and WebSocket admission share one
 * allowRequest policy; the caller may inject its own.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import { WebSocketServer } from 'ws'
import type { WebSocket } from 'ws'
import { wireError, type FrontendBackend } from './backend.ts'
import { bootInjectionHtml, composeBootGraph, type BootGraph, type ClientPackage } from './boot-graph.ts'
import {
  clientRequestSchema,
  jsonValueSchema,
  muxClientMessageSchema,
  packageManifestSchema,
  type JsonValue,
  type RpcResult,
} from './contracts.ts'

const MUX_PATH = '/api/remote.mux'
const PLUGIN_PREFIX = '/plugins/'
const MAX_BODY_BYTES = 4 * 1024 * 1024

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

export interface FrontendRequestInfo {
  readonly url: string
  readonly method: string
  readonly host: string | undefined
  readonly origin: string | undefined
  readonly secFetchSite: string | undefined
  readonly upgrade: boolean
}

export type AllowRequest = (request: FrontendRequestInfo) => boolean

export type FrontendEvent =
  | { kind: 'http'; method: string; path: string; status: number }
  | { kind: 'plugin-serve'; path: string; bytes: number }
  | { kind: 'plugin-miss'; path: string }
  | { kind: 'ws-open' }
  | { kind: 'ws-close' }
  | { kind: 'ws-reject'; reason: 'request' | 'protocol' }
  | { kind: 'stream-open'; streamId: string; endpoint: string }
  | { kind: 'stream-close'; streamId: string; reason: 'client' | 'backend' | 'error' | 'replace' }

export interface WebFrontendOptions {
  readonly distDir: string
  readonly packageRoot: string
  readonly backend: FrontendBackend
  /** Defaults to loopback Host/Origin only; the main server may inject its policy. */
  readonly allowRequest?: AllowRequest
  /** Optional transport observability (HTTP, plugin, WebSocket, stream lifecycle). */
  readonly onEvent?: (event: FrontendEvent) => void
}

export interface WebFrontend {
  readonly graph: BootGraph
  readonly packages: readonly ClientPackage[]
  handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void>
  attach(server: Server): () => void
  close(): Promise<void>
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined
}

function loopbackHostname(hostname: string): boolean {
  const normalized = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1'
}

/** Default admission: loopback Host, loopback Origin when present, no cross-site fetch. */
export function defaultAllowRequest(info: FrontendRequestInfo): boolean {
  if (info.secFetchSite === 'cross-site') return false
  if (info.host === undefined || info.host === '') return false
  let hostname: string
  try {
    hostname = new URL('http://' + info.host).hostname
  } catch {
    return false
  }
  if (!loopbackHostname(hostname)) return false
  if (info.origin !== undefined) {
    try {
      return loopbackHostname(new URL(info.origin).hostname)
    } catch {
      return false
    }
  }
  return true
}

function requestInfo(req: IncomingMessage, upgrade: boolean): FrontendRequestInfo {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  return {
    url: url.pathname + url.search,
    method: req.method ?? 'GET',
    host: headerValue(req, 'host'),
    origin: headerValue(req, 'origin'),
    secFetchSite: headerValue(req, 'sec-fetch-site'),
    upgrade,
  }
}

function mediaType(file: string): string {
  return MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'
}

function packageAssetPath(pkg: ClientPackage, relative: string): string | undefined {
  if (pkg.kind !== 'npm') return undefined
  const manifest = packageManifestSchema.parse(JSON.parse(readFileSync(resolve(pkg.dir, 'package.json'), 'utf8')))
  const assetExport = manifest.exports?.['./assets/*']
  let target: string | undefined
  if (typeof assetExport === 'string') target = assetExport
  else if (typeof assetExport === 'object' && assetExport !== null) {
    const fallback = Reflect.get(assetExport, 'default')
    if (typeof fallback === 'string') target = fallback
  }
  if (target === undefined || !target.includes('*')) return undefined
  return resolve(pkg.dir, target.replace('*', relative))
}

function safePluginFile(pkg: ClientPackage, relative: string): string | undefined {
  if (pkg.kind === 'local') {
    return relative === pkg.fileName ? pkg.clientPath : undefined
  }
  if (relative.startsWith('assets/')) {
    const asset = packageAssetPath(pkg, relative.slice('assets/'.length))
    if (asset === undefined || !asset.startsWith(pkg.dir + sep) || !existsSync(asset) || !statSync(asset).isFile()) return undefined
    return asset
  }
  if (!/^client(?:\.[A-Za-z0-9._-]+)?\.js(?:\.map)?$/u.test(relative)) return undefined
  const file = resolve(pkg.dir, 'lib', relative)
  return file.startsWith(pkg.dir + sep) && existsSync(file) && statSync(file).isFile() ? file : undefined
}

function sendJson(res: ServerResponse, status: number, value: JsonValue): void {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

function sendText(res: ServerResponse, status: number, value: string): void {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end(value)
}

function readJsonBody(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413 }> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        req.destroy()
        resolveBody({ ok: false, status: 413 })
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolveBody({ ok: true, value })
      } catch {
        resolveBody({ ok: false, status: 400 })
      }
    })
    req.on('error', () => { resolveBody({ ok: false, status: 400 }) })
  })
}

function badResponse(rpcId: string | null, code: string, message: string): JsonValue {
  return {
    type: 'server-response',
    rpcId,
    result: { ok: false, error: { code, message, details: {} } },
  }
}

/** Create the boot/static/RPC/mux transport over an injected backend. */
export function createWebFrontend(options: WebFrontendOptions): WebFrontend {
  const distDir = resolve(options.distDir)
  const packageRoot = resolve(options.packageRoot)
  const webRoot = resolve(distDir, '..')
  const { graph, packages } = composeBootGraph(packageRoot, webRoot)
  const injected = bootInjectionHtml(graph)
  const indexPath = resolve(distDir, 'index.html')
  const indexHtml = readFileSync(indexPath, 'utf8')
  if (!indexHtml.includes('</head>')) throw new Error('shell index.html has no </head>')
  const servedIndex = indexHtml.replace('</head>', '    ' + injected + '\n  </head>')
  const allowRequest = options.allowRequest ?? defaultAllowRequest
  const onEvent = options.onEvent ?? (() => {})
  const attached = new Set<{ server: Server; listener: (req: IncomingMessage, socket: import('node:net').Socket, head: Buffer) => void }>()
  const wss = new WebSocketServer({ noServer: true })

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const info = requestInfo(req, false)
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = decodeURIComponent(url.pathname)
    if (!allowRequest(info)) {
      sendText(res, 403, 'forbidden')
      onEvent({ kind: 'http', method: info.method, path: pathname, status: 403 })
      return
    }

    if (pathname.startsWith('/api/')) {
      const routeMethod = pathname.slice('/api/'.length)
      if (req.method !== 'POST') {
        sendText(res, 405, 'method not allowed')
        onEvent({ kind: 'http', method: info.method, path: pathname, status: 405 })
        return
      }
      const body = await readJsonBody(req)
      if (!body.ok) {
        sendJson(res, body.status, badResponse(null, 'gateway/bad-request', 'invalid JSON request body'))
        onEvent({ kind: 'http', method: info.method, path: pathname, status: body.status })
        return
      }
      const parsed = clientRequestSchema.safeParse(body.value)
      if (!parsed.success) {
        sendJson(res, 400, badResponse(null, 'gateway/bad-request', 'invalid client-request envelope'))
        onEvent({ kind: 'http', method: info.method, path: pathname, status: 400 })
        return
      }
      if (parsed.data.method !== routeMethod) {
        sendJson(res, 400, badResponse(parsed.data.rpcId, 'gateway/method-mismatch', 'route and envelope methods differ'))
        onEvent({ kind: 'http', method: info.method, path: pathname, status: 400 })
        return
      }
      const controller = new AbortController()
      const abort = (): void => { controller.abort() }
      res.on('close', abort)
      let result: RpcResult
      try {
        const value = await options.backend.call(routeMethod, parsed.data.payload, { signal: controller.signal })
        const validated = jsonValueSchema.safeParse(value)
        result = validated.success
          ? { ok: true, value: validated.data }
          : { ok: false, error: { code: 'backend/invalid-json', message: 'backend returned a non-JSON value', details: {} } }
      } catch (error) {
        if (controller.signal.aborted) return
        result = { ok: false, error: wireError(error) }
      } finally {
        res.off('close', abort)
      }
      const response: JsonValue = result.ok
        ? { type: 'server-response', rpcId: parsed.data.rpcId, result: { ok: true, value: result.value } }
        : {
            type: 'server-response',
            rpcId: parsed.data.rpcId,
            result: { ok: false, error: { code: result.error.code, message: result.error.message, details: result.error.details } },
          }
      sendJson(res, 200, response)
      return
    }

    if (pathname.startsWith(PLUGIN_PREFIX)) {
      const rest = pathname.slice(PLUGIN_PREFIX.length)
      const pkg = [...packages]
        .sort((left, right) => right.id.length - left.id.length)
        .find(candidate => rest.startsWith(candidate.id + '/'))
      if (pkg === undefined) {
        sendText(res, 404, 'unknown plugin package')
        onEvent({ kind: 'plugin-miss', path: pathname })
        return
      }
      const relative = rest.slice(pkg.id.length + 1)
      const file = safePluginFile(pkg, relative)
      if (file === undefined) {
        sendText(res, 404, 'plugin file not found')
        onEvent({ kind: 'plugin-miss', path: pathname })
        return
      }
      const body = readFileSync(file)
      onEvent({ kind: 'plugin-serve', path: pathname, bytes: body.length })
      res.writeHead(200, {
        'content-type': mediaType(file),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      res.end(body)
      return
    }

    if (pathname === '/' || pathname === '/index.html') {
      onEvent({ kind: 'http', method: info.method, path: pathname, status: 200 })
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(servedIndex)
      return
    }

    const file = resolve(distDir, '.' + pathname)
    if (!file.startsWith(distDir + sep) || !existsSync(file) || !statSync(file).isFile()) {
      sendText(res, 404, 'not found')
      onEvent({ kind: 'http', method: info.method, path: pathname, status: 404 })
      return
    }
    onEvent({ kind: 'http', method: info.method, path: pathname, status: 200 })
    res.writeHead(200, { 'content-type': mediaType(file), 'cache-control': 'no-store' })
    res.end(readFileSync(file))
  }

  function attach(server: Server): () => void {
    const listener = (req: IncomingMessage, socket: import('node:net').Socket, head: Buffer): void => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== MUX_PATH) return
      const info = requestInfo(req, true)
      if (!allowRequest(info)) {
        onEvent({ kind: 'ws-reject', reason: 'request' })
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => { wss.emit('connection', ws, req) })
    }
    server.on('upgrade', listener)
    const entry = { server, listener }
    attached.add(entry)
    return () => {
      server.off('upgrade', listener)
      attached.delete(entry)
    }
  }

  wss.on('connection', (ws: WebSocket) => {
    const streams = new Map<string, { cleanup: () => void; abort: AbortController }>()
    onEvent({ kind: 'ws-open' })

    const item = (streamId: string, value: JsonValue): void => {
      if (ws.readyState !== 1) return
      ws.send(JSON.stringify({ type: 'item', streamId, value }))
    }
    const closeStream = (streamId: string, reason: 'client' | 'backend' | 'error' | 'replace'): void => {
      const stream = streams.get(streamId)
      if (stream === undefined) return
      streams.delete(streamId)
      stream.abort.abort()
      try { stream.cleanup() } catch { /* dispose is best effort */ }
      onEvent({ kind: 'stream-close', streamId, reason })
    }

    ws.on('message', (data) => {
      let decoded: unknown
      try {
        const value: unknown = JSON.parse(String(data))
        decoded = value
      } catch {
        onEvent({ kind: 'ws-reject', reason: 'protocol' })
        ws.close(1008, 'invalid JSON')
        return
      }
      const parsed = muxClientMessageSchema.safeParse(decoded)
      if (!parsed.success) {
        onEvent({ kind: 'ws-reject', reason: 'protocol' })
        ws.close(1008, 'invalid mux message')
        return
      }
      const message = parsed.data
      if (message.type === 'open') {
        if (streams.has(message.streamId)) {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({
              type: 'error',
              streamId: message.streamId,
              error: { code: 'gateway/stream-duplicate', message: 'stream id is already open', details: {} },
            }))
          }
          return
        }
        const abort = new AbortController()
        onEvent({ kind: 'stream-open', streamId: message.streamId, endpoint: message.endpoint })
        let ended = false
        const finish = (error?: { code: string; message: string }): void => {
          if (ended) return
          ended = true
          if (error !== undefined) {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({
                type: 'error',
                streamId: message.streamId,
                error: { code: error.code, message: error.message, details: {} },
              }))
            }
            closeStream(message.streamId, 'error')
            return
          }
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'end', streamId: message.streamId }))
          }
          closeStream(message.streamId, 'backend')
        }
        let cleanup: () => void
        try {
          cleanup = options.backend.openStream(message.endpoint, message.payload, {
            emit: (value) => {
              const valid = jsonValueSchema.safeParse(value)
              if (!valid.success) {
                finish({ code: 'backend/invalid-json', message: 'backend emitted a non-JSON value' })
                return
              }
              item(message.streamId, valid.data)
            },
            end: finish,
            signal: abort.signal,
          })
        } catch (error) {
          const failure = wireError(error)
          finish({ code: failure.code, message: failure.message })
          return
        }
        if (ended) {
          abort.abort()
          try { cleanup() } catch { /* already settled */ }
          return
        }
        streams.set(message.streamId, { cleanup, abort })
        return
      }
      if (message.type === 'item') {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({
            type: 'error',
            streamId: message.streamId,
            error: { code: 'gateway/uplink-unsupported', message: 'this backend has no stream uplink', details: {} },
          }))
        }
        closeStream(message.streamId, 'client')
        return
      }
      closeStream(message.streamId, 'client')
    })

    ws.on('close', () => {
      for (const streamId of [...streams.keys()]) closeStream(streamId, 'client')
      onEvent({ kind: 'ws-close' })
    })
    ws.on('error', () => { onEvent({ kind: 'ws-close' }) })
  })

  return {
    graph,
    packages,
    handleHttp,
    attach,
    async close(): Promise<void> {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>((resolveClose) => { wss.close(() => { resolveClose() }) })
      for (const entry of attached) entry.server.off('upgrade', entry.listener)
      attached.clear()
    },
  }
}
