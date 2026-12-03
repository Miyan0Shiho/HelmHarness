/**
 * Controlled browser acceptance for HelmHarness native controls.
 *
 * It boots the real DSH client shell over the test-only production REST fixture
 * and the fixture's native approval waterfall. It is not a real-service
 * acceptance: the fixture is marked "受控模式 · demo" in the UI.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { Browser, BrowserContext, Page } from 'playwright'
import { z } from 'zod'
import { sessionRecordSchema, sessionViewSchema, type SessionRecord } from '../src/production/api.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..')
const outDir = join(webRoot, 'test-results', 'product-web')
const hostLog = join(outDir, 'control-host.jsonl')
const tracePath = join(outDir, 'control-trace.zip')
const secret = 'sk-test-native-write-only'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('CONTROL ASSERT FAILED: ' + message)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function startHost(): Promise<{ child: ReturnType<typeof spawn>; url: string; pid: number; stderr: () => string }> {
  const child = spawn(process.execPath, ['server/host.ts'], {
    cwd: webRoot,
    env: { ...process.env, HELM_FAKE_PORT: '0', HELM_FAKE_LOG: hostLog },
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
  return { child, url: info.url, pid: info.pid, stderr: () => stderr }
}

async function stopHost(child: ReturnType<typeof spawn>): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode
  const exited = new Promise<number | null>((resolve) => { child.on('exit', code => { resolve(code) }) })
  child.kill('SIGTERM')
  return await exited
}

async function sessions(url: string): Promise<SessionRecord[]> {
  const response = await fetch(url + '/api/sessions')
  assert(response.ok, 'REST session list responds')
  return z.array(sessionRecordSchema).parse(await response.json())
}

async function createNativeSession(page: Page, url: string, cwd: string): Promise<string> {
  const before = new Set((await sessions(url)).map(session => session.sessionId))
  await page.getByRole('button', { name: '新建会话…' }).click()
  const input = page.locator('[data-helm-new-cwd]')
  await input.fill(cwd)
  await page.getByRole('button', { name: '创建会话' }).click()
  await page.locator('[data-approval-key]').waitFor({ timeout: 15_000 })
  const created = (await sessions(url)).find(session => !before.has(session.sessionId))
  assert(created !== undefined, 'native create adds one REST session')
  return created.sessionId
}

async function openNativeSettings(page: Page): Promise<void> {
  await page.locator('[data-helm-no-key-guide] button').click()
  await page.locator('[data-helm-settings]').waitFor({ timeout: 10_000 })
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  const host = await startHost()
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  let exitCode: number | null = null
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
    await page.waitForTimeout(600)

    // 1. No-key guidance is native, and the native settings page is reachable from it.
    await page.locator('[data-helm-no-key-guide]').waitFor({ timeout: 10_000 })
    assert((await page.locator('[data-helm-no-key-guide]').innerText()).includes('尚未配置模型'), 'no-key guide names the state')
    await openNativeSettings(page)
    assert((await page.locator('[data-helm-settings]').innerText()).includes('HelmHarness 模型'), 'native HelmHarness model page opened')
    assert(await page.getByText('受控模式 · demo').count() === 1, 'controlled fixture is visibly distinguished')
    const navCount = await page.getByRole('button', { name: 'HelmHarness 模型' }).count()
    assert(navCount >= 1, 'HelmHarness page is in the native settings navigation')
    screenshots.push('native-settings.png')
    await page.screenshot({ path: join(outDir, 'native-settings.png'), fullPage: true })

    // 2. Save is write-only; clear is reachable.
    const keyInput = page.locator('[data-helm-setting-key]')
    await keyInput.fill(secret)
    await page.locator('[data-helm-setting-model]').fill('deepseek-flash')
    await page.locator('[data-helm-save]').click()
    await page.getByText('设置已保存').waitFor({ timeout: 10_000 })
    await page.waitForTimeout(300)
    assert(await keyInput.inputValue() === '', 'saved key input is cleared')
    assert(!(await page.content()).includes(secret), 'saved key is not retained in the DOM')
    assert((await page.locator('[data-helm-settings]').innerText()).includes('已配置'), 'saved credential state is shown')
    await page.locator('[data-helm-clear-key]').click()
    await page.getByText('已清除保存的 API key').waitFor({ timeout: 10_000 })
    await page.waitForTimeout(300)
    assert((await page.locator('[data-helm-settings]').innerText()).includes('未配置'), 'cleared credential state is shown')
    await page.getByRole('button', { name: '关闭' }).click()
    await page.locator('[data-helm-no-key-guide]').waitFor({ timeout: 10_000 })
    // Configure the fixture again so the rest of the run exercises the configured path.
    await openNativeSettings(page)
    await page.locator('[data-helm-setting-key]').fill(secret)
    await page.locator('[data-helm-save]').click()
    await page.getByText('设置已保存').waitFor({ timeout: 10_000 })
    await page.getByRole('button', { name: '关闭' }).click()

    // 3. Native approval card: full tool input, approve once.
    const sessionA = await createNativeSession(page, host.url, '/tmp/helm-native-approval-a')
    const card = page.locator('[data-approval-key]')
    assert(await card.count() === 1, 'one native approval card is shown')
    const cardText = (await card.innerText()).replace(/\s+/gu, ' ')
    assert(cardText.includes('write_file'), 'approval names the tool')
    assert(cardText.includes('/tmp/helm-native-approval-a/approval-demo.txt'), 'approval shows the full path')
    assert(cardText.includes('approval fixture content'), 'approval shows the write content')
    assert(await page.locator('[data-helm-approval-detail]').count() === 1, 'richer correlated detail is rendered')
    screenshots.push('native-approval.png')
    await page.screenshot({ path: join(outDir, 'native-approval.png'), fullPage: true })

    // 4. Cross-session pending state and reload re-delivery.
    const sessionB = await createNativeSession(page, host.url, '/tmp/helm-native-approval-b')
    assert(await page.locator('[data-approval-key]').count() === 1, 'second session owns its own pending approval')
    await page.reload({ waitUntil: 'load', timeout: 30_000 })
    await page.locator('[data-approval-key]').waitFor({ timeout: 20_000 })
    const reloadedDetail = await page.locator('[data-helm-approval-detail]').innerText()
    assert(reloadedDetail.includes('/tmp/helm-native-approval-b'), 'reload re-delivers the pending approval with detail')

    await page.locator('[data-row-key="session:' + sessionA + '"]').click()
    await page.waitForFunction(
      () => (document.querySelector('[data-helm-approval-detail]')?.textContent ?? '').includes('/tmp/helm-native-approval-a'),
      null,
      { timeout: 10_000 },
    )
    await page.getByRole('button', { name: '允许一次' }).click()
    await page.waitForFunction(() => document.querySelectorAll('[data-approval-key]').length === 0, null, { timeout: 10_000 })

    await page.locator('[data-row-key="session:' + sessionB + '"]').click()
    await page.waitForFunction(
      () => (document.querySelector('[data-helm-approval-detail]')?.textContent ?? '').includes('/tmp/helm-native-approval-b'),
      null,
      { timeout: 10_000 },
    )
    await page.getByRole('button', { name: '拒绝' }).click()
    await page.waitForFunction(() => document.querySelectorAll('[data-approval-key]').length === 0, null, { timeout: 10_000 })

    // 5. Pending cancellation is reachable while the approval card owns the composer.
    const sessionC = await createNativeSession(page, host.url, '/tmp/helm-native-approval-c')
    assert(await page.locator('[data-helm-stop]').count() === 1, 'header stop is reachable while a run waits for approval')
    await page.locator('[data-helm-stop]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-approval-key]').length === 0, null, { timeout: 10_000 })
    await page.waitForTimeout(400)
    assert(await page.locator('[data-approval-key]').count() === 0, 'stop withdraws the pending approval')
    assert(await page.locator('[data-helm-stop]').count() === 0, 'stop hides after the run becomes idle')

    // 6. Compact remains reachable from the native session header.
    await page.locator('[data-helm-compact]').click()
    await page.getByRole('button', { name: '压缩中…', exact: true }).waitFor({ timeout: 10_000 })
    assert(await page.getByText('压缩已完成', { exact: true }).count() === 0, 'accepting compaction is not completion')
    await page.getByText('压缩已完成', { exact: true }).waitFor({ timeout: 10_000 })
    const compacted = sessionViewSchema.parse(await fetch(host.url + '/api/sessions/' + sessionC).then(response => response.json()))
    assert(compacted.checkpoint !== null, 'compact persisted a checkpoint')
    await page.locator('[data-helm-compact]').click()
    await page.getByRole('button', { name: '压缩中…', exact: true }).waitFor({ timeout: 10_000 })
    await page.locator('[data-helm-stop]').click()
    await page.getByText('已停止压缩，原历史已保留', { exact: true }).waitFor({ timeout: 10_000 })

    // 7. Narrow native settings and approval surfaces.
    const sessionD = await createNativeSession(page, host.url, '/tmp/helm-native-approval-d')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(400)
    let layout = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth - window.innerWidth }))
    assert(layout.overflow <= 1, 'narrow approval layout has no horizontal overflow')
    screenshots.push('native-approval-390.png')
    await page.screenshot({ path: join(outDir, 'native-approval-390.png'), fullPage: true })
    await page.locator('[data-helm-stop]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-approval-key]').length === 0, null, { timeout: 10_000 })

    await page.keyboard.press('Meta+Alt+Comma')
    await page.getByRole('button', { name: 'HelmHarness 模型' }).waitFor({ timeout: 10_000 })
    await page.getByRole('button', { name: 'HelmHarness 模型' }).click()
    await page.locator('[data-helm-settings]').waitFor({ timeout: 10_000 })
    await page.waitForTimeout(500)
    layout = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth - window.innerWidth }))
    assert(layout.overflow <= 1, 'narrow native settings has no horizontal overflow')
    screenshots.push('native-settings-390.png')
    await page.screenshot({ path: join(outDir, 'native-settings-390.png'), fullPage: true })

    await context.tracing.stop({ path: tracePath })
    context = undefined
    await browser.close()
    browser = undefined
    exitCode = await stopHost(host.child)
    assert(exitCode === 0, 'fake host exits cleanly')
    assert(pageErrors.length === 0, 'no page errors: ' + pageErrors.join(' | '))
    assert(consoleErrors.length === 0, 'no console errors: ' + consoleErrors.join(' | '))

    const log = readFileSync(hostLog, 'utf8')
    assert(log.includes('"kind":"approval-result","eventId"') && log.includes('"value":"allowed-once"'), 'approve once reached the waterfall')
    assert(log.includes('"value":"rejected"'), 'reject reached the waterfall')
    assert(log.includes('"kind":"approval-cancel"'), 'pending cancellation reached the waterfall')

    const evidence = {
      checkedAt: new Date().toISOString(),
      url: host.url,
      hostPid: host.pid,
      mode: 'controlled fixture: production REST + native approval waterfall',
      assertions: {
        nativeSettingsNavigation: true,
        noKeyGuide: true,
        keyWriteOnlyCleared: true,
        nativeApprovalCard: true,
        fullToolInput: 'path + content',
        approvedOnce: true,
        rejected: true,
        crossSessionPending: true,
        reloadRedelivery: true,
        pendingCancellation: true,
        compactRest: true,
        narrow390: true,
        demoBadge: true,
      },
      sessions: { sessionA, sessionB, sessionC, sessionD },
      artifacts: {
        hostLog,
        trace: tracePath,
        screenshots: screenshots.map(name => join(outDir, name)),
      },
    }
    writeFileSync(join(outDir, 'control-evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    console.log('PASS native controls fixture acceptance')
    console.log(JSON.stringify(evidence, null, 2))
  } catch (error) {
    if (context !== undefined) {
      try { await context.tracing.stop({ path: tracePath }) } catch { /* tracing already stopped */ }
    }
    throw error
  } finally {
    if (browser !== undefined) await browser.close().catch(() => {})
    if (host.child.exitCode === null) {
      try { exitCode = await stopHost(host.child) } catch { /* process already gone */ }
    }
    if (pageErrors.length > 0) console.error(host.stderr())
  }
}

await main()
