/**
 * Real DSH shell acceptance for the MCP settings plugin.
 *
 * The service behind it is the test-only in-memory MCP REST fixture; the UI,
 * boot graph, settings navigation, native inputs and browser evidence are real.
 * Server-side manager semantics are covered by apps/server/tests/mcp-management.test.ts.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { Browser, BrowserContext, Page } from 'playwright'
import { z } from 'zod'
import { isMcpServersView, isMcpSessionView } from '../shared/mcp-contract.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..')
const outDir = join(webRoot, 'test-results', 'product-web')
const hostLog = join(outDir, 'mcp-host.jsonl')
const tracePath = join(outDir, 'mcp-trace.zip')
const secret = 'mcp-fixture-secret-value'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('MCP UI ASSERT FAILED: ' + message)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function startHost(): Promise<{ child: ReturnType<typeof spawn>; url: string; pid: number }> {
  const child = spawn(process.execPath, ['server/host.ts'], {
    cwd: webRoot,
    env: { ...process.env, HELM_FAKE_PORT: '0', HELM_FAKE_LOG: hostLog, HELM_FAKE_MODE: 'normal' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  const deadline = Date.now() + 20_000
  while (!stdout.includes('HELM_FAKE_HOST_READY')) {
    if (Date.now() > deadline) throw new Error('host timeout\n' + stderr)
    if (child.exitCode !== null) throw new Error('host exited\n' + stderr)
    await sleep(50)
  }
  const line = stdout.split('\n').find(candidate => candidate.includes('HELM_FAKE_HOST_READY'))
  assert(line !== undefined, 'ready line')
  const info = z.object({ url: z.string().url(), pid: z.number().int().positive() }).parse(JSON.parse(line.slice(line.indexOf('{'))))
  return { child, url: info.url, pid: info.pid }
}

async function stopHost(child: ReturnType<typeof spawn>): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode
  const exited = new Promise<number | null>((resolve) => { child.on('exit', code => { resolve(code) }) })
  child.kill('SIGTERM')
  return await exited
}

async function openMcpSettings(page: Page): Promise<void> {
  await page.locator('[data-helm-no-key-guide] button').click()
  await page.locator('[data-helm-settings]').waitFor({ timeout: 10_000 })
  const nav = page.getByRole('button', { name: 'MCP 服务器', exact: true })
  await nav.waitFor({ timeout: 10_000 })
  await nav.click()
  await page.locator('[data-mcp-settings]').waitFor({ timeout: 10_000 })
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  const host = await startHost()
  const created = await fetch(host.url + '/api/sessions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })
  assert(created.ok, 'create a native session for the connect target')
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  const screenshots: string[] = []

  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' })
    await context.tracing.start({ screenshots: true, snapshots: true })
    const page = await context.newPage()
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
    page.on('pageerror', error => { pageErrors.push(String(error)) })
    await page.goto(host.url + '/', { waitUntil: 'load', timeout: 30_000 })
    await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 25_000 })
    await page.waitForTimeout(500)

    const openStarted = Date.now()
    await openMcpSettings(page)
    const settingsOpenMs = Date.now() - openStarted
    assert((await page.locator('[data-mcp-settings]').innerText()).includes('MCP 服务器'), 'MCP settings page opened in native settings')
    assert((await page.locator('[data-mcp-summary]').innerText()).includes('0 个服务器'), 'empty server count is visible')
    assert(await page.locator('[data-mcp-session-select]').count() === 1, 'native session picker is present')
    screenshots.push('mcp-empty.png')
    await page.screenshot({ path: join(outDir, 'mcp-empty.png'), fullPage: true })

    // Add a stdio server with one write-only secret.
    await page.locator('[data-mcp-add]').first().click()
    const editor = page.locator('[data-mcp-editor]')
    await editor.waitFor({ timeout: 10_000 })
    const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-mcp-field'))
    assert(focused === 'id', 'editor moves focus to the first field')
    await editor.locator('[data-mcp-field="id"]').fill('fixture')
    await editor.locator('[data-mcp-field="label"]').fill('Fixture server')
    await editor.locator('[data-mcp-field="command"]').fill(process.execPath)
    await editor.locator('[data-mcp-field="args"]').fill('fixture-server.mjs\n--stdio')
    await editor.locator('[data-mcp-secret-add]').click()
    const secretRow = editor.locator('[data-mcp-secret-row]').last()
    await secretRow.locator('[data-mcp-secret-key]').fill('FIXTURE_TOKEN')
    await secretRow.locator('[data-mcp-secret-value]').fill(secret)
    screenshots.push('mcp-editor.png')
    await page.screenshot({ path: join(outDir, 'mcp-editor.png'), fullPage: true })
    await editor.locator('[data-mcp-save]').click()
    await page.locator('[data-mcp-review-panel]').waitFor({ timeout: 10_000 })
    const afterSave = await page.content()
    assert(!afterSave.includes(secret), 'the saved secret is not present in the DOM after save')
    assert((await page.locator('[data-mcp-review-panel]').innerText()).includes('FIXTURE_TOKEN'), 'review lists only the secret name')
    assert((await page.locator('[data-mcp-fingerprint]').innerText()).startsWith('sha256:'), 'review shows the exact configuration fingerprint')

    // Trust is an explicit second action.
    const trustButton = page.locator('[data-mcp-trust-confirm]')
    assert(await trustButton.isDisabled(), 'trust stays disabled before explicit confirmation')
    await page.locator('[data-mcp-review-confirm]').check()
    assert(await trustButton.isEnabled(), 'confirmation enables the explicit trust action')
    screenshots.push('mcp-review.png')
    await page.screenshot({ path: join(outDir, 'mcp-review.png'), fullPage: true })
    await trustButton.click()
    await page.getByText('已信任当前配置版本').waitFor({ timeout: 10_000 })

    // Connect to the selected native session.
    const connectButton = page.locator('[data-mcp-connect]')
    await connectButton.waitFor({ timeout: 10_000 })
    assert(await connectButton.isEnabled(), 'trusted server offers connect')
    await connectButton.click()
    await page.locator('[data-mcp-status][data-state="ready"]').waitFor({ timeout: 10_000 })
    assert((await page.locator('[data-mcp-status]').innerText()).includes('7 个工具'), 'connected status shows published tool count')
    screenshots.push('mcp-connected.png')
    await page.screenshot({ path: join(outDir, 'mcp-connected.png'), fullPage: true })

    // Disconnect leaves the configuration in place.
    await page.locator('[data-mcp-disconnect]').click()
    await page.locator('[data-mcp-status][data-state="idle"]').waitFor({ timeout: 10_000 })

    // A substantive edit invalidates the saved trust.
    await page.locator('[data-mcp-edit="fixture"]').click()
    const editAgain = page.locator('[data-mcp-editor]')
    await editAgain.locator('[data-mcp-field="args"]').fill('fixture-server.mjs\n--changed')
    await editAgain.locator('[data-mcp-save]').click()
    await page.getByText('配置已变更', { exact: true }).first().waitFor({ timeout: 10_000 })
    assert(await page.locator('[data-mcp-connect]').isDisabled(), 'connect is disabled after configuration change')
    assert((await page.locator('[data-mcp-review-panel]').innerText()).includes('原信任已失效'), 'stale trust explains the recovery step')

    // Review and trust the new fingerprint again.
    await page.locator('[data-mcp-review-confirm]').check()
    await page.locator('[data-mcp-trust-confirm]').click()
    await page.getByText('已信任当前配置版本').waitFor({ timeout: 10_000 })

    // Explicit clear removes the secret; omission alone does not.
    await page.locator('[data-mcp-edit="fixture"]').click()
    const clearEditor = page.locator('[data-mcp-editor]')
    const savedRow = clearEditor.locator('[data-mcp-secret-row]').filter({ has: page.getByText('已保存', { exact: true }) })
    assert(await savedRow.count() === 1, 'saved secret row is present')
    assert(await savedRow.locator('[data-mcp-secret-value]').inputValue() === '', 'saved secret value is never prefilled')
    await savedRow.locator('[data-mcp-secret-clear]').click()
    await clearEditor.locator('[data-mcp-save]').click()
    await page.locator('[data-mcp-review-panel]').waitFor({ timeout: 10_000 })
    const clearedText = await page.locator('[data-mcp-review-panel]').innerText()
    assert(!clearedText.includes('FIXTURE_TOKEN'), 'explicit clear removes the stored variable name')

    // Remove is a two-step action.
    await page.locator('[data-mcp-edit="fixture"]').click()
    await page.locator('[data-mcp-remove]').click()
    assert((await page.locator('[data-mcp-remove]').innerText()).includes('确认删除'), 'remove asks for confirmation')
    await page.locator('[data-mcp-remove]').click()
    await page.locator('[data-mcp-empty]').waitFor({ timeout: 10_000 })
    assert((await page.locator('[data-mcp-summary]').innerText()).includes('0 个服务器'), 'removed server disappears from the ledger')

    // A failed connection is shown with its stable code, and can be disconnected.
    await page.locator('[data-mcp-add]').first().click()
    const brokenEditor = page.locator('[data-mcp-editor]')
    await brokenEditor.locator('[data-mcp-field="id"]').fill('broken')
    await brokenEditor.locator('[data-mcp-field="command"]').fill('fail-connect')
    await brokenEditor.locator('[data-mcp-save]').click()
    await page.locator('[data-mcp-review-panel]').waitFor({ timeout: 10_000 })
    await page.locator('[data-mcp-review-confirm]').check()
    await page.locator('[data-mcp-trust-confirm]').click()
    await page.getByText('已信任当前配置版本').waitFor({ timeout: 10_000 })
    const brokenRow = page.locator('[data-mcp-server][data-server-id="broken"]')
    await brokenRow.locator('[data-mcp-connect]').click()
    await page.locator('[data-mcp-status-error]').waitFor({ timeout: 10_000 })
    assert((await page.locator('[data-mcp-status-error]').innerText()).includes('MCP_CONNECT_FAILED'), 'connection error shows its stable code')
    assert((await brokenRow.locator('[data-mcp-status]').innerText()).includes('连接失败'), 'failed state is written out, not color-only')
    screenshots.push('mcp-connect-error.png')
    await page.screenshot({ path: join(outDir, 'mcp-connect-error.png'), fullPage: true })
    await brokenRow.locator('[data-mcp-disconnect]').click()
    await brokenRow.locator('[data-mcp-status][data-state="idle"]').waitFor({ timeout: 10_000 })
    await page.locator('[data-mcp-edit="broken"]').click()
    await page.locator('[data-mcp-remove]').click()
    await page.locator('[data-mcp-remove]').click()
    await page.locator('[data-mcp-empty]').waitFor({ timeout: 10_000 })

    // Narrow layout and keyboard escape.
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(300)
    await page.locator('[data-mcp-add]').first().click()
    await page.locator('[data-mcp-editor]').waitFor({ timeout: 10_000 })
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    assert(overflow <= 1, 'narrow MCP settings has no horizontal overflow, got ' + String(overflow))
    screenshots.push('mcp-narrow-390.png')
    await page.screenshot({ path: join(outDir, 'mcp-narrow-390.png'), fullPage: true })
    await page.locator('[data-mcp-field="id"]').press('Escape')
    await page.locator('[data-mcp-editor]').waitFor({ state: 'detached', timeout: 10_000 })

    await context.tracing.stop({ path: tracePath })
    context = undefined
    await browser.close()
    browser = undefined

    const servers = await fetch(host.url + '/api/mcp/servers')
    assert(servers.ok, 'fixture REST remains reachable')
    assert(isMcpServersView(await servers.json()), 'final server view matches the shared contract')
    const sessionList = await fetch(host.url + '/api/sessions').then(response => response.json()) as Array<{ sessionId: string }>
    const session = await fetch(host.url + '/api/sessions/' + sessionList[0]!.sessionId + '/mcp')
    assert(session.ok && isMcpSessionView(await session.json()), 'final session view matches the shared contract')

    const exitCode = await stopHost(host.child)
    assert(exitCode === 0, 'fake host exits cleanly')
    assert(pageErrors.length === 0, 'no page errors: ' + pageErrors.join(' | '))
    const unexpectedConsole = consoleErrors.filter(item => !item.includes('status of 502'))
    assert(unexpectedConsole.length === 0, 'no unexpected console errors: ' + unexpectedConsole.join(' | '))

    const evidence = {
      checkedAt: new Date().toISOString(),
      url: host.url,
      hostPid: host.pid,
      shell: 'real DSH client shell over test-only MCP REST fixture',
      performance: {
        settingsOpenMs,
        pluginBundleBytes: statSync(join(webRoot, 'src/mcp/client.bundle.js')).size,
        condition: 'headless Chrome, 1280x900, local loopback fixture, cold settings navigation in the same process',
      },
      assertions: {
        nativeSettingsNavigation: true,
        secretWriteOnly: true,
        explicitTrust: true,
        fingerprintShown: true,
        connectToSelectedSession: true,
        toolCountPublished: true,
        disconnect: true,
        staleTrustAfterEdit: true,
        explicitSecretClear: true,
        omissionKeepsSecret: 'covered by server store test; UI clear is explicit',
        removeTwoStep: true,
        narrow390NoOverflow: true,
        keyboardEscape: true,
      },
      artifacts: { hostLog, trace: tracePath, screenshots: screenshots.map(name => join(outDir, name)) },
    }
    writeFileSync(join(outDir, 'mcp-settings.json'), JSON.stringify(evidence, null, 2) + '\n')
    console.log('PASS MCP settings UI acceptance')
    console.log(JSON.stringify({ screenshots: evidence.artifacts.screenshots, url: host.url }, null, 2))
  } finally {
    if (context !== undefined) await context.close().catch(() => {})
    if (browser !== undefined) await browser.close().catch(() => {})
    if (host.child.exitCode === null) await stopHost(host.child)
  }
}

await main()
