/**
 * Real-backend smoke for the persistent-goal UI.
 *
 * Runs the actual HelmHarness application (real Service + SQLite + DSH shell)
 * in controlled demo mode, on an ephemeral port and isolated data directory.
 * It does not seed or create a goal: the verified scope is the no-goal read
 * path and the real 404 control error, plus real-shell rendering. Active-goal
 * driver behaviour is covered by the service owner and by the controlled
 * fixture UI suite.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { Browser, Page } from 'playwright'
import { z } from 'zod'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..')
const repoRoot = join(webRoot, '..', '..')
const outDir = join(webRoot, 'test-results', 'goal-real-backend')
const evidencePath = join(outDir, 'real-evidence.json')
const tempRoot = mkdtempSync(join(tmpdir(), 'helm-goal-real-'))
const dataDir = join(tempRoot, 'data')
const workspace = join(tempRoot, 'workspace')
mkdirSync(dataDir, { recursive: true })
mkdirSync(workspace, { recursive: true })

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('GOAL REAL ASSERT FAILED: ' + message)
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  const child = spawn(process.execPath, ['apps/server/src/main.ts'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HELMHARNESS_DEMO: '1',
      HELMHARNESS_DATA_DIR: dataDir,
      HELMHARNESS_WORKSPACE: workspace,
      HELMHARNESS_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  let browser: Browser | undefined
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  let url = ''
  try {
    const deadline = Date.now() + 40_000
    while (!/http:\/\/127\.0\.0\.1:\d+/u.test(stdout)) {
      if (Date.now() > deadline) throw new Error('real app did not start\n' + stdout + '\n' + stderr)
      if (child.exitCode !== null) throw new Error('real app exited early\n' + stdout + '\n' + stderr)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    url = /http:\/\/127\.0\.0\.1:\d+/u.exec(stdout)?.[0] ?? ''
    assert(url !== '', 'real app URL is present')

    const created = await fetch(url + '/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: workspace, title: '真实后端目标空状态' }),
    })
    assert(created.status === 200 || created.status === 201, 'real service creates a Session (status ' + String(created.status) + ')')
    const record = z.object({ sessionId: z.string() }).parse(await created.json())
    const goalResponse = await fetch(url + '/api/sessions/' + encodeURIComponent(record.sessionId) + '/goal')
    assert(goalResponse.ok, 'real service answers GET goal')
    const goalView = z.object({ goal: z.null(), driver: z.null() }).parse(await goalResponse.json())
    assert(goalView.goal === null && goalView.driver === null, 'real service reports no goal for a fresh Session')

    // Give the real shell a non-blank Session using the explicit, network-free
    // demo provider. This is not a goal creation request and does not call a
    // product model; the goal stays absent.
    const submitted = await fetch(url + '/api/sessions/' + encodeURIComponent(record.sessionId) + '/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: crypto.randomUUID(), text: '你好，受控演示。' }),
    })
    assert(submitted.ok, 'real service accepts a controlled demo turn')
    let settled = false
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const view = await fetch(url + '/api/sessions/' + encodeURIComponent(record.sessionId)).then(response => response.json()) as { activity?: { kind?: string }; messages?: unknown[] }
      if (view.activity?.kind === 'idle' && Array.isArray(view.messages) && view.messages.length > 0) { settled = true; break }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert(settled, 'controlled demo turn settles with durable messages')

    const unknownControl = await fetch(url + '/api/sessions/' + encodeURIComponent(record.sessionId) + '/goal/control', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goalId: 'goal-does-not-exist', action: 'pause' }),
    })
    assert(unknownControl.status === 404, 'real service rejects an unknown goal with 404')
    const unknownBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) }).parse(await unknownControl.json())
    assert(unknownBody.error.code === 'GOAL_NOT_FOUND', 'real service identifies GOAL_NOT_FOUND')

    browser = await chromium.launch({ channel: 'chrome', headless: true })
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' })
    const page: Page = await context.newPage()
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
    page.on('pageerror', error => { pageErrors.push(String(error)) })
    await page.goto(url + '/', { waitUntil: 'load', timeout: 30_000 })
    await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 25_000 })
    const row = page.locator('[data-row-key="session:' + record.sessionId + '"]')
    if (await row.count() === 0) await page.reload({ waitUntil: 'load', timeout: 30_000 })
    await row.waitFor({ timeout: 20_000 })
    await row.click()
    await page.waitForTimeout(900)
    await page.screenshot({ path: join(outDir, 'real-after-session.png'), fullPage: true })
    const bodyText = (await page.locator('body').innerText()).replace(/\s+/gu, ' ').slice(0, 600)
    console.log('REAL BODY AFTER ROW CLICK:', bodyText)
    const entry = page.locator('[data-helm-goal-entry]')
    await entry.waitFor({ timeout: 15_000 })
    assert(await entry.getAttribute('data-goal-status') === 'none', 'real-shell goal entry reports no goal')
    await entry.click()
    await page.locator('[data-helm-goal-dialog]').waitFor({ timeout: 10_000 })
    const text = await page.locator('[data-helm-goal-dialog]').innerText()
    assert(text.includes('本会话没有持续目标'), 'real-shell empty state renders')
    assert(text.includes('读取不会启动续行'), 'real-shell read semantics render')
    await page.waitForTimeout(350)
    const screenshot = join(outDir, 'real-no-goal.png')
    await page.screenshot({ path: screenshot, fullPage: true })
    assert(pageErrors.length === 0, 'no real-shell page errors: ' + pageErrors.join(' | '))
    assert(consoleErrors.length === 0, 'no real-shell console errors: ' + consoleErrors.join(' | '))

    const evidence = {
      checkedAt: new Date().toISOString(),
      url,
      mode: 'real HelmHarness application in controlled demo mode; isolated data directory and workspace; one network-free demo turn for a non-blank Session; no product model request',
      sessionId: record.sessionId,
      realGoalView: goalView,
      unknownGoalStatus: unknownControl.status,
      unknownGoalCode: unknownBody.error.code,
      realDshRenderedEmptyState: true,
      consoleErrors,
      pageErrors,
      artifacts: { screenshot, evidence: evidencePath, stderr: stderr === '' ? null : 'captured in test output' },
    }
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n')
    console.log('PASS goal real-backend smoke')
    console.log(JSON.stringify(evidence, null, 2))
    await context.close()
  } finally {
    if (browser !== undefined) await browser.close().catch(() => {})
    if (child.exitCode === null) {
      const exited = new Promise<number | null>(resolve => { child.once('exit', code => { resolve(code) }) })
      child.kill('SIGTERM')
      await exited
    }
    try { rmSync(tempRoot, { recursive: true, force: true }) } catch { /* best effort */ }
    if (stderr !== '') console.error('REAL APP STDERR\n' + stderr.slice(-4000))
  }
}

await main()
