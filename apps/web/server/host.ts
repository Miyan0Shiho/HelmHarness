/** CLI: build-independent starter for the local fake backend. */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFakeHost } from './fake-host.ts'

const here = dirname(fileURLToPath(import.meta.url))
const distDir = join(here, '..', 'dist')
const packageRoot = join(here, '..', 'node_modules')
const port = Number(process.env.HELM_FAKE_PORT ?? '4319')
const logFile = process.env.HELM_FAKE_LOG

const host = await createFakeHost({
  distDir,
  packageRoot,
  ...(logFile === undefined || logFile === '' ? {} : { logFile }),
})
const actual = await host.listen(Number.isFinite(port) ? port : 4319)
process.stdout.write('HELM_FAKE_HOST_READY ' + JSON.stringify({
  url: 'http://127.0.0.1:' + String(actual),
  port: actual,
  pid: process.pid,
  log: logFile ?? null,
}) + '\n')

let closing = false
async function shutdown(): Promise<void> {
  if (closing) return
  closing = true
  await host.close()
  process.exit(0)
}
process.on('SIGINT', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
