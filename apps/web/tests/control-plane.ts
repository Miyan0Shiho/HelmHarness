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

async function startHost(
  extraEnv: NodeJS.ProcessEnv = {},
  logPath: string = hostLog,
): Promise<{ child: ReturnType<typeof spawn>; url: string; pid: number; stderr: () => string }> {
  const child = spawn(process.execPath, ['server/host.ts'], {
    cwd: webRoot,
    env: { ...process.env, HELM_FAKE_PORT: '0', HELM_FAKE_LOG: logPath, ...extraEnv },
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
  await page.getByRole('heading', { name: 'HelmHarness 模型' }).waitFor({ timeout: 10_000 })
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  const normalHostLog = join(outDir, 'control-normal-host.jsonl')
  const host = await startHost()
  const normalHost = await startHost({ HELM_FAKE_MODE: 'normal' }, normalHostLog)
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
    const indexHtml = await page.content()
    assert(indexHtml.includes('"owner":false') && indexHtml.includes('"grants":[]'), 'product index injects a conservative non-owner baseline')
    assert(!indexHtml.includes('"owner":true'), 'product index never claims owner access')
    const nativeNew = page.locator('button[aria-label*="新建会话"]').first()
    await nativeNew.waitFor({ state: 'attached', timeout: 10_000 })
    assert(await nativeNew.isEnabled(), 'fixture workspace grant keeps the native New Session action enabled')
    assert(await page.locator('[data-shortcut-modal="settings"]').count() === 0, 'normal page does not auto-open settings')

    // 1. No-key guidance is native, and the native settings page is reachable from it.
    await page.locator('[data-helm-no-key-guide]').waitFor({ timeout: 10_000 })
    assert((await page.locator('[data-helm-no-key-guide]').innerText()).includes('尚未配置模型'), 'no-key guide names the state')
    assert(await page.locator('[data-helm-narrow-settings]').count() === 0, 'wide layout does not duplicate the narrow settings prompt')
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
    assert((await page.locator('[data-helm-settings]').innerText()).includes('已保存 · 本机'), 'saved credential state and source are shown')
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

    // Changing the origin invalidates the origin-bound key; the save response
    // must tell the user to re-enter it instead of silently appearing configured.
    await page.locator('[data-helm-setting-origin]').fill('https://api.example.test')
    await page.locator('[data-helm-save]').click()
    await page.getByText('服务地址已更改，原 API key 已失效，请重新填写 API key').waitFor({ timeout: 10_000 })
    assert((await page.locator('[data-helm-settings]').innerText()).includes('未配置'), 'origin change shows unconfigured state')
    assert(await page.locator('[data-helm-setting-key]').inputValue() === '', 'origin change clears the key input')
    assert(!(await page.content()).includes(secret), 'origin change does not retain the secret')
    await page.locator('[data-helm-setting-origin]').fill('https://api.deepseek.com')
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
    assert(await page.locator('[data-helm-approval-detail]').count() === 1, 'richer approval detail is rendered')
    assert(await page.locator('[data-helm-approval-detail]').getAttribute('data-helm-approval-source') === 'approval',
      'detail comes from the approval input before tool.started, not a chat tool-call')
    screenshots.push('native-approval.png')
    await page.screenshot({ path: join(outDir, 'native-approval.png'), fullPage: true })

    // 4. Cross-session pending state and reload re-delivery.
    const sessionB = await createNativeSession(page, host.url, '/tmp/helm-native-approval-b')
    assert(await page.locator('[data-approval-key]').count() === 1, 'second session owns its own pending approval')
    await page.reload({ waitUntil: 'load', timeout: 30_000 })
    await page.locator('[data-approval-key]').waitFor({ timeout: 20_000 })
    // The restored active session can race the replayed waterfall; target B
    // explicitly before asserting its re-delivered detail.
    await page.locator('[data-row-key="session:' + sessionB + '"]').click()
    await page.waitForFunction(
      () => (document.querySelector('[data-helm-approval-detail]')?.textContent ?? '').includes('/tmp/helm-native-approval-b'),
      null,
      { timeout: 10_000 },
    )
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

    // 6b. Opening/reloading an already compacted session replays historical
    // compaction records; none of them may become a notice for this view.
    await page.reload({ waitUntil: 'load', timeout: 30_000 })
    await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 25_000 })
    await page.locator('[data-row-key="session:' + sessionC + '"]').click()
    await page.waitForTimeout(1_500)
    assert(await page.getByText('压缩已完成', { exact: true }).count() === 0, 'opening a compacted session does not replay a completion notice')
    assert(await page.getByText('已停止压缩，原历史已保留', { exact: true }).count() === 0, 'opening a compacted session does not replay a cancellation notice')

    // 6c. The terminal compaction record can arrive before the compact HTTP
    // response names its id; the notice must still appear exactly for that id.
    const sessionE = await createNativeSession(page, host.url, '/tmp/helm-native-instant-compact')
    await page.locator('[data-helm-stop]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-approval-key]').length === 0, null, { timeout: 10_000 })
    await page.locator('[data-helm-compact]').click()
    await page.getByText('压缩已完成', { exact: true }).waitFor({ timeout: 10_000 })
    assert(await page.getByText('压缩已完成', { exact: true }).count() === 1, 'the raced completion appears once')

    // 7. Narrow native settings and long approval content.
    const sessionD = await createNativeSession(page, host.url, '/tmp/helm-native-approval-long-content')
    assert(await page.locator('[data-helm-approval-detail]').getAttribute('data-helm-approval-source') === 'approval',
      'long approval detail still uses REST approval input')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(400)
    let layout = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth - window.innerWidth }))
    assert(layout.overflow <= 1, 'narrow approval layout has no horizontal overflow')
    const content = page.locator('[data-helm-approval-field="content"] pre')
    assert((await content.innerText()).includes('END-OF-LONG-CONTENT'), 'long content is rendered completely')
    const contentBox = await content.evaluate(element => ({ scrollHeight: element.scrollHeight, clientHeight: element.clientHeight }))
    assert(contentBox.scrollHeight > contentBox.clientHeight, 'long content has its own scroll area')
    await page.locator('[data-helm-approval-detail]').scrollIntoViewIfNeeded()
    await page.waitForTimeout(200)
    screenshots.push('native-approval-long-390.png')
    await page.screenshot({ path: join(outDir, 'native-approval-long-390.png'), fullPage: true })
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

    // 8. Normal (non-demo) no-key mode at 390: the upstream settings notice is
    // hidden there, so the native composer dock prompt must remain reachable.
    const normalContext = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' })
    const normalPage = await normalContext.newPage()
    normalPage.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
    normalPage.on('pageerror', error => { pageErrors.push(String(error)) })
    await normalPage.goto(normalHost.url + '/', { waitUntil: 'load', timeout: 30_000 })
    await normalPage.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 25_000 })
    assert(await normalPage.locator('[data-shortcut-modal="settings"]').count() === 0, 'normal no-key page does not auto-open settings')
    await normalPage.locator('[data-helm-narrow-settings]').waitFor({ timeout: 10_000 })
    assert((await normalPage.locator('[data-helm-narrow-settings]').innerText()).includes('尚未配置模型'), 'narrow no-key prompt names the missing model')
    screenshots.push('native-no-key-prompt-390.png')
    await normalPage.screenshot({ path: join(outDir, 'native-no-key-prompt-390.png'), fullPage: true })
    await normalPage.locator('[data-helm-narrow-settings]').getByRole('button').click()
    await normalPage.getByText('尚未配置 API key').waitFor({ timeout: 10_000 })
    assert((await normalPage.locator('[data-helm-settings]').innerText()).includes('尚未配置 API key'), 'narrow prompt opens the native model settings page')
    screenshots.push('native-no-key-390.png')
    await normalPage.screenshot({ path: join(outDir, 'native-no-key-390.png'), fullPage: true })
    await normalContext.close()

    await browser.close()
    browser = undefined
    exitCode = await stopHost(host.child)
    assert(exitCode === 0, 'fake host exits cleanly')
    const normalExit = await stopHost(normalHost.child)
    assert(normalExit === 0, 'normal fixture host exits cleanly')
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
      mode: 'controlled fixtures: demo REST/waterfall + normal no-key instance',
      assertions: {
        nativeSettingsNavigation: true,
        noKeyGuide: true,
        keyWriteOnlyCleared: true,
        originKeyReset: true,
        nativeApprovalCard: true,
        approvalDetailFromRest: 'REST approvals[].input before tool.started',
        fullToolInput: 'path + content + byte counts',
        longContentIndependentScroll: true,
        approvedOnce: true,
        rejected: true,
        crossSessionPending: true,
        reloadRedelivery: true,
        pendingCancellation: true,
        compactRest: true,
        compactionReplaySuppressed: true,
        compactionRaceNotice: true,
        narrow390: true,
        narrowNoKeyPrompt: true,
        demoBadge: true,
      },
      sessions: { sessionA, sessionB, sessionC, sessionD, sessionE },
      artifacts: {
        hostLog,
        normalHostLog,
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
    if (normalHost.child.exitCode === null) {
      try { await stopHost(normalHost.child) } catch { /* process already gone */ }
    }
    if (pageErrors.length > 0) console.error(host.stderr())
  }
}

await main()
