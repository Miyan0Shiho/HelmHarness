/** CLI: controlled Host for the right-Sidebar browser panel acceptance. */
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFixtureBackend } from '../server/fixture-backend.ts'
import { createProductionRestFixture } from '../server/production-rest-fixture.ts'
import { createWebFrontend } from '../server/frontend.ts'
import type { FrontendBackend } from '../server/backend.ts'
import type { WebFrontend } from '../server/frontend.ts'
import { createBrowserFixture } from './browser-fixture.ts'
import { createGoalRestFixture } from '../server/goal-fixture.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..')
const distDir = join(webRoot, 'dist')
const packageRoot = join(webRoot, 'node_modules')
const port = Number(process.env.HELM_BROWSER_PORT ?? '4339')
let listeningPort = port

const fixture = createFixtureBackend({})
const rest = createProductionRestFixture(fixture, { demo: true })
const browserFixture = createBrowserFixture({
  baseUrl: () => 'http://127.0.0.1:' + String(listeningPort),
})
const goals = createGoalRestFixture()

const backend: FrontendBackend = {
  call: (method, payload, options) => fixture.backend.call(method, payload, options),
  openStream: (method, payload, options) => fixture.backend.openStream(method, payload, options),
}

const frontend: WebFrontend = createWebFrontend({ distDir, packageRoot, backend })
const server = createServer((req, res) => {
  void (async () => {
    if (await browserFixture.handle(req, res)) return
    if (await goals.handle(req, res)) return
    if (await rest.handle(req, res)) return
    await frontend.handleHttp(req, res)
  })().catch((error: unknown) => {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('browser fixture host error: ' + String(error))
    }
  })
})
const detach = frontend.attach(server)
await new Promise<void>((resolve, reject) => {
  server.once('error', reject)
  server.listen(Number.isFinite(port) ? port : 4339, '127.0.0.1', () => { resolve() })
})
const address = server.address()
listeningPort = typeof address === 'object' && address !== null ? address.port : port
process.stdout.write('HELM_BROWSER_HOST_READY ' + JSON.stringify({
  url: 'http://127.0.0.1:' + String(listeningPort),
  port: listeningPort,
  pid: process.pid,
}) + '\n')

let closing = false
async function shutdown(): Promise<void> {
  if (closing) return
  closing = true
  await browserFixture.close()
  goals.close()
  rest.close()
  await frontend.close()
  detach()
  await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  await fixture.dispose()
  process.exit(0)
}
process.on('SIGINT', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
