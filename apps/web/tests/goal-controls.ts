/**
 * Controlled browser acceptance for the persistent-goal header control.
 *
 * Boots the real DSH Web shell and the production plugin bundle, with the
 * test-only goal REST fixture. It is not a real-service/model acceptance: the
 * real Service/Runtime/SQLite/driver path is verified by the server owner.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { Browser, BrowserContext, Page } from 'playwright'
import { z } from 'zod'
import { createFakeHost } from '../server/fake-host.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..')
const outDir = join(webRoot, 'test-results', 'goal-controls')
const hostLog = join(outDir, 'goal-host.jsonl')
const tracePath = join(outDir, 'goal-trace.zip')
const tempRoot = mkdtempSync(join(tmpdir(), 'helm-goal-ui-'))
const evidencePath = join(outDir, 'goal-evidence.json')

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('GOAL ASSERT FAILED: ' + message)
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  const host = createFakeHost({
    distDir: join(webRoot, 'dist'),
    packageRoot: join(webRoot, 'node_modules'),
    logFile: hostLog,
    workspacePath: tempRoot,
  })
  const port = await host.listen(0)
  const url = 'http://127.0.0.1:' + String(port)
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  const consoleErrors: string[] = []
  const expectedGoalConsoleErrors: string[] = []
  const pageErrors: string[] = []
  const badResponses: string[] = []
  const screenshots: string[] = []
  const assertions: Record<string, boolean | string | number> = {}
  const timings: Record<string, number> = {}
  let failure: unknown

  const sessionRecordSchema = z.object({ sessionId: z.string() })

  async function createSession(cwd: string): Promise<string> {
    const response = await fetch(url + '/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd, title: '持续目标 UI' }),
    })
    assert(response.status === 201, 'REST Session creation succeeds')
    const record = sessionRecordSchema.parse(await response.json())
    // The controlled REST fixture also stages one native approval. Settle it so
    // the goal header, not an approval card, is the object under test.
    const view = await fetch(url + '/api/sessions/' + encodeURIComponent(record.sessionId)).then(item => item.json()) as {
      approvals?: { approvalId: string }[]
    }
    for (const approval of view.approvals ?? []) {
      const settled = await fetch(url + '/api/approvals/' + encodeURIComponent(approval.approvalId), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'deny' }),
      })
      assert(settled.ok, 'fixture approval settles')
    }
    return record.sessionId
  }

  async function openSession(page: Page, sessionId: string): Promise<void> {
    await page.locator('[data-row-key="session:' + sessionId + '"]').waitFor({ timeout: 20_000 })
    await page.locator('[data-row-key="session:' + sessionId + '"]').click()
    await page.locator('[data-helm-goal-entry][data-goal-session="' + sessionId + '"]').waitFor({ timeout: 20_000 })
  }

  async function openGoal(page: Page): Promise<void> {
    await page.locator('[data-helm-goal-entry]').click()
    await page.locator('[data-helm-goal-dialog]').waitFor({ timeout: 10_000 })
  }

  async function closeGoal(page: Page): Promise<void> {
    if (await page.locator('[data-helm-goal-dialog]').count() === 0) return
    await page.locator('[data-goal-close]').click()
    await page.locator('[data-helm-goal-dialog]').waitFor({ state: 'detached', timeout: 10_000 })
  }

  async function refreshFromFocus(page: Page): Promise<void> {
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')) })
    await page.waitForTimeout(350)
  }

  async function shoot(page: Page, name: string): Promise<void> {
    const path = join(outDir, name)
    await page.waitForTimeout(260)
    await page.screenshot({ path, fullPage: true })
    screenshots.push(path)
  }

  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' })
    await context.tracing.start({ screenshots: true, snapshots: true })
    const page = await context.newPage()
    page.on('console', message => {
      if (message.type() !== 'error') return
      // The deliberate 409/400/aborted control paths make Chrome log a
      // resource failure; those are expected and recorded separately.
      if (message.location().url.includes('/goal')) expectedGoalConsoleErrors.push(message.text())
      else consoleErrors.push(message.text())
    })
    page.on('pageerror', error => { pageErrors.push(String(error)) })
    page.on('response', response => { if (response.status() >= 400) badResponses.push(String(response.status()) + ' ' + response.url()) })

    await page.goto(url + '/', { waitUntil: 'load', timeout: 30_000 })
    await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 25_000 })

    const sessionA = await createSession(join(tempRoot, 'a'))
    await openSession(page, sessionA)
    await shoot(page, 'goal-entry-none.png')

    assert(await page.locator('[data-helm-goal-entry]').getAttribute('data-goal-status') === 'none', 'no-goal Session reports status none')
    const entryBox = await page.locator('[data-helm-goal-entry]').boundingBox()
    assert(entryBox !== null && entryBox.height <= 40, 'no-goal entry stays a compact header control')
    const beforeEmpty = host.goals.counts()
    await openGoal(page)
    assert((await page.locator('[data-helm-goal-dialog]').innerText()).includes('本会话没有持续目标'), 'empty state names the absent goal')
    assert((await page.locator('[data-helm-goal-dialog]').innerText()).includes('读取不会启动续行'), 'empty state explains read semantics')
    await closeGoal(page)
    const afterEmpty = host.goals.counts()
    assert(afterEmpty.get > beforeEmpty.get, 'opening the empty state performs a read')
    assert(afterEmpty.control === beforeEmpty.control, 'opening the empty state performs no control write')
    assertions.emptyGoalDoesNotWrite = true

    // Seeded projection: active but disarmed. A read must not arm it.
    host.goals.seed(sessionA, {
      status: 'active',
      revision: 5,
      roundsUsed: 2,
      maxRounds: 20,
      armed: false,
      lastAction: 'idle',
      objective: '把 v0.2.0 的持续目标控制接到真实 DSH 前端，并验证停止/恢复与预算边界',
      progress: [
        { at: Date.now() - 90_000, note: '读取 goals 的 HTTP 与 driver 状态。' },
        { at: Date.now() - 30_000, note: '开始实现 header 入口与按需详情。' },
      ],
      evidence: [
        { at: Date.now() - 60_000, kind: 'test', summary: '受控 fixture 提供 GoalView。', details: null },
      ],
    })
    const beforeRead = host.goals.counts()
    await openGoal(page)
    await page.locator('[data-goal-objective]').waitFor({ timeout: 10_000 })
    assert((await page.locator('[data-goal-objective]').innerText()).includes('持续目标控制'), 'objective renders')
    assert(await page.locator('[data-helm-goal-entry]').getAttribute('data-goal-status') === 'unarmed', 'disarmed active goal reads as unarmed')
    assert((await page.locator('[data-helm-goal-dialog]').innerText()).includes('未开启'), 'armed=false is visible')
    assert((await page.locator('[data-helm-goal-dialog] [data-goal-rounds]').innerText()).includes('2 / 20'), 'round readings render')
    assert(host.goals.view(sessionA).driver?.armed === false, 'GET does not arm continuation')
    assert(host.goals.get(sessionA)?.roundsUsed === 2, 'GET does not consume a round')
    const afterRead = host.goals.counts()
    assert(afterRead.get > beforeRead.get, 'opening the detail refreshes the projection')
    assert(afterRead.control === beforeRead.control, 'opening the detail sends no control write')
    assertions.getDoesNotArm = true
    await shoot(page, 'goal-detail-unarmed.png')

    // Explicit resume.
    const beforeResume = host.goals.counts().control
    await page.locator('[data-goal-action="resume"]').click()
    await page.waitForFunction(() => document.querySelector('[data-helm-goal-entry]')?.getAttribute('data-goal-status') === 'active', null, { timeout: 10_000 })
    assert(host.goals.view(sessionA).driver?.armed === true, 'resume arms the fixture goal')
    assert(host.goals.counts().control === beforeResume + 1, 'resume sends exactly one control write')
    assertions.resumeArms = true

    // A synchronous double click must still send one write.
    const beforeDouble = host.goals.counts().control
    await page.evaluate(() => {
      const button = document.querySelector<HTMLButtonElement>('[data-goal-action="pause"]')
      button?.click()
      button?.click()
    })
    await page.waitForFunction(() => document.querySelector('[data-helm-goal-entry]')?.getAttribute('data-goal-status') === 'paused', null, { timeout: 10_000 })
    assert(host.goals.counts().control === beforeDouble + 1, 'rapid double activation sends one control write')
    assert(host.goals.view(sessionA).goal?.status === 'paused', 'pause reaches the fixture')
    assertions.rapidClickGuard = true
    await shoot(page, 'goal-detail-paused.png')

    // Resume again for the budget paths.
    await page.locator('[data-goal-action="resume"]').click()
    await page.waitForFunction(() => document.querySelector('[data-helm-goal-entry]')?.getAttribute('data-goal-status') === 'active', null, { timeout: 10_000 })

    // Budget update.
    await page.locator('[data-goal-action="budget"]').click()
    await page.locator('[data-goal-budget-input]').fill('7')
    await page.locator('[data-goal-budget-save]').click()
    await page.getByText('预算已更新为 7 轮。').waitFor({ timeout: 10_000 })
    assert(host.goals.get(sessionA)?.maxRounds === 7, 'budget update persists')
    assertions.budgetUpdate = true

    // Reload proves the displayed state is read from the service again.
    const beforeReload = host.goals.counts().get
    await page.reload({ waitUntil: 'load', timeout: 30_000 })
    await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 25_000 })
    await openSession(page, sessionA)
    await openGoal(page)
    await page.locator('[data-helm-goal-dialog] [data-goal-rounds]').waitFor({ timeout: 10_000 })
    assert((await page.locator('[data-helm-goal-dialog] [data-goal-rounds]').innerText()).includes('2 / 7'), 'reload reads the persisted budget from the fixture')
    assert(host.goals.counts().get > beforeReload, 'reload performs a fresh read')
    assertions.reloadReadsPersistence = true

    // Stale revision: keep the form open, show 409, refresh, then allow a
    // deliberate second click with the new revision. No automatic resubmit.
    await page.locator('[data-goal-action="budget"]').click()
    await page.locator('[data-goal-budget-input]').fill('9')
    host.goals.bumpRevision(sessionA)
    const beforeConflict = host.goals.counts().control
    await page.locator('[data-goal-budget-save]').click()
    await page.getByText(/目标已在别处更新/u).waitFor({ timeout: 10_000 })
    assert(host.goals.counts().control === beforeConflict + 1, 'a conflicted budget write is not retried automatically')
    assert(host.goals.get(sessionA)?.maxRounds === 7, 'conflicted budget write did not change the fixture')
    await page.waitForTimeout(700)
    assert(host.goals.counts().control === beforeConflict + 1, 'no delayed automatic retry follows a 409')
    assertions.revisionConflict = true
    // The reconciling read has landed; the same visible form now uses the new revision.
    await page.locator('[data-goal-budget-save]').click()
    await page.getByText('预算已更新为 9 轮。').waitFor({ timeout: 10_000 })
    assert(host.goals.get(sessionA)?.maxRounds === 9, 'deliberate retry after reconcile succeeds')
    assertions.manualRetryAfter409 = true

    // Stop pauses the target.
    await page.locator('[data-goal-action="stop"]').click()
    await page.waitForFunction(() => document.querySelector('[data-helm-goal-entry]')?.getAttribute('data-goal-status') === 'paused', null, { timeout: 10_000 })
    const stopped = host.goals.view(sessionA)
    assert(stopped.goal?.status === 'paused', 'stop persists paused goal status')
    assert(stopped.driver?.armed === false, 'stop disarms the driver')
    assert(stopped.driver?.lastAction === 'stopped', 'stop records the stopped action')
    assertions.stopPauses = true

    // Blocked projection with reason and blocker rows.
    host.goals.seed(sessionA, {
      status: 'blocked',
      revision: 11,
      roundsUsed: 4,
      maxRounds: 9,
      armed: false,
      lastAction: 'blocked',
      blockedReason: '等待用户确认是否允许使用受控 Provider 继续。',
      blockers: ['等待用户确认是否允许使用受控 Provider 继续。', '上一轮需要新增依赖审批。'],
      objective: '验证阻塞状态的显示与恢复。',
    })
    await refreshFromFocus(page)
    await page.waitForFunction(() => document.querySelector('[data-helm-goal-entry]')?.getAttribute('data-goal-status') === 'blocked', null, { timeout: 10_000 })
    assert(await page.locator('[data-goal-feedback]').count() === 0, 'an external state change clears stale success feedback')
    assert((await page.locator('[data-goal-blocked-reason]').innerText()).includes('等待用户确认'), 'blocked reason renders')
    assert((await page.locator('[data-helm-goal-dialog]').innerText()).includes('阻塞记录'), 'blocker history renders')
    await shoot(page, 'goal-detail-blocked.png')
    await page.locator('[data-goal-action="resume"]').click()
    await page.waitForFunction(() => document.querySelector('[data-helm-goal-entry]')?.getAttribute('data-goal-status') === 'active', null, { timeout: 10_000 })
    assertions.blockedResume = true

    // Complete projection: summary and evidence, no controls or budget.
    host.goals.seed(sessionA, {
      status: 'complete',
      revision: 13,
      roundsUsed: 5,
      maxRounds: 9,
      armed: false,
      lastAction: 'completed',
      completionSummary: '持续目标已验证完成：入口、详情、暂停/恢复/停止与预算均通过受控 DSH 渲染操作。',
      evidence: [
        { at: Date.now() - 5_000, kind: 'e2e', summary: '真实 DSH header 打开详情并完成控制路径。', details: 'goal-evidence.json + screenshots' },
      ],
      objective: '验证完成状态的摘要与验证证据。',
    })
    await refreshFromFocus(page)
    await page.waitForFunction(() => document.querySelector('[data-helm-goal-entry]')?.getAttribute('data-goal-status') === 'complete', null, { timeout: 10_000 })
    assert(await page.locator('[data-goal-feedback]').count() === 0, 'completion also clears stale success feedback')
    assert((await page.locator('[data-goal-completion-summary]').innerText()).includes('已验证完成'), 'completion summary renders')
    assert((await page.locator('[data-helm-goal-dialog]').innerText()).includes('e2e'), 'completion evidence renders')
    assert(await page.locator('[data-goal-action]').count() === 0, 'complete goal offers no resume/pause/stop/budget actions')
    await shoot(page, 'goal-detail-complete.png')
    assertions.completeState = true
    await closeGoal(page)

    // A second Session with no goal, then a delayed A response must not leak.
    const sessionB = await createSession(join(tempRoot, 'b'))
    await openSession(page, sessionB)
    host.goals.seed(sessionB, {
      status: 'active',
      revision: 2,
      roundsUsed: 0,
      maxRounds: 12,
      armed: false,
      lastAction: 'idle',
      objective: 'B 会话的目标，只应在 B 会话显示。',
    })
    host.goals.setLatency(sessionA, 900)
    await page.locator('[data-row-key="session:' + sessionA + '"]').click()
    await page.locator('[data-row-key="session:' + sessionB + '"]').click()
    await page.waitForTimeout(1_500)
    assert(await page.locator('[data-helm-goal-entry]').getAttribute('data-goal-session') === sessionB, 'the header is bound to Session B')
    assert(await page.locator('[data-helm-goal-entry]').getAttribute('data-goal-status') === 'unarmed', 'B keeps its own goal state')
    await openGoal(page)
    assert((await page.locator('[data-goal-objective]').innerText()).includes('B 会话的目标'), 'B detail shows B objective')
    assert(!(await page.locator('[data-helm-goal-dialog]').innerText()).includes('验证完成状态'), 'the late A projection did not overwrite B')
    host.goals.setLatency(sessionA, 0)
    await closeGoal(page)
    assertions.lateResponseIsolation = true

    // Network failure: one aborted control fetch, no automatic retry, then manual success.
    host.goals.seed(sessionB, { status: 'active', revision: 20, roundsUsed: 1, maxRounds: 12, armed: false, lastAction: 'idle', objective: 'B 会话的目标，只应在 B 会话显示。' })
    await openGoal(page)
    await page.locator('[data-goal-action="resume"]').waitFor({ timeout: 10_000 })
    const beforeAbort = host.goals.counts().control
    const aborted = (route: import('playwright').Route): void => { void route.abort('failed') }
    await page.route('**/api/sessions/*/goal/control', aborted, { times: 1 })
    await page.locator('[data-goal-action="resume"]').click()
    await page.locator('[data-goal-feedback="error"]').waitFor({ timeout: 10_000 })
    assert((await page.locator('[data-goal-feedback="error"]').innerText()).includes('无法连接本地服务'), 'network failure is visible')
    assert(host.goals.view(sessionB).driver?.armed === false, 'aborted control did not arm the fixture')
    await page.waitForTimeout(800)
    assert(host.goals.counts().control === beforeAbort, 'aborted control is not retried automatically')
    await page.unroute('**/api/sessions/*/goal/control', aborted)
    await page.locator('[data-goal-action="resume"]').click()
    await page.waitForFunction(() => document.querySelector('[data-helm-goal-entry]')?.getAttribute('data-goal-status') === 'active', null, { timeout: 10_000 })
    assertions.networkFailureNoRetry = true

    // Controlled 400 is surfaced and not retried.
    host.goals.failNext('control', 400, 'GOAL_INPUT_INVALID')
    const before400 = host.goals.counts().control
    await page.locator('[data-goal-action="pause"]').click()
    await page.locator('[data-goal-feedback="error"]').waitFor({ timeout: 10_000 })
    assert((await page.locator('[data-goal-feedback="error"]').innerText()).includes('不合法'), '400 is surfaced as a field error')
    await page.waitForTimeout(700)
    assert(host.goals.counts().control === before400 + 1, '400 is not retried automatically')
    assertions.badRequestNoRetry = true

    // Keyboard: budget form Escape cancels only the form; modal Escape closes
    // and returns focus to its trigger.
    await page.locator('[data-goal-action="budget"]').click()
    await page.locator('[data-goal-budget-form]').waitFor({ timeout: 10_000 })
    await page.keyboard.press('Escape')
    await page.waitForTimeout(250)
    assert(await page.locator('[data-goal-budget-form]').count() === 0, 'Escape inside the budget form cancels only the form')
    assert(await page.locator('[data-helm-goal-dialog]').count() === 1, 'the detail dialog remains after cancelling the form')
    await page.keyboard.press('Escape')
    await page.locator('[data-helm-goal-dialog]').waitFor({ state: 'detached', timeout: 10_000 })
    const focusReturned = await page.evaluate(() => document.activeElement?.hasAttribute('data-helm-goal-entry') === true)
    assert(focusReturned, 'closing the dialog returns focus to the header entry')
    assertions.keyboardAndFocus = true

    // Background throttling: hidden tab stops polling; visible tab refreshes.
    host.goals.seed(sessionB, { status: 'active', revision: 30, roundsUsed: 1, maxRounds: 12, armed: true, lastAction: 'waiting', objective: 'B 会话的目标，只应在 B 会话显示。' })
    await refreshFromFocus(page)
    await page.waitForTimeout(600)
    const beforeHidden = host.goals.counts().get
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.waitForTimeout(5_200)
    const hiddenDelta = host.goals.counts().get - beforeHidden
    assert(hiddenDelta === 0, 'hidden tab does not poll (delta=' + String(hiddenDelta) + ')')
    const beforeVisible = host.goals.counts().get
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.waitForTimeout(1_200)
    assert(host.goals.counts().get > beforeVisible, 'returning to visible refreshes immediately')
    assertions.backgroundThrottle = true

    // Narrow layout.
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(400)
    await openGoal(page)
    await page.locator('[data-goal-objective]').waitFor({ timeout: 10_000 })
    const layout = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      dialogWidth: document.querySelector<HTMLElement>('[data-helm-goal-dialog]')?.getBoundingClientRect().width ?? 0,
      viewport: window.innerWidth,
    }))
    assert(layout.overflow <= 1, '390px goal detail has no horizontal page overflow')
    assert(layout.dialogWidth <= layout.viewport, 'dialog body fits the narrow viewport')
    await shoot(page, 'goal-detail-390.png')
    assertions.narrow390 = true
    await closeGoal(page)

    // Dark theme: the control must inherit the host tokens, not a local theme.
    await page.evaluate(() => { document.body.toggleAttribute('data-ds-dark-theme', true) })
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.waitForTimeout(300)
    await openGoal(page)
    await page.locator('[data-goal-objective]').waitFor({ timeout: 10_000 })
    await page.waitForTimeout(350)
    const dark = await page.evaluate(() => ({
      bodyAttr: document.body.hasAttribute('data-ds-dark-theme'),
      bodyBackground: getComputedStyle(document.body).backgroundColor,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }))
    assert(dark.bodyAttr, 'the host dark theme attribute is active')
    assert(dark.bodyBackground !== 'rgb(255, 255, 255)', 'the host dark palette is active for the screenshot')
    assert(dark.overflow <= 1, 'dark theme detail has no horizontal overflow')
    await shoot(page, 'goal-detail-dark.png')
    assertions.darkTheme = dark.bodyBackground
    await closeGoal(page)
    await page.evaluate(() => { document.body.removeAttribute('data-ds-dark-theme') })

    // Performance observations: request counts, DOM size, heap/task metrics.
    const metrics = await page.evaluate(() => {
      const resources = performance.getEntriesByType('resource').filter(entry => entry.name.includes('/goal'))
      return {
        goalResourceCount: resources.length,
        goalTransferBytes: resources.reduce((sum, entry) => sum + ((entry as PerformanceResourceTiming).transferSize || 0), 0),
        domNodes: document.querySelectorAll('*').length,
      }
    })
    const cdp = await context.newCDPSession(page)
    await cdp.send('Performance.enable')
    const cdpMetrics = await cdp.send('Performance.getMetrics')
    const metric = (name: string): number => cdpMetrics.metrics.find(item => item.name === name)?.value ?? 0
    const performanceEvidence = {
      ...metrics,
      taskDurationSeconds: metric('TaskDuration'),
      jsHeapUsedBytes: metric('JSHeapUsedSize'),
      nodes: metric('Nodes'),
      hiddenFiveSecondGoalReads: hiddenDelta,
      visibleResumeReadDelta: host.goals.counts().get - beforeVisible,
    }

    const dialogOpenStart = performance.now()
    await openGoal(page)
    await page.locator('[data-goal-objective]').waitFor({ timeout: 10_000 })
    timings.dialogOpenMs = Math.round((performance.now() - dialogOpenStart) * 10) / 10
    await closeGoal(page)

    // The persistent entry must communicate state without color or hovering,
    // including when narrow layout hides the secondary round counter.
    await page.setViewportSize({ width: 390, height: 844 })
    await page.evaluate(() => { document.body.removeAttribute('data-ds-dark-theme') })
    const headerStates: ReadonlyArray<{ status: 'active' | 'paused' | 'blocked' | 'complete'; armed: boolean; roundsUsed: number; label: string }> = [
      { status: 'active', armed: true, roundsUsed: 2, label: '续行中' },
      { status: 'active', armed: false, roundsUsed: 2, label: '未续行' },
      { status: 'paused', armed: false, roundsUsed: 2, label: '已暂停' },
      { status: 'blocked', armed: false, roundsUsed: 2, label: '已阻塞' },
      { status: 'complete', armed: false, roundsUsed: 2, label: '已完成' },
      { status: 'active', armed: false, roundsUsed: 12, label: '预算用尽' },
    ]
    for (const [index, state] of headerStates.entries()) {
      host.goals.seed(sessionB, { status: state.status, armed: state.armed, roundsUsed: state.roundsUsed, maxRounds: 12, revision: 100 + index })
      await refreshFromFocus(page)
      await page.waitForFunction(label => document.querySelector('[data-helm-goal-entry]')?.textContent?.includes(label), state.label)
      const entry = page.locator('[data-helm-goal-entry]')
      const rect = await entry.boundingBox()
      assert(rect !== null && rect.x >= 0 && rect.x + rect.width <= 391, 'narrow header keeps the visible state inside the viewport: ' + state.label)
      assertions['visibleHeader:' + state.label] = (await entry.innerText()).includes(state.label)
      await shoot(page, 'goal-entry-state-' + String(index) + '-390.png')
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.waitForFunction(() => document.querySelector('[data-helm-goal-entry]')?.textContent?.includes('目标 · 预算用尽'))
    assertions.visibleWideHeader = (await page.locator('[data-helm-goal-entry]').innerText()).includes('12/12')
    assert(assertions.visibleWideHeader, 'wide header shows the goal state and secondary round counter')
    await shoot(page, 'goal-entry-state-wide.png')

    const counts = host.goals.counts()
    const logEntries = readFileSync(hostLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { kind?: string; method?: string })
    assert(!logEntries.some(entry => entry.kind === 'rpc' && entry.method === 'session/prompt'), 'the goal UI never sends a model prompt')
    assert(!logEntries.some(entry => entry.kind === 'prompt'), 'the goal UI never submits a model request')
    assertions.noModelRequest = true

    assert(pageErrors.length === 0, 'no page errors: ' + pageErrors.join(' | '))
    assert(consoleErrors.length === 0, 'no console errors: ' + consoleErrors.join(' | '))
    // Expected 4xx/5xx from deliberate conflict/failure paths are allowed here.
    const unexpected = badResponses.filter(item => !/\/goal/.test(item))
    assert(unexpected.length === 0, 'no unexpected failing response outside goal control: ' + unexpected.join(' | '))

    await context.tracing.stop({ path: tracePath })
    context = undefined
    await browser.close()
    browser = undefined

    const evidence = {
      checkedAt: new Date().toISOString(),
      url,
      hostPid: host.pid,
      mode: 'controlled fixture: real DSH shell + local goal REST fixture; no real model/service call',
      scope: {
        realDshRendering: true,
        productionPluginBundle: 'src/production/client.bundle.js',
        goalREST: 'server/goal-fixture.ts (controlled, mirrors GoalView in service-contract.ts)',
        realServiceDriver: 'not exercised here; verified separately by the service owner',
      },
      assertions,
      counts,
      timings,
      performance: performanceEvidence,
      requests: host.goals.requests,
      artifacts: { hostLog, trace: tracePath, screenshots, evidence: evidencePath },
      sessions: { sessionA, sessionB },
      consoleErrors,
      expectedGoalConsoleErrors,
      pageErrors,
      badResponses,
    }
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n')
    console.log('PASS goal controls controlled browser acceptance')
    console.log(JSON.stringify({
      counts, timings, performance: performanceEvidence, assertions,
      artifacts: evidence.artifacts,
    }, null, 2))
  } catch (error) {
    failure = error
    if (context !== undefined) {
      try { await context.tracing.stop({ path: tracePath }) } catch { /* tracing already stopped */ }
    }
    throw error
  } finally {
    if (browser !== undefined) await browser.close().catch(() => {})
    await host.close().catch(() => {})
    try { rmSync(tempRoot, { recursive: true, force: true }) } catch { /* best effort */ }
    if (failure !== undefined) {
      try {
        const log = readFileSync(hostLog, 'utf8').trim().split('\n').slice(-8).join('\n')
        console.error('LAST HOST LOG\n' + log)
      } catch { /* no log */ }
    }
  }
}

await main()
