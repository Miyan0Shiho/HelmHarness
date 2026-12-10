/** Real DSH/Runtime/desktop coordinator/native fixture path. Never targets user apps. */
import assert from 'node:assert/strict'
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Browser, type Page } from 'playwright'
import { z } from 'zod'
import type { Provider, ProviderRequest, ToolMessage } from '../../../packages/runtime/src/index.ts'
import { createApplication } from '../../server/src/application.ts'
import { createDshBackend } from '../../server/src/dsh/index.ts'
import { defaultDesktopHelperPath } from '../../server/src/desktop/helper-client.ts'

const root = resolve(import.meta.dirname, '../../..')
const webRoot = resolve(process.env.HELMHARNESS_VERIFY_WEB_ROOT ?? join(root, 'apps/web'))
const fixturePath = resolve(process.env.HELMHARNESS_VERIFY_FIXTURE ?? join(root,
  'scripts/desktop/.fixture/HelmHarness Desktop Fixture.app/Contents/MacOS/helmharness-desktop-fixture'))
const helperPath = defaultDesktopHelperPath()
assert.equal(process.platform, 'darwin', 'this acceptance requires real macOS')
assert.ok(existsSync(fixturePath), 'build the project fixture first; this script never rebuilds the helper')
assert.ok(existsSync(helperPath), 'an already-built and authorized HelmHarness helper is required')
const output = join(root, 'apps/web/test-results/desktop-real-backend', new Date().toISOString().replaceAll(':', '-'))
const workspace = join(output, 'workspace')
mkdirSync(workspace, { recursive: true, mode: 0o700 })
const stateFile = join(output, 'fixture-state.json')
const State = z.object({ pid: z.number().int().positive(), windowNumber: z.number().int().positive(),
  buttonCount: z.number().int(), inputText: z.string(), returnCount: z.number().int() }).passthrough()
function fixtureState() { return State.parse(JSON.parse(readFileSync(stateFile, 'utf8'))) }
const App = z.object({ app: z.object({ appHandle: z.string(), pid: z.number().int() }) })
const Observation = z.object({ appHandle: z.string(), windowId: z.string(), snapshotId: z.string(), revision: z.number().int(),
  tree: z.string(), elements: z.array(z.object({ elementId: z.string(), title: z.string().nullable(), role: z.string() })),
  windows: z.array(z.object({ windowId: z.string(), isOnScreen: z.boolean() })) })
type Observed = z.infer<typeof Observation>
type Step = { name: string; input: () => object; verify?: (result: ToolMessage) => void; error?: boolean }
let plan: Step[] = []
let previous: Step | undefined
let finalText = ''
let appHandle = ''
let snapshot: Observed | undefined
let fixture: ChildProcess | undefined
let application: Awaited<ReturnType<typeof createApplication>> | undefined
let browser: Browser | undefined
let page: Page | undefined
let failure: string | undefined
const requests: ProviderRequest[] = []
const checks: Record<string, boolean> = {}
const errors: string[] = []
const screenshots: string[] = []
const toolResults: { name: string; isError: boolean; text: string; image: boolean }[] = []
const approvals: { toolName: string; buttonCount: number }[] = []
async function until(test: () => boolean | Promise<boolean>, label: string, ms = 15_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await test()) return
    await delay(30)
  }
  throw new Error('Timed out: ' + label)
}
function observeStep(): Step {
  return { name: 'desktop_observe', input: () => ({ appHandle, windowId: String(fixtureState().windowNumber) }),
    verify(result) {
      snapshot = Observation.parse(JSON.parse(result.content))
      assert.equal(snapshot.appHandle, appHandle)
      assert.equal(snapshot.windowId, String(fixtureState().windowNumber))
      assert.ok(snapshot.windows.some(window => window.windowId === snapshot?.windowId && window.isOnScreen))
      assert.ok(snapshot.tree.includes('HelmHarness Desktop Fixture'))
    } }
}
function target(title: string): object {
  assert.ok(snapshot)
  // AppKit text fields expose their label in the AX tree, while the native
  // element's title can be null. Resolve the unique field described by that
  // same observation rather than assuming every AX role has a title.
  const fields = snapshot.elements.filter(item => item.role === 'AXTextField')
  const element = snapshot.elements.find(item => item.title === title)
    ?? (title === 'Fixture Input' && fields.length === 1 && snapshot.tree.includes('"Fixture Input"') ? fields[0] : undefined)
  assert.ok(element, title + ' must be an actual observed element')
  return { appHandle, windowId: snapshot.windowId, snapshotId: snapshot.snapshotId,
    revision: snapshot.revision, elementId: element.elementId }
}
function invokeStep(expectedCount: number): Step {
  return { name: 'desktop_invoke', input: () => target('Fixture Button'), verify() {
    assert.equal(fixtureState().buttonCount, expectedCount)
  } }
}
const provider: Provider = {
  id: 'controlled-desktop-native-acceptance', capabilities: { imageInput: true },
  async *stream(request, { signal }) {
    signal.throwIfAborted(); requests.push(request)
    assert.ok(requests.length <= 24, 'bounded controlled Provider plan')
    if (previous !== undefined) {
      const result = request.messages.at(-1)
      assert.ok(result?.role === 'tool')
      assert.equal(result.isError, previous.error === true, previous.name + ' outcome')
      toolResults.push({ name: previous.name, isError: result.isError, text: result.content,
        image: result.contentBlocks?.some(block => block.type === 'image') === true })
      previous.verify?.(result)
    }
    const next = plan.shift(); previous = next
    if (next !== undefined) {
      yield { type: 'turn', usage: null, message: { role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
        toolCalls: [{ id: randomUUID(), name: next.name, argumentsJson: JSON.stringify(next.input()) }] } }
    } else {
      yield { type: 'content', delta: finalText }
      yield { type: 'turn', usage: null, message: { role: 'assistant', content: finalText, reasoning: '', toolCalls: [], finishReason: 'stop' } }
    }
  },
}
const startedAt = new Date().toISOString()
try {
  fixture = spawn(fixturePath, ['--state', stateFile], { stdio: ['ignore', 'ignore', 'pipe'] })
  fixture.stderr?.resume()
  await until(() => existsSync(stateFile), 'owned fixture state')
  assert.equal(fixtureState().pid, fixture.pid, 'only the exact process launched by this script is targeted')
  application = await createApplication({ dataDir: join(output, 'data'), workspace, webRoot, demo: true, environment: {},
    providerFactory: () => provider, backendFactory: service => createDshBackend(service, { approvalTransport: 'waterfall' }) })
  const active = application
  const session = await active.service.createSession({ title: '桌面实服务闭环', cwd: workspace })
  const origin = await active.listen(0)
  const before = await fetch(origin + '/api/sessions/' + session.sessionId + '/desktop').then(result => result.json())
  assert.equal(z.object({ connected: z.boolean() }).parse(before).connected, false)
  checks.stateReadDoesNotConnect = true
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' })
  await context.tracing.start({ screenshots: true, snapshots: true })
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin === origin || ['data:', 'blob:'].includes(url.protocol)) await route.continue()
    else { errors.push('Unexpected browser destination: ' + url.origin); await route.abort() }
  })
  page = await context.newPage()
  const ui = page
  ui.on('pageerror', error => { errors.push(error.message) })
  ui.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await ui.goto(origin)
  await ui.locator('[data-row-key="session:' + session.sessionId + '"]').click()
  async function shot(name: string) {
    const file = join(output, name + '.png'); await ui.screenshot({ path: file, fullPage: true }); screenshots.push(file)
  }
  async function send(text: string, completion: string, steps: Step[]) {
    assert.equal(plan.length, 0); previous = undefined; plan = steps; finalText = completion
    const editor = ui.locator('[data-composer-input][contenteditable="true"]').last()
    await editor.fill(text); await editor.press('Enter')
    await until(async () => {
      const pendingView = await active.service.getSession({ sessionId: session.sessionId })
      for (const approval of pendingView.approvals) {
        const card = ui.locator('[data-approval-key]').filter({ hasText: approval.toolName })
        if (await card.isVisible()) {
          const count = fixtureState().buttonCount
          if (approval.toolName === 'desktop_invoke' && completion === '真实桌面首次执行完成。') assert.equal(count, 0)
          if (approval.toolName === 'desktop_invoke' && completion === '归还后重新观察并继续完成。') assert.equal(count, 1)
          approvals.push({ toolName: approval.toolName, buttonCount: count })
          await card.getByRole('button', { name: '允许一次', exact: true }).click()
        }
      }
      const view = await active.service.getSession({ sessionId: session.sessionId })
      return view.activity.kind === 'idle' && view.messages.some(message => message.role === 'assistant' && message.content === completion)
    }, completion, 30_000)
    assert.equal(plan.length, 0)
  }
  await send('只操作本次项目自建窗口，检查权限、观察、点击并截图。', '真实桌面首次执行完成。', [
    { name: 'desktop_permissions', input: () => ({}), verify(result) {
      const permissions = z.object({ accessibility: z.boolean(), screenRecording: z.boolean() }).parse(JSON.parse(result.content))
      assert.equal(permissions.accessibility, true); assert.equal(permissions.screenRecording, true)
      checks.nativePermissionsActuallyGranted = true
    } },
    { name: 'desktop_get_app', input: () => ({ selector: String(fixture?.pid) }), verify(result) {
      const value = App.parse(JSON.parse(result.content)); assert.equal(value.app.pid, fixture?.pid); appHandle = value.app.appHandle
    } }, observeStep(), invokeStep(1), observeStep(),
    { name: 'desktop_screenshot', input: () => ({ appHandle, windowId: String(fixtureState().windowNumber) }), verify(result) {
      assert.ok(result.contentBlocks?.some(block => block.type === 'image' && block.mimeType === 'image/png'))
      checks.nativeScreenshotReachesNextProviderRequest = true
    } },
  ])
  checks.runtimeApprovedNativeActionAndAxReadback = true
  await shot('01-agent-completed')
  // Exercise the actual nested DSH disclosures before checking presentation.
  const imageTool = ui.locator('[data-tool="desktop_screenshot"]').last()
  await imageTool.waitFor({ state: 'attached' })
  const group = imageTool.locator('xpath=ancestor::*[@data-chat-group-key][1]')
  const turn = await group.getAttribute('data-chat-turn'); assert.ok(turn)
  const outer = ui.locator('[data-turn-process="' + turn + '"]')
  if (await outer.getAttribute('aria-expanded') === 'false') await outer.click()
  const groupToggle = group.locator('[data-process-activity]')
  if (await groupToggle.isVisible() && await groupToggle.getAttribute('aria-expanded') === 'false') await groupToggle.click()
  await imageTool.waitFor({ state: 'visible' })
  const toolToggle = imageTool.getByRole('button').first()
  if (await toolToggle.getAttribute('aria-expanded') !== 'true') await toolToggle.click()
  await until(() => imageTool.locator('img').evaluateAll(images => images.some(image => image instanceof HTMLImageElement
    && image.complete && image.naturalWidth > 200 && image.naturalHeight > 100)), 'real fixture screenshot decoded in DSH')
  assert.ok(!await imageTool.innerText().then(text => text.includes('iVBORw0KGgoAAAANSUhEUg')))
  checks.realNativeScreenshotDisplayedInDsh = true
  await shot('01b-native-image-visible')
  await ui.locator('[data-helm-desktop-entry]').click()
  await ui.locator('[data-desktop-owner]').filter({ hasText: '控制权在 Agent' }).waitFor()
  await ui.locator('[data-desktop-probe]').click()
  await ui.locator('[data-desktop-accessibility]').filter({ hasText: '已允许' }).waitFor()
  await ui.locator('[data-desktop-primary]').click()
  await ui.locator('[data-desktop-owner]').filter({ hasText: '你在控制桌面' }).waitFor()
  assert.equal(active.service.desktops.state().mode, 'human')
  checks.uiTakeoverChangesRealGlobalCoordinator = true
  await shot('02-human-takeover')
  await ui.locator('[data-desktop-close]').click()
  await send('在接管期间尝试同一按钮，应该被桌面门禁拒绝。', '接管期间已阻止 Agent 输入。', [
    { name: 'desktop_invoke', input: () => target('Fixture Button'), error: true, verify(result) {
      assert.ok(result.content.includes('DESKTOP_HUMAN_CONTROL')); assert.equal(fixtureState().buttonCount, 1)
    } },
  ])
  checks.humanGateBlocksApprovedRuntimeActionWithoutSideEffect = true
  await ui.locator('[data-helm-desktop-entry]').click()
  await ui.locator('[data-desktop-owner]').filter({ hasText: '你在控制桌面' }).waitFor()
  await ui.locator('[data-desktop-primary]').click()
  await ui.locator('[data-desktop-owner]').filter({ hasText: '控制权在 Agent' }).waitFor()
  assert.equal(active.service.desktops.state().mode, 'agent')
  await shot('03-returned-agent')
  await ui.locator('[data-desktop-close]').click()
  await send('归还后重新观察，再点击并更新输入框。', '归还后重新观察并继续完成。', [
    observeStep(), invokeStep(2), observeStep(),
    { name: 'desktop_set_value', input: () => ({ ...target('Fixture Input'), value: 'desktop-after-return' }) },
    observeStep(),
  ])
  await until(() => fixtureState().inputText === 'desktop-after-return', 'real fixture AX text persisted')
  assert.equal(fixtureState().buttonCount, 2)
  assert.ok(snapshot?.tree.includes('desktop-after-return'))
  checks.returnReobservesAndAgentContinuesOnSameRealWindow = true
  const persisted = await active.service.getSession({ sessionId: session.sessionId })
  assert.ok(persisted.messages.some(message => message.role === 'tool' && message.isError && message.content.includes('DESKTOP_HUMAN_CONTROL')))
  assert.ok(persisted.messages.some(message => message.role === 'tool' && message.contentBlocks?.some(block => block.type === 'image')))
  checks.nativeResultsAndBlockedAttemptPersisted = true
  assert.deepEqual(errors, [])
  checks.cleanDshConsole = true
  await shot('04-agent-continued')
  await context.tracing.stop({ path: join(output, 'trace.zip') })
} catch (error) {
  failure = error instanceof Error ? error.stack ?? error.message : String(error)
  process.exitCode = 1
  if (page !== undefined) {
    await page.screenshot({ path: join(output, 'failure.png'), fullPage: true }).catch(() => {})
    writeFileSync(join(output, 'failure-dom.txt'), await page.locator('body').innerText().catch(() => 'unavailable'))
  }
} finally {
  await browser?.close()
  await application?.close()
  if (fixture?.exitCode === null && fixture.signalCode === null) {
    const exit = new Promise<void>(done => fixture?.once('exit', () => { done() }))
    fixture.kill('SIGTERM')
    const timer = setTimeout(() => fixture?.kill('SIGKILL'), 2000)
    await exit; clearTimeout(timer)
  }
  checks.ownedFixtureExited = fixture !== undefined && (fixture.exitCode !== null || fixture.signalCode !== null)
  if (fixture?.pid !== undefined) {
    try { process.kill(fixture.pid, 0); checks.ownedFixtureExited = false }
    catch (error) { assert.ok(error instanceof Error && 'code' in error && error.code === 'ESRCH') }
  }
  const report = { startedAt, checkedAt: new Date().toISOString(), sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    scriptSha256: createHash('sha256').update(readFileSync(import.meta.filename)).digest('hex'),
    helperSha256: createHash('sha256').update(readFileSync(helperPath)).digest('hex'),
    fixturePid: fixture?.pid, checks, providerSteps: requests.length, approvals, toolResults, errors, screenshots,
    failure, passed: failure === undefined && Object.values(checks).every(Boolean), output }
  writeFileSync(join(output, 'evidence.json'), JSON.stringify(report, null, 2))
  if (!report.passed) process.exitCode = 1
  console.log(JSON.stringify(report, null, 2))
}
