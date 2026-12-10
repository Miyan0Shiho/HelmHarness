/** Real DSH/Service/Runtime/MCP/Chrome acceptance; only the Provider is scripted. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Browser, type Page } from 'playwright'
import type { Provider, ProviderRequest, ToolCall } from '../../../packages/runtime/src/index.ts'
import { createApplication } from '../../server/src/application.ts'
import { createDshBackend } from '../../server/src/dsh/index.ts'

const root = resolve(import.meta.dirname, '../../..')
const out = mkdtempSync(join(makeDirectory(join(root, 'output/v0.2.0')), 'capabilities-'))
const workspace = makeDirectory(join(out, 'workspace'))
const pidFile = join(out, 'mcp.pid')
const mcpPath = join(root, 'apps/server/tests/mcp-fixtures/stdio-server.mjs')
const checks: Record<string, boolean> = {}
const errors: string[] = []
const consoleErrors: string[] = []
const requests: ProviderRequest[] = []
const steps: { text: string; tools: readonly ToolCall[] }[] = []
const cookieRequests: { path: string; cookie: string }[] = []
const records: { kind: string; note: string }[] = []
const screenshots: string[] = []
const provider: Provider = {
  id: 'controlled-capabilities-acceptance', capabilities: { imageInput: true },
  async *stream(request, { signal }) {
    signal.throwIfAborted()
    requests.push(request)
    const step = steps.shift()
    assert.ok(step, 'Every controlled Provider call must have an explicit script step')
    if (step.text !== '') yield { type: 'content', delta: step.text }
    yield { type: 'turn', usage: null, message: { role: 'assistant', content: step.text,
      reasoning: '', toolCalls: step.tools, finishReason: step.tools.length > 0 ? 'tool_calls' : 'stop' } }
  },
}

function makeDirectory(path: string): string { mkdirSync(path, { recursive: true }); return path }
function plan(name: string, input: object, finalText: string): void {
  steps.push({ text: '', tools: [{ id: crypto.randomUUID(), name, argumentsJson: JSON.stringify(input) }] },
    { text: finalText, tools: [] })
}
async function until(test: () => boolean | Promise<boolean>, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) { if (await test()) return; await delay(30) }
  throw new Error('Timed out: ' + label)
}

const site = createServer((request, response) => {
  const path = new URL(request.url ?? '/', 'http://fixture.local').pathname
  cookieRequests.push({ path, cookie: request.headers.cookie ?? '' })
  if (path === '/record' && request.method === 'POST') {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', chunk => { body += String(chunk) })
    request.on('end', () => {
      const value: unknown = JSON.parse(body)
      if (typeof value === 'object' && value !== null && 'kind' in value && 'note' in value
        && typeof value.kind === 'string' && typeof value.note === 'string') records.push({ kind: value.kind, note: value.note })
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
    })
    return
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
    'set-cookie': 'helmSharedBrowser=proof; Path=/; SameSite=Lax; HttpOnly' })
  response.end(`<!doctype html><html lang="zh-CN"><head><title>${path === '/agent' ? 'Agent 页面' : '共享浏览器页面'}</title>
    <link rel="icon" href="data:,"><style>body{font:20px system-ui;background:#f6faf6;margin:0}button,input{font:20px system-ui;box-sizing:border-box}
    #counter{position:absolute;left:32px;top:32px;width:240px;height:50px}form{position:absolute;left:32px;top:110px}input{width:300px;height:44px}
    #save{display:block;width:180px;height:44px;margin-top:12px}h1{position:absolute;top:260px;left:32px}</style></head><body>
    <button id="counter">记录真实点击</button><form><input id="note" aria-label="备注"><button id="save">保存备注</button></form>
    <h1>${path === '/agent' ? 'Agent 已在同一实例导航' : '人与 Agent 共享此页面'}</h1>
    <script>async function record(kind,note){await fetch('/record',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({kind,note})});}
    document.querySelector('#counter').onclick=async e=>{await record('click','clicked');e.target.textContent='点击已保存';};
    document.querySelector('#note').onkeyup=e=>{void record('key',JSON.stringify({key:e.key,ctrl:e.ctrlKey,meta:e.metaKey,value:e.target.value}));};
    document.querySelector('form').onsubmit=async e=>{e.preventDefault();await record('note',document.querySelector('#note').value);document.querySelector('#save').textContent='备注已保存';};</script>
    </body></html>`)
})
await new Promise<void>(accept => { site.listen(0, '127.0.0.1', accept) })
const siteAddress = site.address(); assert.ok(siteAddress && typeof siteAddress === 'object')
const siteOrigin = 'http://127.0.0.1:' + siteAddress.port
const application = await createApplication({ dataDir: join(out, 'data'), workspace, webRoot: join(root, 'apps/web'),
  demo: true, environment: {}, providerFactory: () => provider,
  backendFactory: service => createDshBackend(service, { approvalTransport: 'waterfall' }) })
let browser: Browser | undefined
let page: Page | undefined
let failure: string | null = null
let mcpPid: number | undefined
const startedAt = new Date().toISOString()

try {
  const session = await application.service.createSession({ title: '能力整合实服务验收', cwd: workspace })
  const origin = await application.listen(0)
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' })
  await context.tracing.start({ screenshots: true, snapshots: true })
  page = await context.newPage()
  const activePage = page
  page.on('pageerror', error => { errors.push(error.message) })
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin === origin || url.origin === siteOrigin || url.protocol === 'data:' || url.protocol === 'blob:') await route.continue()
    else { errors.push('Unexpected browser destination: ' + url.origin); await route.abort() }
  })
  page.setDefaultTimeout(15_000)
  await page.goto(origin)
  const row = page.locator('[data-row-key="session:' + session.sessionId + '"]')
  await until(async () => {
    if (await row.isVisible()) return true
    const group = activePage.getByRole('treeitem').filter({ hasText: basename(workspace) }).first()
    if (await group.isVisible() && await group.getAttribute('aria-expanded') === 'false') await group.click()
    return false
  }, 'created session visible in the workspace tree')
  await row.click()
  await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor()
  async function shot(name: string): Promise<void> {
    const path = join(out, name + '.png'); await activePage.screenshot({ path, fullPage: true }); screenshots.push(path)
  }
  async function send(text: string, finalText: string, approve: boolean): Promise<void> {
    const editor = activePage.locator('[data-composer-input][contenteditable="true"]').last()
    await editor.fill(text); await editor.press('Enter')
    if (approve) {
      const card = activePage.locator('[data-approval-key]')
      await card.waitFor({ state: 'visible' })
      await card.getByRole('button', { name: '允许一次', exact: true }).click()
    }
    await until(async () => {
      const view = await application.service.getSession({ sessionId: session.sessionId })
      return view.activity.kind === 'idle' && view.messages.some(message => message.role === 'assistant' && message.content === finalText)
    }, finalText)
    await activePage.getByText(finalText, { exact: true }).waitFor()
  }

  // Real settings writes, exact trust fingerprint and real stdio handshake.
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: 'MCP 服务器', exact: true }).click()
  await page.locator('[data-mcp-add]').first().click()
  const editor = page.locator('[data-mcp-editor]')
  await editor.locator('[data-mcp-field="id"]').fill('picturelab')
  await editor.locator('[data-mcp-field="label"]').fill('真实本地 MCP 验收')
  await editor.locator('[data-mcp-field="command"]').fill(process.execPath)
  await editor.locator('[data-mcp-field="args"]').fill(mcpPath)
  for (const [key, value] of [['MCP_FIXTURE_PID_FILE', pidFile], ['MCP_FIXTURE_IMAGE_TOOL', 'capture_artifact'], ['FIXTURE_TOKEN', 'write-only-fixture-value']]) {
    assert.ok(key && value)
    await editor.locator('[data-mcp-secret-add]').click()
    const secretRow = editor.locator('[data-mcp-secret-row]').last()
    await secretRow.locator('[data-mcp-secret-key]').fill(key)
    await secretRow.locator('[data-mcp-secret-value]').fill(value)
  }
  await editor.locator('[data-mcp-save]').click()
  await page.locator('[data-mcp-review-panel]').waitFor()
  assert.ok(!await page.content().then(html => html.includes('write-only-fixture-value')))
  assert.equal(existsSync(pidFile), false, 'saving configuration must not start a process')
  await page.locator('[data-mcp-review-confirm]').check()
  await page.locator('[data-mcp-trust-confirm]').click()
  await page.locator('[data-mcp-session-select]').selectOption(session.sessionId)
  await page.locator('[data-mcp-connect]').click()
  await page.locator('[data-mcp-status][data-state="ready"]').waitFor()
  assert.ok(existsSync(pidFile)); mcpPid = Number(readFileSync(pidFile, 'utf8'))
  assert.ok(Number.isSafeInteger(mcpPid) && mcpPid > 0)
  checks.realMcpSettingsTrustAndProcess = true
  await shot('01-real-mcp-connected')
  await page.keyboard.press('Escape')

  plan('mcp__picturelab__capture_artifact', {}, '本地 MCP 图片工具已完成。')
  await send('调用已信任的本地 MCP 图片工具。', '本地 MCP 图片工具已完成。', true)
  const stored = await application.service.getSession({ sessionId: session.sessionId })
  const imageResult = stored.messages.find(message => message.role === 'tool' && message.contentBlocks?.some(block => block.type === 'image'))
  assert.ok(imageResult?.role === 'tool' && !imageResult.isError)
  assert.ok(requests.at(-1)?.messages.some(message => message.role === 'tool' && message.contentBlocks?.some(block => block.type === 'image')))
  const imageReady = () => activePage.locator('img').evaluateAll(images => images.some(image => image instanceof HTMLImageElement
    && image.complete && image.naturalWidth === 1 && image.naturalHeight === 1))
  async function revealToolResult(name: string) {
    const tool = activePage.locator('[data-tool="' + name + '"]').last()
    await tool.waitFor({ state: 'attached' })
    const group = tool.locator('xpath=ancestor::*[@data-chat-group-key][1]')
    const turn = await group.getAttribute('data-chat-turn')
    assert.ok(turn)
    const outer = activePage.locator('[data-turn-process="' + turn + '"]')
    if (await outer.getAttribute('aria-expanded') === 'false') await outer.click()
    const groupToggle = group.locator('[data-process-activity]')
    if (await groupToggle.isVisible() && await groupToggle.getAttribute('aria-expanded') === 'false') await groupToggle.click()
    await tool.waitFor({ state: 'visible' })
    const toggle = tool.getByRole('button').first()
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
    return tool
  }
  await revealToolResult('mcp__picturelab__capture_artifact')
  await until(imageReady, 'MCP image decoded in real DSH tool result')
  assert.ok(!await page.locator('body').innerText().then(text => text.includes('iVBORw0KGgoAAAANSUhEUgAAAAE')))
  checks.approvedMcpImageStoredAndRendered = true
  await shot('02-real-mcp-image')
  await page.reload()
  await row.click()
  await revealToolResult('mcp__picturelab__capture_artifact')
  await until(imageReady, 'persisted MCP image renders after reload')
  checks.imageSurvivesReload = true
  for (const mode of ['text', 'error']) {
    const final = '同一图片工具后续' + mode + '结果已完成。'
    plan('mcp__picturelab__capture_artifact', { mode }, final)
    await send('再次调用同一工具，返回' + mode + '。', final, true)
    const tool = await revealToolResult('mcp__picturelab__capture_artifact')
    await tool.getByText('same image tool, later ' + mode + ' result', { exact: true }).waitFor()
    assert.equal(await tool.locator('[data-helm-tool-image]').count(), 0)
    assert.equal(await tool.getAttribute('data-state'), mode === 'error' ? 'error' : 'ok')
  }
  checks.sameImageToolLaterTextAndError = true
  const image = imageResult.contentBlocks?.find(block => block.type === 'image')
  assert.ok(image?.type === 'image')
  const imagePath = join(workspace, 'local-raster-proof.png')
  writeFileSync(imagePath, Buffer.from(image.data, 'base64'))
  plan('read_image', { path: imagePath }, '本地文件图片读取已完成。')
  await send('读取验收工作目录中的图片。', '本地文件图片读取已完成。', false)
  const localImage = await revealToolResult('read_image')
  await until(() => localImage.locator('img').evaluateAll(images => images.some(image => image instanceof HTMLImageElement && image.complete && image.naturalWidth === 1)), 'read_image decoded')
  checks.readImageRendered = true

  // The panel uses the production manager, HTTP actions and real screencast.
  const openRight = page.getByRole('button', { name: '打开右侧边栏', exact: true })
  if (await openRight.isVisible()) await openRight.click()
  const guide = page.locator('[data-sidebar-right-guide-entry]').filter({ hasText: '浏览器' })
  if (await guide.count() > 0) await guide.first().click()
  await page.locator('[data-browser-start]').first().click()
  await page.locator('[data-browser-control-action="takeover"]').click()
  const address = page.locator('[data-browser-address]')
  await address.fill(siteOrigin + '/page'); await address.press('Enter')
  await until(async () => (await application.service.browsers.view(session.sessionId)).url === siteOrigin + '/page', 'real browser navigation')
  await until(() => activePage.locator('[data-browser-frame]').evaluate(image => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0), 'real frame decoded')
  const before = await application.service.browsers.view(session.sessionId)
  assert.ok(before.pageId)
  async function pointer(x: number, y: number): Promise<void> {
    const bounds = await activePage.locator('[data-browser-overlay]').boundingBox(); assert.ok(bounds)
    const view = await application.service.browsers.view(session.sessionId)
    await activePage.mouse.click(bounds.x + bounds.width * x / view.viewport.width, bounds.y + bounds.height * y / view.viewport.height)
  }
  await pointer(130, 55)
  await until(() => records.some(record => record.kind === 'click'), 'manual click persisted at real page server')
  await pointer(130, 130)
  await page.keyboard.insertText('shared-browser-note')
  await page.keyboard.press('Enter')
  await until(() => records.some(record => record.kind === 'note' && record.note === 'shared-browser-note'), 'manual text and Enter persisted')
  checks.panelManualActionsReachRealPage = true
  // A direct human key exercises Space's driver arm; normal panel typing uses the separate text arm.
  const keyView = await application.service.browsers.view(session.sessionId)
  assert.ok(keyView.pageId)
  const space = await application.service.browsers.dispatch(session.sessionId, { kind: 'key', key: ' ',
    requestId: crypto.randomUUID(), revision: keyView.revision, pageId: keyView.pageId })
  assert.equal(space.accepted, true)
  const keyRecorded = (key: string, ctrl: boolean, meta: boolean) => records.some(record => record.kind === 'key'
    && record.note === JSON.stringify({ key, ctrl, meta, value: 'shared-browser-note ' }))
  await until(() => keyRecorded(' ', false, false), 'Space inserts exactly one character')
  const keyboardReady = () => activePage.waitForFunction(() => document.activeElement === document.querySelector('[data-browser-input-sink]')
    && document.querySelector('[data-browser-panel]')?.getAttribute('data-pending') === ''
    && document.querySelector('[data-browser-panel]')?.getAttribute('data-observation-ready') === 'true')
  await keyboardReady()
  await page.keyboard.press('Control+b')
  await until(() => keyRecorded('b', true, false), 'Control shortcut does not insert text')
  await keyboardReady()
  await page.keyboard.press('Meta+b')
  await until(() => keyRecorded('b', false, true), 'Meta shortcut does not insert text')
  await keyboardReady()
  assert.ok(!(await page.locator('[data-browser-panel]').innerText()).includes('Unsupported human key'))
  await page.keyboard.press('Enter')
  await until(() => records.some(record => record.kind === 'note' && record.note === 'shared-browser-note '), 'Enter submits after shortcuts')
  checks.spaceAndShortcutsRetainBrowserKeySemantics = true
  await shot('03-real-browser-human')
  await page.locator('[data-browser-control-action="release"]').click()
  await until(async () => (await application.service.browsers.view(session.sessionId)).control === 'agent', 'return to Agent')
  plan('browser_navigate', { url: siteOrigin + '/agent' }, 'Agent 已使用共享浏览器继续导航。')
  await send('交还后继续用当前浏览器导航。', 'Agent 已使用共享浏览器继续导航。', true)
  const after = await application.service.browsers.view(session.sessionId)
  assert.equal(after.url, siteOrigin + '/agent')
  assert.equal(after.pageId, before.pageId)
  assert.ok(cookieRequests.some(request => request.path === '/agent' && request.cookie.includes('helmSharedBrowser=proof')))
  await until(() => address.inputValue().then(value => value === siteOrigin + '/agent'), 'Agent navigation projected to the same panel')
  checks.agentContinuesSamePageAndCookie = true
  await shot('04-real-browser-agent')
  plan('browser_screenshot', {}, '共享浏览器截图已完成。')
  await send('截取共享浏览器当前页面。', '共享浏览器截图已完成。', false)
  const browserImage = await revealToolResult('browser_screenshot')
  await until(() => browserImage.locator('img').evaluateAll(images => images.some(image => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 100)), 'browser_screenshot decoded')
  assert.ok(requests.at(-1)?.messages.some(message => message.role === 'tool' && message.contentBlocks?.some(block => block.type === 'image')))
  checks.browserToolImageRendered = true
  assert.ok(!await page.locator('body').innerText().then(text => text.includes('iVBORw0KGgoAAAANSUhEUgAAAAE')))
  await browserImage.locator('img').scrollIntoViewIfNeeded()
  await shot('05-real-browser-tool-image')
  await context.tracing.stop({ path: join(out, 'trace.zip') })
  assert.deepEqual(errors, []); assert.deepEqual(consoleErrors, []); assert.equal(steps.length, 0)
  checks.cleanConsole = true
} catch (error) {
  failure = error instanceof Error ? error.stack ?? error.message : String(error)
  if (page !== undefined) {
    await page.screenshot({ path: join(out, 'failure.png'), fullPage: true }).catch(() => {})
    writeFileSync(join(out, 'failure-dom.txt'), await page.locator('body').innerText().catch(() => 'unavailable'))
    await page.context().tracing.stop({ path: join(out, 'failure-trace.zip') }).catch(() => {})
  }
  console.error(failure)
  process.exitCode = 1
} finally {
  await browser?.close()
  await application.close()
  await new Promise<void>(accept => { site.close(() => { accept() }); site.closeAllConnections() })
  if (mcpPid !== undefined) {
    try { process.kill(mcpPid, 0); checks.mcpProcessReaped = false; process.exitCode = 1 }
    catch (error) { checks.mcpProcessReaped = error instanceof Error && 'code' in error && error.code === 'ESRCH' }
  }
  const files = ['apps/web/src/browser/BrowserPanel.tsx', 'apps/server/src/browser/playwright-driver.ts', 'apps/server/src/dsh/session-state.ts', 'apps/web/src/production/client.tsx', 'apps/web/src/tool-results/client.tsx', 'apps/web/src/tool-results/model.ts', 'apps/server/tests/mcp-fixtures/stdio-server.mjs']
  const sourceSha256 = Object.fromEntries(files.map(file => [file, createHash('sha256').update(readFileSync(join(root, file))).digest('hex')]))
  const report = { sourceSha256, startedAt, finishedAt: new Date().toISOString(),
    sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    scriptSha256: createHash('sha256').update(readFileSync(import.meta.filename)).digest('hex'),
    scope: 'Real DSH + Service + Runtime + SQLite + stdio MCP + production BrowserSession and Chrome; controlled Provider, local sites only',
    checks, failure, errors, consoleErrors, providerSteps: requests.length, screenshots, records,
    passed: failure === null && Object.values(checks).every(Boolean) }
  writeFileSync(join(out, 'evidence.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ ...report, output: out }, null, 2))
}
