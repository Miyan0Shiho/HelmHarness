/** Actual DSH shell and production control component; native transport is a local route fixture. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { z } from 'zod'
import { createFakeHost } from '../server/fake-host.ts'
import type { DesktopManagerMode, DesktopManagerView, DesktopPermissionsView, DesktopSessionView } from '../shared/desktop-contract.ts'

const webRoot = resolve(import.meta.dirname, '..')
assert.equal(process.versions.node.split('.')[0], '26', 'run the project verification with Node 26')
const output = join(webRoot, 'test-results', 'desktop-controls')
const temp = mkdtempSync(join(tmpdir(), 'hh-desktop-ui-'))
mkdirSync(output, { recursive: true })
const host = createFakeHost({ distDir: join(webRoot, 'dist'), packageRoot: join(webRoot, 'node_modules'), workspacePath: temp })
const port = await host.listen(0)
const origin = 'http://127.0.0.1:' + String(port)
const counts = { reads: 0, permissions: 0, take: 0, release: 0, release_inputs: 0, recover: 0 }
let mode: DesktopManagerMode = 'agent'
let revision = 1
let permissionsAllowed = false
let holdTake = false
let releaseTake: (() => void) | null = null
let rejectRelease = false
let loseResponse: 'take' | 'release' | null = null
let failReads = false
let holdProbe = false
let releaseProbe: (() => void) | null = null
let browser: Browser | undefined
let context: BrowserContext | undefined
let activePage: Page | undefined
const screenshots: string[] = []
const errors: string[] = []
const pageErrors: string[] = []
const sessions = new Map<string, DesktopSessionView>()
const pageReads = new Map<Page, number>()
const unknownTimings: number[] = []
const faultChecks: Array<{ action: 'take' | 'release'; actualMode: DesktopManagerMode; readsWhileUnknown: number; recovery: 'polling' | 'keyboard' }> = []
const actions = z.object({ requestId: z.string(), action: z.enum(['take', 'release', 'release_inputs']).optional() })

function session(id: string): DesktopSessionView {
  const known = sessions.get(id)
  if (known !== undefined) return { ...known, control: mode }
  const value: DesktopSessionView = { sessionId: id, connected: false, status: 'idle', revision: 1,
    control: mode, inflight: [], artifactsDir: '/fixture/artifacts/' + id, lastTakeover: null }
  sessions.set(id, value)
  return value
}
function view(): DesktopManagerView {
  return { mode, revision, lease: null, sessions: [...sessions.keys()].map(session), lastTakeover: null, updatedAt: Date.now() }
}
async function createSession(title: string): Promise<string> {
  const created = await fetch(origin + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: temp, title }) })
  assert.equal(created.status, 201)
  const result = z.object({ sessionId: z.string() }).parse(await created.json())
  const record = z.object({ approvals: z.array(z.object({ approvalId: z.string() })) }).passthrough()
    .parse(await fetch(origin + '/api/sessions/' + result.sessionId).then(r => r.json()))
  for (const approval of record.approvals) await fetch(origin + '/api/approvals/' + approval.approvalId,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'deny' }) })
  return result.sessionId
}

try {
  const first = await createSession('桌面控制验收')
  const second = await createSession('第二桌面会话')
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' })
  await context.tracing.start({ screenshots: true, snapshots: true })
  const page = await context.newPage()
  activePage = page
  page.on('console', message => { if (message.type() === 'error' && !message.location().url.includes('/desktop')) errors.push(message.text()) })
  page.on('pageerror', error => { pageErrors.push(error.message) })
  await page.addInitScript(() => {
    const durations: number[] = []
    const observer = new PerformanceObserver(list => { for (const entry of list.getEntries()) durations.push(entry.duration) })
    observer.observe({ type: 'longtask', buffered: true })
    Object.defineProperty(window, '__desktopLongTasks', { value: durations })
  })
  await context.route('**/api/**', async route => {
    const url = new URL(route.request().url())
    const match = /^\/api\/sessions\/([^/]+)\/desktop(?:\/(control|recover|permissions))?$/.exec(url.pathname)
    if (url.pathname === '/api/desktop') {
      counts.reads += 1
      const source = route.request().frame().page()
      pageReads.set(source, (pageReads.get(source) ?? 0) + 1)
      if (failReads) return route.fulfill({ status: 503, json: { error: { code: 'fixture_offline', message: '桌面状态暂时不可读。' } } })
      return route.fulfill({ json: view() })
    }
    if (match === null) return route.continue()
    const id = decodeURIComponent(match[1] ?? '')
    const current = session(id)
    if (route.request().method() === 'GET') {
      counts.reads += 1
      const source = route.request().frame().page()
      pageReads.set(source, (pageReads.get(source) ?? 0) + 1)
      if (failReads) return route.fulfill({ status: 503, json: { error: { code: 'fixture_offline', message: '桌面状态暂时不可读。' } } })
      return route.fulfill({ json: current })
    }
    const input = actions.parse(route.request().postDataJSON())
    if (match[2] === 'permissions') {
      counts.permissions += 1
      if (holdProbe) await new Promise<void>(accept => { releaseProbe = accept })
      sessions.set(id, { ...current, connected: true, status: 'connected' })
      const permissions: DesktopPermissionsView = { accessibility: permissionsAllowed, screenRecording: permissionsAllowed,
        sessionLocked: false, platform: 'darwin', helperPath: '/fixture/HelmHarness Desktop Helper.app/Contents/MacOS/helmharness-desktop-native',
        settings: { accessibility: 'System Settings > Accessibility', screenRecording: 'System Settings > Screen Recording' } }
      return route.fulfill({ json: { requestId: input.requestId, accepted: true, permissions } })
    }
    if (match[2] === 'recover') {
      counts.recover += 1
      sessions.set(id, { ...current, status: 'idle', connected: false })
    } else {
      assert.ok(input.action)
      counts[input.action] += 1
      if (input.action === 'take' && holdTake) await new Promise<void>(accept => { releaseTake = accept })
      if (input.action === 'release' && rejectRelease) {
        rejectRelease = false
        return route.fulfill({ status: 409, json: { requestId: input.requestId, accepted: false,
          error: { code: 'permission_denied', message: '归还前重新观察失败，请检查权限后重试。' }, view: view(), session: session(id) } })
      }
      if (input.action === 'take') mode = 'human'
      if (input.action === 'release') mode = 'agent'
    }
    revision += 1
    if (input.action === loseResponse) {
      loseResponse = null
      failReads = true
      return route.abort('failed')
    }
    return route.fulfill({ json: { requestId: input.requestId, accepted: true, view: view(), session: session(id) } })
  })

  const started = performance.now()
  await page.goto(origin, { waitUntil: 'load' })
  const row = page.locator('[data-row-key="session:' + first + '"]')
  await row.click()
  const entry = page.locator('[data-helm-desktop-entry][data-desktop-session="' + first + '"]')
  await entry.waitFor()
  const firstPaintMs = performance.now() - started
  assert.equal(counts.reads, 0, 'closed control must stay entirely idle')
  const dialog = page.locator('[data-helm-desktop-dialog]')
  async function shoot(name: string): Promise<void> {
    const path = join(output, name)
    await page.screenshot({ path, fullPage: true, animations: 'disabled' })
    screenshots.push(path)
  }
  await shoot('01-entry.png')
  const cpu = await context.newCDPSession(page)
  await cpu.send('Performance.enable')
  const cpuBefore = await cpu.send('Performance.getMetrics')
  const openStart = performance.now()
  await entry.click()
  await page.locator('[data-desktop-owner]').filter({ hasText: '控制权在 Agent' }).waitFor()
  const openMs = performance.now() - openStart
  await page.waitForTimeout(250)
  const cpuAfter = await cpu.send('Performance.getMetrics')
  const openTaskMs = ((cpuAfter.metrics.find(item => item.name === 'TaskDuration')?.value ?? 0)
    - (cpuBefore.metrics.find(item => item.name === 'TaskDuration')?.value ?? 0)) * 1000
  assert.equal(counts.permissions, 0, 'opening never probes native permissions')
  await shoot('02-agent.png')
  await page.locator('[data-desktop-probe]').click()
  await page.locator('[data-desktop-permission-guide]').waitFor()
  assert.equal(counts.permissions, 1)
  assert.equal(await page.locator('[data-desktop-accessibility]').innerText(), '需要开启')
  await shoot('03-permissions-missing.png')
  permissionsAllowed = true
  await page.locator('[data-desktop-probe]').click()
  await page.locator('[data-desktop-accessibility]').filter({ hasText: '已允许' }).waitFor()
  assert.equal(await page.locator('[data-desktop-permission-guide]').count(), 0)
  holdTake = true
  await page.locator('[data-desktop-primary]').click()
  await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('[data-desktop-primary]')?.disabled === true)
  assert.equal(counts.take, 1)
  await page.locator('[data-desktop-primary]').evaluate(element => { element.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  assert.equal(counts.take, 1, 'duplicate click cannot issue a second control write')
  assert.ok(releaseTake)
  const settleTake: () => void = releaseTake
  settleTake()
  holdTake = false
  await page.locator('[data-desktop-owner]').filter({ hasText: '你在控制桌面' }).waitFor()
  await shoot('04-human.png')

  await page.locator('[data-desktop-close]').click()
  await dialog.waitFor({ state: 'detached' })
  assert.equal(await entry.innerText(), '桌面', 'closed header must not promise cached ownership')
  const otherPage = await context.newPage()
  otherPage.on('pageerror', error => { pageErrors.push(error.message) })
  await otherPage.goto(origin, { waitUntil: 'load' })
  await otherPage.locator('[data-row-key="session:' + second + '"]').click()
  await otherPage.locator('[data-helm-desktop-entry][data-desktop-session="' + second + '"]').click()
  await otherPage.locator('[data-desktop-owner]').filter({ hasText: '你在控制桌面' }).waitFor()
  await otherPage.locator('[data-desktop-primary]').click()
  await otherPage.locator('[data-desktop-owner]').filter({ hasText: '控制权在 Agent' }).waitFor()
  assert.equal(mode, 'agent')
  await otherPage.locator('[data-desktop-close]').click()
  const closedReads = pageReads.get(page) ?? 0
  await page.bringToFront()
  await page.waitForTimeout(2200)
  assert.equal(pageReads.get(page) ?? 0, closedReads, 'another session and focus must not restart closed polling')
  assert.equal(await entry.innerText(), '桌面')
  assert.equal(await entry.getAttribute('title'), '桌面控制')
  await shoot('09-multi-session-neutral.png')
  await entry.click()
  await page.locator('[data-desktop-owner]').filter({ hasText: '控制权在 Agent' }).waitFor()
  await page.locator('[data-desktop-primary]').click()
  await page.locator('[data-desktop-owner]').filter({ hasText: '你在控制桌面' }).waitFor()
  await otherPage.close()

  await page.locator('[data-desktop-release-inputs]').click()
  await page.getByRole('status').filter({ hasText: '按住的键与按钮已释放' }).waitFor()
  assert.equal(counts.release_inputs, 1)
  rejectRelease = true
  await page.locator('[data-desktop-primary]').click()
  await page.locator('[data-desktop-error]').filter({ hasText: '归还前重新观察失败' }).waitFor()
  assert.equal(mode, 'human')
  await shoot('05-return-error.png')
  await page.getByRole('button', { name: '重新读取', exact: true }).click()
  await page.locator('[data-desktop-error]').waitFor({ state: 'detached' })
  await page.locator('[data-desktop-primary]').click()
  await page.locator('[data-desktop-owner]').filter({ hasText: '控制权在 Agent' }).waitFor()
  assert.equal(counts.release, 3)

  permissionsAllowed = false
  await page.locator('[data-desktop-probe]').click()
  await page.locator('[data-desktop-permission-guide]').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  for (const action of ['take', 'release'] satisfies Array<'take' | 'release'>) {
    if (action === 'release') {
      await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
      await page.evaluate(() => { document.body.toggleAttribute('data-ds-dark-theme', true) })
    }
    loseResponse = action
    const beforeWrite = counts[action]
    const faultStart = performance.now()
    await page.locator('[data-desktop-primary]').click()
    await page.locator('[data-desktop-owner]').filter({ hasText: '控制权待确认' }).waitFor()
    unknownTimings.push(performance.now() - faultStart)
    assert.equal(mode, action === 'take' ? 'human' : 'agent', 'fixture accepts action before losing its response')
    assert.equal(await entry.innerText(), '桌面待确认')
    assert.equal(await entry.getAttribute('title'), '控制权待确认')
    assert.equal(await dialog.getAttribute('data-desktop-mode'), 'unknown')
    assert.equal(await page.locator('[data-desktop-primary]').count(), 0, 'unknown state cannot offer a cached ownership action')
    assert.equal(await page.locator('[data-desktop-release-inputs]').isDisabled(), true)
    assert.equal(await page.locator('[data-desktop-connection]').innerText(), '待确认')
    assert.equal(await dialog.getByText('Agent 的鼠标与键盘操作已暂停。', { exact: true }).count(), 0)
    const reread = page.locator('[data-desktop-refresh]')
    const bodyBox = await dialog.boundingBox()
    const retryBox = await reread.boundingBox()
    assert.ok(bodyBox && retryBox)
    assert.ok(retryBox.y >= bodyBox.y && retryBox.y + retryBox.height <= bodyBox.y + bodyBox.height,
      'reconciliation action must be visible without scrolling at 390px')
    const readsBeforeUnknown = counts.reads
    if (action === 'release') await reread.click()
    await page.waitForTimeout(2200)
    assert.ok(counts.reads > readsBeforeUnknown, 'periodic reads attempt reconciliation during 503')
    assert.equal(await page.locator('[data-desktop-owner]').innerText(), '控制权待确认')
    if (action === 'take') assert.match(await page.locator('[data-desktop-error]').innerText(), /请求结果尚未确认/,
      'automatic recovery must start with the unconfirmed action error still present')
    assert.equal(counts[action], beforeWrite + 1, 'transport failure must not replay accepted control writes')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    assert.equal(await dialog.evaluate(element => element.scrollWidth > element.clientWidth), false)
    await shoot('10-unknown-' + action + '-390' + (action === 'release' ? '-dark' : '-light') + '.png')
    for (let index = 0; index < 8; index += 1) {
      await page.keyboard.press('Tab')
      assert.equal(await page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null), true)
    }
    failReads = false
    if (action === 'release') {
      await reread.focus()
      await page.keyboard.press('Enter')
    }
    await page.locator('[data-desktop-owner]').filter({ hasText: action === 'take' ? '你在控制桌面' : '控制权在 Agent' }).waitFor()
    await page.locator('[data-desktop-error]').waitFor({ state: 'detached' })
    assert.equal(await page.locator('[data-desktop-refresh]').count(), 0)
    assert.equal(counts[action], beforeWrite + 1)
    faultChecks.push({ action, actualMode: mode, readsWhileUnknown: counts.reads - readsBeforeUnknown,
      recovery: action === 'release' ? 'keyboard' : 'polling' })
  }
  await shoot('11-reconciled-agent-390-dark.png')
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
  await page.evaluate(() => { document.body.toggleAttribute('data-ds-dark-theme', false) })
  await page.setViewportSize({ width: 1280, height: 900 })

  sessions.set(first, { ...session(first), status: 'quarantined', connected: false })
  revision += 1
  await page.locator('[data-desktop-connection]').filter({ hasText: '已隔离' }).waitFor()
  await shoot('06-quarantined.png')
  await page.locator('[data-desktop-recover]').click()
  await page.locator('[data-desktop-connection]').filter({ hasText: '尚未连接' }).waitFor()
  assert.equal(counts.recover, 1)
  assert.equal(await page.locator('[data-desktop-accessibility]').innerText(), '尚未检查')

  await page.locator('[data-desktop-close]').click()
  await dialog.waitFor({ state: 'detached' })
  await page.setViewportSize({ width: 390, height: 844 })
  await entry.click()
  await page.locator('[data-desktop-owner]').waitFor()
  await shoot('07-narrow.png')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  assert.equal(await dialog.evaluate(element => element.scrollWidth > element.clientWidth), false)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-helm-desktop-entry') === true)
  const readsAfterClose = counts.reads
  await page.waitForTimeout(2200)
  assert.equal(counts.reads, readsAfterClose, 'closing removes the polling loop')
  await page.reload()
  await page.locator('[data-helm-desktop-entry]').waitFor()
  assert.equal(counts.reads, readsAfterClose, 'reload does not connect or poll before opening')
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.locator('[data-row-key="session:' + second + '"]').click()
  await page.locator('[data-helm-desktop-entry][data-desktop-session="' + second + '"]').click()
  await page.locator('[data-desktop-connection]').filter({ hasText: '尚未连接' }).waitFor()
  assert.equal(await page.locator('[data-desktop-accessibility]').innerText(), '尚未检查')
  holdProbe = true
  await page.locator('[data-desktop-probe]').click()
  await page.waitForFunction(() => document.querySelector('[data-desktop-probe]')?.textContent === '检查中…')
  await page.locator('[data-desktop-close]').click()
  await dialog.waitFor({ state: 'detached' })
  await page.locator('[data-row-key="session:' + first + '"]').click()
  await page.locator('[data-helm-desktop-entry][data-desktop-session="' + first + '"]').click()
  await page.locator('[data-desktop-owner]').waitFor()
  await page.locator('[data-desktop-close]').click()
  await dialog.waitFor({ state: 'detached' })
  await page.locator('[data-row-key="session:' + second + '"]').click()
  await page.locator('[data-helm-desktop-entry][data-desktop-session="' + second + '"]').click()
  await page.locator('[data-desktop-owner]').waitFor()
  assert.ok(releaseProbe)
  const settleProbe: () => void = releaseProbe
  settleProbe()
  holdProbe = false
  await page.waitForTimeout(200)
  assert.equal(await page.locator('[data-desktop-accessibility]').innerText(), '尚未检查', 'a late B probe must not overwrite a new B after B→A→B')
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.evaluate(() => { document.body.toggleAttribute('data-ds-dark-theme', true) })
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(255, 255, 255)')
  await shoot('08-dark.png')
  const metrics = await page.evaluate(() => {
    const value: unknown = Reflect.get(window, '__desktopLongTasks')
    const tasks = Array.isArray(value) ? value.filter((item): item is number => typeof item === 'number') : []
    const resources = performance.getEntriesByType('resource').filter((entry): entry is PerformanceResourceTiming => entry instanceof PerformanceResourceTiming)
    return { longTaskMaxMs: Math.max(0, ...tasks), resourceRequests: resources.length,
      transferBytes: resources.reduce((sum, entry) => sum + entry.transferSize, 0) }
  })
  assert.deepEqual(errors, [])
  assert.deepEqual(pageErrors, [])
  await context.tracing.stop({ path: join(output, 'trace.zip') })
  const files = ['DesktopControl.tsx', 'api.ts', 'display.ts', 'useDesktop.ts']
  const sourceFiles = Object.fromEntries(files.map(file => [file,
    createHash('sha256').update(readFileSync(join(webRoot, 'src/desktop', file))).digest('hex')]))
  writeFileSync(join(output, 'evidence.json'), JSON.stringify({ kind: 'desktop-controls-ui-fixture', source: 'production component, controlled native route fixture',
    node: process.version, sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: webRoot, encoding: 'utf8' }).trim(), sourceFiles,
    checks: { closedIdle: true, noImplicitProbe: true, permissions: true, takeReturn: true, duplicateWrite: true,
      releaseInputs: true, failedReturnRecovery: true, quarantineRecovery: true, narrow: true, keyboardFocus: true,
      pollingDisposed: true, reloadIdle: true, sessionSwitch: true, lateResponseGeneration: true,
      unknownWriteResponseRecovery: true, pollingClearsUnconfirmedActionError: true },
    faultChecks, closedHeaderAcrossSessions: true,
    counts, metrics: { firstPaintMs, openMs, openTaskMs, unknownTimings, ...metrics }, screenshots, errors, pageErrors }, null, 2) + '\n')
  console.log(JSON.stringify({ passed: true, output, counts, metrics: { firstPaintMs, openMs, openTaskMs, ...metrics } }))
} catch (error) {
  await activePage?.screenshot({ path: join(output, 'failure.png'), fullPage: true }).catch(() => {})
  writeFileSync(join(output, 'failure.json'), JSON.stringify({ error: error instanceof Error ? error.stack : String(error),
    counts, errors, pageErrors }, null, 2) + '\n')
  console.error(error)
  process.exitCode = 1
} finally {
  if (releaseTake !== null) { const finish: () => void = releaseTake; finish() }
  if (releaseProbe !== null) { const finish: () => void = releaseProbe; finish() }
  await context?.tracing.stop({ path: join(output, 'last-trace.zip') }).catch(() => {})
  await browser?.close()
  await host.close()
  rmSync(temp, { recursive: true, force: true })
  writeFileSync(join(output, 'cleanup.json'), JSON.stringify({ browserClosed: true, hostClosed: true,
    workspaceRemoved: true, origin, runnerPid: process.pid }, null, 2) + '\n')
}
