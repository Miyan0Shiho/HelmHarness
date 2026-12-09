/**
 * Controlled acceptance for the native right-Sidebar browser panel.
 *
 * The backend is tests/browser-fixture.ts: it drives a real local Chrome page
 * but is explicitly a fixture, so every claim below is UI + fixture evidence,
 * not a production BrowserController acceptance.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { Browser, BrowserContext, Page } from 'playwright'
import { z } from 'zod'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..')
const outDir = join(webRoot, 'test-results', 'browser-panel')
const tracePath = join(outDir, 'browser-panel-trace.zip')

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('BROWSER PANEL ASSERT FAILED: ' + message)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function startHost(): Promise<{ child: ReturnType<typeof spawn>; url: string; stderr: () => string }> {
  if (!existsSync(join(webRoot, 'dist', 'index.html'))) {
    throw new Error('apps/web/dist is missing; run pnpm --dir apps/web build before test:browser')
  }
  const child = spawn(process.execPath, ['tests/browser-fixture-host.ts'], {
    cwd: webRoot,
    env: { ...process.env, HELM_BROWSER_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  const deadline = Date.now() + 20_000
  while (!stdout.includes('HELM_BROWSER_HOST_READY')) {
    if (Date.now() > deadline) throw new Error('browser fixture host timeout\n' + stderr)
    if (child.exitCode !== null) throw new Error('browser fixture host exited\n' + stderr)
    await sleep(50)
  }
  const line = stdout.split('\n').find(candidate => candidate.includes('HELM_BROWSER_HOST_READY'))
  assert(line !== undefined, 'browser fixture host ready line')
  const info = z.object({ url: z.string().url(), port: z.number().int().positive() }).parse(JSON.parse(line.slice(line.indexOf('{'))))
  return { child, url: info.url, stderr: () => stderr }
}

async function stopHost(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null) return
  const exited = new Promise<void>((resolve) => { child.on('exit', () => { resolve() }) })
  child.kill('SIGTERM')
  await Promise.race([exited, sleep(8_000)])
}

const sessionRecordSchema = z.object({ sessionId: z.string(), title: z.string().nullable() }).passthrough()

async function createSession(base: string, title: string, cwd: string): Promise<string> {
  const response = await fetch(base + '/api/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title, cwd }),
  })
  assert(response.ok, 'REST session create responds')
  const record = sessionRecordSchema.parse(await response.json())
  const view = await fetch(base + '/api/sessions/' + record.sessionId).then(item => item.json()) as { approvals?: { approvalId: string }[] }
  for (const approval of view.approvals ?? []) {
    await fetch(base + '/api/approvals/' + approval.approvalId, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    })
  }
  return record.sessionId
}

interface DebugInfo {
  readonly ok: boolean
  readonly lastAction: { readonly kind: string; readonly detail: string } | null
  readonly lastKey: string | null
  readonly url: string
  readonly pageText: string
  readonly scrollY: number
  readonly inputValue: string
  readonly clicks: number
  readonly frame: { readonly revision: number; readonly pageId: string; readonly capturedAt: number; readonly bytes: number } | null
  readonly boxes: {
    readonly primary: { x: number; y: number; width: number; height: number }
    readonly note: { x: number; y: number; width: number; height: number }
    readonly save: { x: number; y: number; width: number; height: number }
    readonly next: { x: number; y: number; width: number; height: number }
  } | null
}

async function debug(base: string, sessionId: string): Promise<DebugInfo> {
  const response = await fetch(base + '/api/sessions/' + sessionId + '/browser/debug/info')
  assert(response.ok, 'fixture debug info responds')
  return await response.json() as DebugInfo
}

async function openSession(page: Page, sessionId: string): Promise<void> {
  const row = page.locator('[data-row-key="session:' + sessionId + '"]')
  if (await row.count() === 0 || !(await row.first().isVisible())) {
    const overflow = page.getByText(/展开其余/u)
    if (await overflow.count() > 0) {
      await overflow.first().click()
      await page.waitForTimeout(250)
    }
  }
  await row.first().click()
  await page.waitForTimeout(450)
}

async function openRightbar(page: Page): Promise<void> {
  if (await page.locator('[data-browser-panel]').count() === 0) {
    const open = page.getByRole('button', { name: '打开右侧边栏' })
    if (await open.count() > 0) await open.first().click()
    await page.waitForTimeout(650)
  }
  if (await page.locator('[data-browser-panel]').count() === 0) {
    const entry = page.locator('[data-sidebar-right-guide-entry]').filter({ hasText: '浏览器' })
    if (await entry.count() > 0) await entry.first().click()
    await page.waitForTimeout(500)
  }
  await page.locator('[data-browser-panel]').waitFor({ timeout: 10_000 })
}

async function waitStatus(page: Page, status: string): Promise<void> {
  await page.waitForFunction(expected => document.querySelector('[data-browser-panel]')?.getAttribute('data-status') === expected, status, { timeout: 30_000 })
}

async function waitControl(page: Page, control: string): Promise<void> {
  await page.waitForFunction(expected => document.querySelector('[data-browser-panel]')?.getAttribute('data-control') === expected, control, { timeout: 15_000 })
}

async function waitObservation(page: Page): Promise<void> {
  await page.waitForFunction(() => document.querySelector('[data-browser-panel]')?.getAttribute('data-observation-ready') === 'true', null, { timeout: 10_000 })
}

async function frameCapturedAt(page: Page): Promise<number> {
  const value = await page.locator('[data-browser-frame]').getAttribute('data-frame-captured-at')
  assert(value !== null, 'frame capturedAt marker exists')
  return Number(value)
}

async function waitFrameAfter(page: Page, previous: number): Promise<number> {
  await page.waitForFunction(previousValue => {
    const element = document.querySelector('[data-browser-frame]')
    return element !== null && Number(element.getAttribute('data-frame-captured-at')) > previousValue
  }, previous, { timeout: 10_000 })
  return await frameCapturedAt(page)
}

async function clickBox(page: Page, box: { x: number; y: number; width: number; height: number }): Promise<void> {
  const frame = await page.locator('[data-browser-frame]').boundingBox()
  assert(frame !== null, 'page frame is laid out')
  const scale = frame.width / 1024
  await page.mouse.click(frame.x + (box.x + box.width / 2) * scale, frame.y + (box.y + box.height / 2) * scale)
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  const host = await startHost()
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  let expectingRejectedAction = false
  const screenshots: string[] = []
  const metrics: Record<string, number> = {}
  let remoteActions = 0
  const evidence: Record<string, unknown> = { kind: 'browser-panel-fixture', host: host.url, startedAt: new Date().toISOString() }

  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    await context.tracing.start({ screenshots: true, snapshots: true })
    const page = await context.newPage()
    page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/browser/actions')) remoteActions += 1 })
    page.on('console', message => {
      if (message.type() !== 'error') return
      const text = message.text()
      // The rejection probe intentionally gets HTTP 400; Chrome logs it as a network error.
      if (expectingRejectedAction && text.includes('status of 400')) {
        expectingRejectedAction = false
        return
      }
      consoleErrors.push(text)
    })
    page.on('pageerror', error => { pageErrors.push(String(error)) })
    const capture = async (name: string): Promise<void> => {
      await page.mouse.move(6, 6)
      await page.waitForTimeout(80)
      await page.screenshot({ path: join(outDir, name) })
      screenshots.push(name)
    }
    await page.addInitScript(() => {
      const state = window as unknown as { __browserPanelLongTasks?: number[] }
      state.__browserPanelLongTasks = []
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) state.__browserPanelLongTasks?.push(entry.duration)
      })
      try { observer.observe({ entryTypes: ['longtask'] }) } catch { /* unsupported */ }
    })
    await page.goto(host.url + '/', { waitUntil: 'load', timeout: 30_000 })
    await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 25_000 })
    await page.waitForTimeout(700)

    const sessionA = await createSession(host.url, '浏览器验证 A', '/tmp/browser-panel-a')
    const sessionB = await createSession(host.url, '浏览器验证 B', '/tmp/browser-panel-b')
    await page.waitForTimeout(900)

    await openSession(page, sessionA)
    await openRightbar(page)
    assert(await page.locator('[data-browser-panel]').getAttribute('data-session-id') === sessionA, 'panel is bound to the selected Session')
    assert(await page.locator('[data-browser-panel]').getAttribute('data-status') === 'stopped', 'new browser starts stopped')
    assert(await page.locator('[data-browser-start]').count() >= 1, 'stopped state offers a start action')
    await capture('01-stopped.png')


    const startAt = Date.now()
    await page.locator('[data-browser-start]').first().click()
    await waitStatus(page, 'ready')
    await page.waitForFunction(() => document.querySelector('[data-browser-frame]') !== null, null, { timeout: 30_000 })
    await waitObservation(page)
    metrics.firstFrameMs = Date.now() - startAt
    assert(await page.locator('[data-browser-address]').inputValue() === host.url + '/__browser/page', 'address mirrors the active page')
    assert(await page.locator('[data-browser-address]').getAttribute('data-editable') === 'false', 'agent control keeps the address read-only')
    assert(await page.locator('[data-browser-back]').isDisabled(), 'agent control disables history actions')
    await capture('02-ready-agent.png')


    const frameBefore = await frameCapturedAt(page)
    const info0 = await debug(host.url, sessionA)
    await clickBox(page, info0.boxes!.primary)
    await page.waitForTimeout(600)
    assert((await debug(host.url, sessionA)).clicks === 0, 'agent control does not forward pointer input')

    const takeoverAt = Date.now()
    await page.locator('[data-browser-control-action="takeover"]').click()
    await sleep(60)
    const during = await page.locator('[data-browser-panel]').getAttribute('data-control')
    if (during === 'transitioning') {
      assert(await page.locator('[data-browser-panel]').getAttribute('data-observation-ready') === 'false', 'input stays gated during the control transition')
    }
    await waitControl(page, 'human')
    await waitObservation(page)
    metrics.takeoverMs = Date.now() - takeoverAt
    assert(await page.locator('[data-browser-address]').getAttribute('data-editable') === 'true', 'human control enables the address field')
    assert(!(await page.locator('[data-browser-back]').isDisabled()), 'human control enables history actions')
    await capture('03-human.png')


    const frameAfterTakeover = await frameCapturedAt(page)
    assert(frameAfterTakeover >= frameBefore, 'takeover produces a fresh observation')
    const clickAt = Date.now()
    const info1 = await debug(host.url, sessionA)
    await clickBox(page, info1.boxes!.primary)
    const frameAfterClick = await waitFrameAfter(page, frameAfterTakeover)
    metrics.clickToFrameMs = Date.now() - clickAt
    const afterClick = await debug(host.url, sessionA)
    assert(afterClick.clicks === 1, 'a human click reaches the page exactly once')
    assert(afterClick.lastAction?.kind === 'click', 'click action is recorded by the fixture')
    assert(frameAfterClick > frameAfterTakeover, 'a click produces a new frame')
    assert(afterClick.frame !== null && afterClick.frame.bytes > 5_000, 'frame carries a non-trivial JPEG payload')
    await capture('04-clicked.png')


    const infoNote = await debug(host.url, sessionA)
    await clickBox(page, infoNote.boxes!.note)
    await page.waitForTimeout(350)
    assert(await page.evaluate(() => document.activeElement?.hasAttribute('data-browser-input-sink') === true), 'clicking the page gives the keyboard sink focus')
    await page.evaluate(() => {
      const sink = document.querySelector('[data-browser-input-sink]')
      if (!(sink instanceof HTMLTextAreaElement)) throw new Error('missing input sink')
      sink.focus()
      sink.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      sink.value = '中文输入法'
      sink.dispatchEvent(new InputEvent('input', { bubbles: true, data: '中文输入法', inputType: 'insertCompositionText', isComposing: true }))
      sink.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文输入法' }))
    })
    await page.waitForTimeout(700)
    const afterComposition = await debug(host.url, sessionA)
    assert(afterComposition.inputValue.includes('中文输入法'), 'composition text reaches the page after compositionend')
    assert(afterComposition.lastAction?.kind === 'type' && afterComposition.lastAction.detail === '中文输入法', 'composition commits one type action')
    await page.keyboard.insertText('直接输入')
    await page.waitForTimeout(700)
    const afterUnicode = await debug(host.url, sessionA)
    assert(afterUnicode.inputValue.includes('直接输入'), 'Unicode text inserted through the keyboard sink reaches the page')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(600)
    const afterEnter = await debug(host.url, sessionA)
    assert(afterEnter.lastKey === 'Enter', 'Enter is forwarded as a key action')
    assert(afterEnter.pageText.includes('已保存'), 'Enter completes the page form action')
    await page.keyboard.press('Backspace')
    await page.waitForTimeout(400)
    assert((await debug(host.url, sessionA)).lastKey === 'Backspace', 'Backspace is forwarded as a key action')
    await capture('05-ime.png')


    const beforeScroll = (await debug(host.url, sessionA)).scrollY
    const frameBeforeScroll = await frameCapturedAt(page)
    const frameBox = await page.locator('[data-browser-frame]').boundingBox()
    assert(frameBox !== null, 'frame box before scrolling')
    await page.mouse.move(frameBox.x + frameBox.width / 2, frameBox.y + frameBox.height / 2)
    await page.mouse.wheel(0, 460)
    await page.waitForTimeout(900)
    const afterScroll = await debug(host.url, sessionA)
    assert(afterScroll.scrollY > beforeScroll, 'wheel input scrolls the page down')
    assert(afterScroll.lastAction?.kind === 'scroll', 'wheel input is recorded as one scroll action')
    const scrollDeltas = afterScroll.lastAction.detail.split(',').map(Number)
    assert(scrollDeltas[1] !== undefined && scrollDeltas[1] > 0, 'positive native wheel deltaY stays positive')
    assert(scrollDeltas[0] === 0, 'vertical wheel keeps deltaX at zero')
    assert(await frameCapturedAt(page) > frameBeforeScroll, 'scrolling produces a new frame')
    await capture('06-scrolled.png')


    await page.keyboard.press('Control+L')
    await page.waitForTimeout(150)
    assert(await page.evaluate(() => document.activeElement?.hasAttribute('data-browser-address') === true), 'Ctrl/Cmd+L focuses the address field')
    await page.locator('[data-browser-address]').fill(host.url + '/__browser/page?screen=second')
    await page.locator('[data-browser-address]').press('Enter')
    await page.waitForFunction(() => {
      const input = document.querySelector('[data-browser-address]')
      return input instanceof HTMLInputElement && input.value.includes('screen=second')
    }, null, { timeout: 15_000 })
    await page.waitForTimeout(800)
    const secondPage = await debug(host.url, sessionA)
    assert(secondPage.pageText.includes('第二页'), 'address navigation reaches the second page')
    assert(secondPage.frame !== null, 'second page has a frame')
    await capture('07-second-page.png')


    await page.locator('[data-browser-back]').click()
    await page.waitForFunction(() => {
      const input = document.querySelector('[data-browser-address]')
      return input instanceof HTMLInputElement && !input.value.includes('screen=second')
    }, null, { timeout: 15_000 })
    await page.waitForTimeout(600)
    assert((await debug(host.url, sessionA)).pageText.includes('浏览器协作检查'), 'back returns to the first page')

    const tabsBefore = await page.locator('[data-browser-tab]').count()
    await page.locator('[data-browser-new-tab]').click()
    await page.waitForFunction(count => document.querySelectorAll('[data-browser-tab]').length === count + 1, tabsBefore, { timeout: 15_000 })
    await page.waitForTimeout(700)
    assert(await page.locator('[data-browser-tab]').count() === tabsBefore + 1, 'new tab opens a browser tab')
    await capture('08-tabs.png')

    const activeTab = page.locator('[data-browser-tab][data-active="true"]')
    await activeTab.locator('[data-browser-tab-close]').click()
    await page.waitForTimeout(900)
    assert(await page.locator('[data-browser-tab]').count() === tabsBefore, 'closing the active tab returns to the remaining tab')

    expectingRejectedAction = true
    await page.locator('[data-browser-address]').fill('https://example.invalid/')
    await page.locator('[data-browser-address]').press('Enter')
    await page.locator('[data-browser-status-hint][data-error="true"]').waitFor({ timeout: 5_000 })
    await page.waitForTimeout(150)
    expectingRejectedAction = false
    const rejectedText = await page.locator('[data-browser-status-hint]').textContent()
    assert(rejectedText?.includes('fixture only serves') === true, 'a rejected action error is shown in the status rail')
    await page.waitForTimeout(300)
    await capture('09-action-error.png')

    await page.locator('[data-browser-control-action="release"]').click()
    await waitControl(page, 'agent')
    await page.waitForTimeout(500)
    assert(await page.locator('[data-browser-address]').getAttribute('data-editable') === 'false', 'release returns the address to read-only')
    assert(await page.locator('[data-browser-overlay]').getAttribute('tabindex') === '-1', 'overlay remains a non-tab stop')
    assert(await page.locator('[data-browser-frame]').count() === 1, 'released page keeps its last frame visible')
    await capture('10-released.png')


    await fetch(host.url + '/api/sessions/' + sessionA + '/browser/debug/disconnect', { method: 'POST' })
    await page.locator('[data-browser-reconnecting]').waitFor({ timeout: 5_000 })
    assert(await page.locator('[data-browser-frame]').count() === 1, 'stream loss keeps the last frame visible')
    await capture('11-reconnecting.png')

    await page.waitForFunction(() => document.querySelector('[data-browser-reconnecting]') === null, null, { timeout: 12_000 })
    assert(await page.locator('[data-browser-panel]').getAttribute('data-stream') === 'live', 'EventSource reconnects after a fixture interruption')

    await fetch(host.url + '/api/sessions/' + sessionA + '/browser/debug/fail', { method: 'POST' })
    await waitStatus(page, 'failed')
    assert((await page.locator('[data-browser-panel]').innerText()).includes('浏览器启动失败'), 'failure state names the failure')
    assert(await page.locator('[data-browser-start]').count() >= 1, 'failure state offers restart')
    await capture('12-failed.png')

    await page.locator('[data-browser-start]').first().click()
    await waitStatus(page, 'ready')
    await page.locator('[data-browser-frame]').waitFor({ timeout: 20_000 })
    await page.waitForTimeout(500)
    await page.evaluate(() => { (window as unknown as { __browserPanelLongTasks?: number[] }).__browserPanelLongTasks = [] })

    await openSession(page, sessionB)
    await openRightbar(page)
    await page.locator('[data-browser-start]').first().click()
    await waitStatus(page, 'ready')
    await page.locator('[data-browser-frame]').waitFor({ timeout: 20_000 })
    await page.waitForTimeout(400)
    const sessionBUrl = await page.locator('[data-browser-address]').inputValue()
    await fetch(host.url + '/api/sessions/' + sessionA + '/browser/debug/delay-next-get', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ms: 900 }),
    })
    await openSession(page, sessionA)
    await sleep(80)
    await openSession(page, sessionB)
    await page.waitForTimeout(1_500)
    assert(await page.locator('[data-browser-panel]').getAttribute('data-session-id') === sessionB, 'a late Session-A response cannot retarget Session-B panel')
    assert(await page.locator('[data-browser-address]').inputValue() === sessionBUrl, 'Session-B address survives a late Session-A response')
    assert(await page.locator('[data-browser-frame]').count() === 1, 'Session-B keeps its own frame')
    await capture('13-session-switch.png')


    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(900)
    const narrow = await page.evaluate(() => {
      const panel = document.querySelector('[data-browser-panel]')
      const frame = document.querySelector('[data-browser-frame]')
      return {
        width: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        panel: panel?.getBoundingClientRect().toJSON() ?? null,
        frame: frame?.getBoundingClientRect().toJSON() ?? null,
      }
    })
    assert(narrow.documentWidth <= 390, 'narrow layout has no horizontal overflow')
    assert(narrow.panel !== null && narrow.panel.width <= 390, 'narrow panel fits the viewport')
    assert(narrow.frame !== null && narrow.frame.width > 300, 'narrow page frame keeps usable width')
    assert(await page.locator('[data-browser-address]').isVisible(), 'narrow overview keeps the address field')
    await capture('14-narrow.png')

    // 100% is a local viewing scale. Moving the view must not become a page
    // action, while a click after panning must still hit the viewport target.
    if (await page.locator('[data-browser-panel]').getAttribute('data-control') !== 'human') {
      await page.locator('[data-browser-control-action="takeover"]').click()
      await waitControl(page, 'human')
      await waitObservation(page)
    }
    await page.locator('[data-browser-address]').fill(host.url + '/__browser/page')
    await page.locator('[data-browser-address]').press('Enter')
    await waitObservation(page)
    await page.locator('[data-browser-scale="actual"]').click()
    const actualFrame = await page.locator('[data-browser-frame]').boundingBox()
    assert(actualFrame !== null && actualFrame.width === 1024 && actualFrame.height === 700, '100% preserves viewport CSS-pixel size')
    assert(await page.locator('[data-browser-move-view]').getAttribute('aria-pressed') === 'true', '100% initially offers local movement')
    const stage = await page.locator('[data-browser-view-scroll]').boundingBox()
    assert(stage !== null, 'viewing region is visible')
    await capture('16-narrow-actual.png')
    const localStarted = Date.now()
    const beforeLocal = await debug(host.url, sessionB)
    const beforeLocalActions = remoteActions
    await page.mouse.move(stage.x + stage.width * 0.8, stage.y + stage.height * 0.55)
    await page.mouse.down()
    await page.mouse.move(stage.x + stage.width * 0.25, stage.y + stage.height * 0.3, { steps: 8 })
    await page.mouse.up()
    await page.mouse.wheel(90, 70)
    await page.waitForTimeout(100)
    const moved = await page.locator('[data-browser-view-scroll]').evaluate(element => ({ left: element.scrollLeft, top: element.scrollTop }))
    assert(moved.left > 100 && moved.top > 0, 'pointer drag and wheel move the local view')
    assert(remoteActions === beforeLocalActions, 'local movement sends no browser actions')
    assert((await debug(host.url, sessionB)).scrollY === beforeLocal.scrollY, 'local movement does not scroll the remote page')

    const revealBox = async (box: { x: number; y: number; width: number; height: number }): Promise<void> => {
      await page.locator('[data-browser-overlay]').focus()
      for (let attempt = 0; attempt < 18; attempt += 1) {
        const rect = await page.locator('[data-browser-frame]').boundingBox()
        assert(rect !== null, 'actual-size image remains present')
        const x = rect.x + box.x + box.width / 2
        const y = rect.y + box.y + box.height / 2
        const key = x < stage.x + 20 ? 'ArrowLeft' : x > stage.x + stage.width - 20 ? 'ArrowRight'
          : y < stage.y + 20 ? 'ArrowUp' : y > stage.y + stage.height - 20 ? 'ArrowDown' : undefined
        if (key === undefined) return
        await page.keyboard.press(key)
      }
      throw new Error('local keyboard movement did not reveal the page target')
    }
    const boxes = (await debug(host.url, sessionB)).boxes
    assert(boxes !== null, 'actual fixture reports interactive targets')
    await revealBox(boxes.primary)
    assert(remoteActions === beforeLocalActions, 'local arrow movement sends no page keys')
    await page.keyboard.press('Escape')
    assert(await page.locator('[data-browser-panel]').getAttribute('data-moving-view') === 'false', 'Escape exits local movement')
    assert(remoteActions === beforeLocalActions, 'exiting local movement does not send Escape to the page')
    const pannedClickStamp = await frameCapturedAt(page)
    await clickBox(page, boxes.primary)
    await waitFrameAfter(page, pannedClickStamp)
    await waitObservation(page)
    assert((await debug(host.url, sessionB)).clicks === beforeLocal.clicks + 1, 'click after local panning hits the actual viewport target')
    await page.locator('[data-browser-move-view]').click()
    await revealBox(boxes.note)
    await page.locator('[data-browser-move-view]').click()
    await clickBox(page, boxes.note)
    await waitObservation(page)
    await page.keyboard.insertText('100% 可读输入')
    await page.waitForTimeout(150)
    await waitObservation(page)
    assert((await debug(host.url, sessionB)).inputValue.includes('100% 可读输入'), 'typed text reaches the field after panning')
    await capture('17-narrow-actual-input.png')
    const remoteScrollBefore = (await debug(host.url, sessionB)).scrollY
    await page.mouse.move(stage.x + stage.width * 0.5, stage.y + stage.height * 0.5)
    await page.mouse.wheel(0, 260)
    await page.waitForTimeout(150)
    await waitObservation(page)
    assert((await debug(host.url, sessionB)).scrollY > remoteScrollBefore, 'wheel returns to the remote page when movement is off')
    metrics.actualSizeInteractionMs = Date.now() - localStarted
    metrics.actualFrameWidth = actualFrame.width
    metrics.localPanLeft = moved.left
    metrics.localPanTop = moved.top
    evidence.readableScale = { scale: 1, localMovementHasNoRemoteActions: true, escapeExitsLocally: true, pannedClick: true, pannedInput: true, remoteWheel: true }
    await page.locator('[data-browser-scale="fit"]').click()
    const refit = await page.locator('[data-browser-frame]').boundingBox()
    assert(refit !== null && refit.width <= 390, 'returning to overview fits the panel again')
    assert(await page.locator('[data-browser-panel]').getAttribute('data-moving-view') === 'false', 'overview exits local movement')
    const resetScroll = await page.locator('[data-browser-view-scroll]').evaluate(element => ({ left: element.scrollLeft, top: element.scrollTop }))
    assert(resetScroll.left === 0 && resetScroll.top === 0, 'returning to overview resets the local crop')

    await page.setViewportSize({ width: 360, height: 800 })
    await page.waitForTimeout(700)
    const narrow360 = await page.evaluate(() => {
      const panel = document.querySelector('[data-browser-panel]')
      const frame = document.querySelector('[data-browser-frame]')
      const control = document.querySelector('[data-browser-control-action]')
      return {
        documentWidth: document.documentElement.scrollWidth,
        panelWidth: panel?.getBoundingClientRect().width ?? 0,
        frameWidth: frame?.getBoundingClientRect().width ?? 0,
        controlWidth: control?.getBoundingClientRect().width ?? 0,
      }
    })
    assert(narrow360.documentWidth <= 360, '360px layout has no horizontal overflow')
    assert(narrow360.panelWidth > 0 && narrow360.panelWidth <= 360, '360px panel fits the viewport')
    assert(narrow360.frameWidth > 280, '360px page frame keeps a usable width')
    assert(narrow360.controlWidth > 100, '360px takeover control stays a full-width target')
    await capture('15-narrow-360.png')
    await page.locator('[data-browser-scale="actual"]').click()
    const actual360 = await page.locator('[data-browser-frame]').boundingBox()
    assert(actual360 !== null && actual360.width === 1024, '360px layout also offers the readable 100% scale')
    assert(await page.evaluate(() => document.documentElement.scrollWidth) <= 360, 'actual-size content stays inside the 360px scroll region')
    await capture('18-narrow-360-actual.png')
    await page.locator('[data-browser-scale="fit"]').click()

    const resourceTiming = await page.evaluate(() => performance.getEntriesByType('resource')
      .filter(entry => entry.name.includes('/browser'))
      .map(entry => ({ name: entry.name, duration: entry.duration, transferSize: (entry as PerformanceResourceTiming).transferSize })))
    const longTasks = await page.evaluate(() => (window as unknown as { __browserPanelLongTasks?: number[] }).__browserPanelLongTasks ?? [])
    metrics.browserRequests = resourceTiming.length
    metrics.browserTransferBytes = resourceTiming.reduce((sum, entry) => sum + entry.transferSize, 0)
    metrics.maxLongTaskMs = longTasks.length === 0 ? 0 : Math.max(...longTasks)
    metrics.frameBytes = (await debug(host.url, sessionA)).frame?.bytes ?? 0
    evidence.metrics = metrics
    evidence.screenshots = screenshots
    evidence.consoleErrors = consoleErrors
    evidence.pageErrors = pageErrors
    evidence.conclusion = 'passed (real DSH UI + controlled local browser fixture; production BrowserController not exercised by this test)'

    assert(consoleErrors.length === 0, 'no console errors: ' + consoleErrors.join(' | '))
    assert(pageErrors.length === 0, 'no page errors: ' + pageErrors.join(' | '))
    assert(metrics.maxLongTaskMs < 300, 'no long task over 300ms: ' + String(metrics.maxLongTaskMs))

    await context.tracing.stop({ path: tracePath })
    context = undefined
    writeFileSync(join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    console.log('PASS browser panel acceptance')
    console.log(JSON.stringify(evidence, null, 2))
  } finally {
    if (context !== undefined) await context.tracing.stop({ path: tracePath }).catch(() => {})
    await browser?.close().catch(() => {})
    await stopHost(host.child)
    if (host.child.exitCode === null) process.stderr.write(host.stderr())
    const failures = [...consoleErrors, ...pageErrors]
    if (failures.length > 0) process.stderr.write('console/page errors: ' + JSON.stringify(failures) + '\n')
  }
}

await main()
