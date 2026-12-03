/**
 * Controlled-REST component acceptance for the production control plane.
 * It boots the real DSH shell, opens the local Harness overlay, and exercises
 * create/open, approval, stop, compact, and write-only settings against the
 * test-only REST fixture. It is not a production service acceptance.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { Browser, BrowserContext, Page } from 'playwright'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..')
const outDir = join(webRoot, 'test-results', 'product-web')
const hostLog = join(outDir, 'control-host.jsonl')
const tracePath = join(outDir, 'control-trace.zip')
const cwd = '/tmp/helmharness-control-e2e'
const title = '控制面验收'
const secret = 'sk-test-write-only'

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
  const info = JSON.parse(line.slice(line.indexOf('{'))) as { url: string; pid: number }
  return { child, url: info.url, pid: info.pid, stderr: () => stderr }
}

async function stopHost(child: ReturnType<typeof spawn>): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode
  const exited = new Promise<number | null>((resolve) => { child.on('exit', code => { resolve(code) }) })
  child.kill('SIGTERM')
  return await exited
}

async function panelText(page: Page): Promise<string> {
  return (await page.locator('[data-helm-control]').innerText()).replace(/\s+/gu, ' ').trim()
}

async function activeSession(page: Page): Promise<string> {
  const value = await page.locator('[data-helm-control]').getAttribute('data-helm-active-session')
  assert(typeof value === 'string' && value !== '', 'active session id is exposed')
  return value
}

async function waitActive(page: Page, sessionId: string): Promise<void> {
  await page.waitForFunction(
    (expected) => document.querySelector('[data-helm-control]')?.getAttribute('data-helm-active-session') === expected,
    sessionId,
    { timeout: 10_000 },
  )
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  const host = await startHost()
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  let exitCode: number | null = null
  const consoleErrors: string[] = []
  const pageErrors: string[] = []

  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' })
    await context.tracing.start({ screenshots: true, snapshots: true })
    const page = await context.newPage()
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
    page.on('pageerror', error => { pageErrors.push(String(error)) })
    await page.goto(host.url + '/', { waitUntil: 'load', timeout: 30_000 })
    await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 25_000 })

    const demoBadge = page.locator('[data-helm-demo]')
    await demoBadge.waitFor({ timeout: 10_000 })
    assert((await demoBadge.innerText()).includes('受控模式'), 'controlled mode is marked outside the panel too')
    await page.getByRole('button', { name: 'Harness 控制' }).click()
    await page.locator('[data-helm-control]').waitFor({ timeout: 10_000 })
    let text = await panelText(page)
    assert(text.includes('受控模式 · demo'), 'controlled mode is visibly marked')
    assert(text.includes('deepseek-flash'), 'model is shown')
    assert(text.includes(cwd) || text.includes('默认工作区'), 'workspace context is shown')
    assert(!text.includes('danger-full-access'), 'no danger-full-access control is exposed')

    const sessionInputs = page.locator('[data-helm-control] input')
    await sessionInputs.nth(0).fill(cwd)
    await sessionInputs.nth(1).fill(title)
    await page.getByRole('button', { name: '创建会话' }).click()
    await page.getByRole('button', { name: '批准一次' }).waitFor({ timeout: 15_000 })
    const sessionA = await activeSession(page)
    text = await panelText(page)
    assert(text.includes('待审批 · 1'), 'pending approval is shown for the active session')
    assert(text.includes('已连接'), 'session projection stream is connected')
    assert(text.includes('write_file'), 'approval names the tool')
    assert(text.includes('approval-demo.txt') && text.includes('approval fixture content'), 'approval shows concrete file content')
    await page.screenshot({ path: join(outDir, 'control-desktop.png'), fullPage: true })

    // Closing the panel must not hide an awaiting approval: the launcher keeps a count.
    await page.getByRole('button', { name: '关闭' }).click()
    await page.locator('[data-helm-approval-badge]').waitFor({ timeout: 10_000 })
    assert((await page.locator('[data-helm-approval-badge]').innerText()).includes('待审批 1'), 'closed panel exposes pending approval')
    assert(await page.locator('[data-helm-control] > section').count() === 0, 'panel is actually closed')
    await page.getByRole('button', { name: 'Harness 控制' }).click()
    await page.getByRole('button', { name: '批准一次' }).waitFor({ timeout: 10_000 })

    // A second session becomes active; native sidebar switching must retarget the panel.
    const sessionInputsAgain = page.locator('[data-helm-control] input')
    await sessionInputsAgain.nth(0).fill(cwd)
    await sessionInputsAgain.nth(1).fill(title + ' 2')
    await page.getByRole('button', { name: '创建会话' }).click()
    await page.waitForFunction(
      previous => {
        const current = document.querySelector('[data-helm-control]')?.getAttribute('data-helm-active-session')
        return typeof current === 'string' && current !== '' && current !== previous
      }, sessionA, { timeout: 15_000 },
    )
    await page.getByRole('button', { name: '批准一次' }).waitFor({ timeout: 15_000 })
    const sessionB = await activeSession(page)
    assert(sessionB !== sessionA, 'creating a native session moves the active target')
    text = await panelText(page)
    assert(text.includes('待审批 · 1'), 'new active session shows its own approval')

    await page.locator('[data-row-key="session:' + sessionA + '"]').click()
    await waitActive(page, sessionA)
    text = await panelText(page)
    assert(text.includes('approval-demo.txt'), 'sidebar switch restores the first session approval')
    await page.getByRole('button', { name: '批准一次' }).click()
    await page.getByText('无待审批').waitFor({ timeout: 10_000 })
    text = await panelText(page)
    assert(text.includes('空闲'), 'approval applies to the first (active) session')

    await page.locator('[data-row-key="session:' + sessionB + '"]').click()
    await waitActive(page, sessionB)
    await page.getByRole('button', { name: '拒绝' }).waitFor({ timeout: 10_000 })
    await page.getByRole('button', { name: '拒绝' }).click()
    await page.getByText('无待审批').waitFor({ timeout: 10_000 })
    text = await panelText(page)
    assert(text.includes('空闲'), 'deny applies to the second (active) session')

    await page.getByRole('button', { name: '压缩' }).click()
    await page.getByText('已有压缩检查点').waitFor({ timeout: 10_000 })
    text = await panelText(page)
    assert(text.includes('压缩中') || text.includes('已有压缩检查点'), 'compact result is visible')
    await page.getByRole('button', { name: '停止' }).click()
    await page.getByText('无待审批').waitFor({ timeout: 10_000 })
    await page.waitForFunction(
      () => (document.querySelector<HTMLElement>('[data-helm-session-control]')?.innerText ?? '').includes('空闲'),
      null,
      { timeout: 10_000 },
    )

    // A run stop remains available as well.
    await page.getByRole('button', { name: '会话与工作区' }).click()
    await page.locator('[data-helm-control] input').nth(0).fill(cwd)
    await page.locator('[data-helm-control] input').nth(1).fill(title + ' 3')
    await page.getByRole('button', { name: '创建会话' }).click()
    await page.getByRole('button', { name: '批准一次' }).waitFor({ timeout: 15_000 })
    await page.getByRole('button', { name: '停止' }).click()
    await page.getByText('无待审批').waitFor({ timeout: 10_000 })
    text = await panelText(page)
    assert(text.includes('空闲'), 'run stop returns the session to idle')

    const beforeNativeNew = await activeSession(page)
    await page.getByRole('button', { name: '新建会话' }).first().click()
    await page.waitForFunction(
      (previous) => {
        const current = document.querySelector('[data-helm-control]')?.getAttribute('data-helm-active-session')
        return typeof current === 'string' && current !== '' && current !== previous
      },
      beforeNativeNew,
      { timeout: 10_000 },
    )
    const nativeNewSession = await activeSession(page)
    assert(nativeNewSession !== beforeNativeNew, 'native New Session retargets the control plane')

    await page.reload({ waitUntil: 'load', timeout: 30_000 })
    await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 25_000 })
    await page.getByRole('button', { name: 'Harness 控制' }).click()
    await page.locator('[data-helm-control]').waitFor({ timeout: 10_000 })
    const afterReload = await activeSession(page)
    const panelSession = await page.locator('[data-helm-session-control]').getAttribute('data-helm-session-id')
    assert(afterReload !== undefined && afterReload !== '', 'refresh restores an active session')
    assert(panelSession === afterReload, 'panel targets the active session after refresh')

    await page.getByRole('button', { name: '模型与输出' }).click()
    await page.waitForTimeout(300)
    const keyInput = page.locator('[data-helm-control] input[type="password"]')
    await keyInput.fill(secret)
    await page.getByRole('button', { name: '保存设置' }).click()
    await page.getByText('设置已保存').waitFor({ timeout: 10_000 })
    assert(await keyInput.inputValue() === '', 'saved key input is cleared')
    assert(!(await page.content()).includes(secret), 'saved key is not retained in the DOM')
    text = await panelText(page)
    assert(text.includes('凭据来源：saved · 已配置'), 'saved credential source is shown')
    await page.screenshot({ path: join(outDir, 'control-settings.png'), fullPage: true })
    await page.getByRole('button', { name: '清除密钥' }).click()
    await page.getByText('已清除保存的 API key').waitFor({ timeout: 10_000 })
    text = await panelText(page)
    assert(text.includes('凭据来源：none · 未配置'), 'cleared credential source is shown')

    await page.setViewportSize({ width: 390, height: 844 })
    await sleep(400)
    const layout = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('[data-helm-control] > section')
      const box = panel?.getBoundingClientRect()
      return {
        width: box?.width ?? 0,
        right: box?.right ?? 0,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        hasPanel: panel !== null,
      }
    })
    assert(layout.hasPanel, 'control panel remains rendered at 390px')
    assert(layout.width <= 390 && layout.right <= 390, 'panel fits the narrow viewport')
    assert(layout.overflow <= 1, 'narrow control layout has no horizontal overflow')
    await page.screenshot({ path: join(outDir, 'control-390.png'), fullPage: true })

    await context.tracing.stop({ path: tracePath })
    context = undefined
    await browser.close()
    browser = undefined
    exitCode = await stopHost(host.child)
    assert(exitCode === 0, 'fake host exits cleanly')
    assert(pageErrors.length === 0, 'no page errors: ' + pageErrors.join(' | '))
    assert(consoleErrors.length === 0, 'no console errors: ' + consoleErrors.join(' | '))

    const evidence = {
      checkedAt: new Date().toISOString(),
      url: host.url,
      hostPid: host.pid,
      mode: 'controlled REST fixture',
      assertions: {
        demoBadge: true,
        modelVisible: true,
        createAndNativeOpen: true,
        approvalContent: 'write_file + approval-demo.txt + approval fixture content',
        approvedOnce: true,
        denied: true,
        stopped: true,
        stoppedCompaction: true,
        approvalBadgeWhenClosed: true,
        nativeSidebarSwitch: true,
        nativeNewSession: nativeNewSession !== beforeNativeNew,
        refreshFollowsActive: afterReload !== undefined && afterReload !== '',
        compacted: true,
        keyWriteOnlyCleared: true,
        keyCleared: true,
        narrow390: layout,
      },
      artifacts: {
        hostLog,
        trace: tracePath,
        screenshots: ['control-desktop.png', 'control-settings.png', 'control-390.png'].map(name => join(outDir, name)),
      },
    }
    writeFileSync(join(outDir, 'control-evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    console.log('PASS production control-plane fixture acceptance')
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
