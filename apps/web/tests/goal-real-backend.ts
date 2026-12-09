/** Real DSH + Service + Runtime + SQLite + goal driver acceptance; only the Provider is scripted. */
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { z } from 'zod'
import { goalViewSchema } from '../src/goals/api.ts'
import type { GoalView } from '../shared/goal-contract.ts'

const webRoot = join(import.meta.dirname, '..')
const root = join(webRoot, '..', '..')
const startedAt = new Date().toISOString()
const outDir = join(webRoot, 'test-results', 'goal-real-backend', startedAt.replace(/[:.]/gu, '-'))
mkdirSync(outDir, { recursive: true })
const tempRoot = mkdtempSync(join(tmpdir(), 'helm-goal-real-'))
const dataDir = join(tempRoot, 'data')
const workspace = join(tempRoot, 'workspace')
mkdirSync(workspace)
const providerLog = join(outDir, 'provider.jsonl')
const evidencePath = join(outDir, 'real-evidence.json')
const checks: Record<string, boolean> = {}
const snapshots: Record<string, GoalView> = {}
const screenshots: string[] = []
const pageErrors: string[] = []
const consoleErrors: string[] = []
const externalRequests = new Set<string>()
const controls: string[] = []
const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const requestText = '请创建持续目标并跨回合推进：验证真实目标控制、暂停恢复、预算与重启后的显式续行。'
const sessionSchema = z.object({ activity: z.object({ kind: z.string() }), approvals: z.array(z.unknown()),
  messages: z.array(z.object({ role: z.string(), content: z.string(),
    origin: z.object({ kind: z.literal('automation'), label: z.string() }).optional(),
    toolCalls: z.array(z.object({ name: z.string() })).optional() }).passthrough()) })
const logSchema = z.array(z.object({ kind: z.string(), phase: z.enum(['hold', 'complete']), pid: z.number(), name: z.string().optional() }).passthrough())
type Host = { child: ReturnType<typeof spawn>; url: string; stderr(): string }
let host: Host | undefined
let browser: Browser | undefined
let context: BrowserContext | undefined
let failure: unknown

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('GOAL REAL ASSERT FAILED: ' + message)
}
function logs() {
  return logSchema.parse(existsSync(providerLog) ? readFileSync(providerLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
}
async function until(condition: () => boolean | Promise<boolean>, name: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) { if (await condition()) return; await delay(40) }
  throw new Error('Timed out: ' + name)
}
async function start(phase: 'hold' | 'complete'): Promise<Host> {
  const child = spawn(process.execPath, ['tests/goal-real-host.ts', dataDir, workspace, phase, providerLog], {
    cwd: webRoot, env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''; let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  try {
    await until(() => {
      if (child.exitCode !== null) throw new Error('real host exited before ready: ' + stderr)
      return stdout.includes('GOAL_REAL_HOST_READY ')
    }, 'real host readiness', 30_000)
  } catch (error) {
    child.kill('SIGKILL')
    throw error
  }
  const line = stdout.split('\n').find(value => value.startsWith('GOAL_REAL_HOST_READY '))
  assert(line !== undefined, 'ready marker exists')
  const ready = z.object({ url: z.string().url(), pid: z.number().int().positive() }).parse(JSON.parse(line.slice('GOAL_REAL_HOST_READY '.length)))
  assert(ready.pid === child.pid, 'reported host belongs to this test')
  return { child, url: ready.url, stderr: () => stderr }
}
async function stop(value: Host): Promise<void> {
  if (value.child.exitCode !== null) {
    assert(value.child.exitCode === 0, 'real application exited unexpectedly: ' + value.stderr())
    return
  }
  const done = new Promise<number | null>(resolve => value.child.once('exit', resolve))
  value.child.kill('SIGTERM')
  const timer = setTimeout(() => value.child.kill('SIGKILL'), 8_000)
  const code = await done
  clearTimeout(timer)
  assert(code === 0, 'real application closes cleanly: ' + value.stderr())
}
function base(): string { assert(host !== undefined, 'host is running'); return host.url }
async function json(path: string) {
  const response = await fetch(base() + path)
  assert(response.ok, path + ' -> ' + String(response.status))
  return await response.json()
}
async function goal(sessionId: string): Promise<GoalView> {
  return goalViewSchema.parse(await json('/api/sessions/' + sessionId + '/goal'))
}
async function snapshot(name: string, sessionId: string): Promise<GoalView> {
  const value = await goal(sessionId); snapshots[name] = value; return value
}
async function shoot(page: Page, name: string): Promise<void> {
  // Native DSH Modals enter with an opacity transition. Capture the settled
  // UI, while leaving infinite status pulses and the measured behaviour intact.
  await page.evaluate(async () => {
    const finite = document.getAnimations().filter(animation => {
      const end = animation.effect?.getComputedTiming().endTime
      return typeof end === 'number' && Number.isFinite(end)
    })
    await Promise.all(finite.map(animation => animation.finished.catch(() => {})))
  })
  const path = join(outDir, name + '.png'); await page.screenshot({ path, fullPage: true }); screenshots.push(path)
}
async function openSession(page: Page, sessionId: string): Promise<void> {
  await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 25_000 })
  const row = page.locator('[data-row-key="session:' + sessionId + '"]')
  await row.waitFor({ timeout: 20_000 }); await row.click()
  await page.locator('[data-helm-goal-entry][data-goal-session="' + sessionId + '"]').waitFor()
}
async function openGoal(page: Page): Promise<void> {
  await page.locator('[data-helm-goal-entry]').click(); await page.locator('[data-helm-goal-dialog]').waitFor()
  await page.locator('[data-goal-loading]').waitFor({ state: 'detached' })
}
async function closeGoal(page: Page): Promise<void> {
  await page.locator('[data-goal-close]').click(); await page.locator('[data-helm-goal-dialog]').waitFor({ state: 'detached' })
}
async function chip(page: Page, state: string): Promise<void> {
  await page.locator('[data-helm-goal-entry][data-goal-status="' + state + '"]').waitFor()
}
async function readSession(sessionId: string) { return sessionSchema.parse(await json('/api/sessions/' + sessionId)) }
async function openPage(sessionId: string): Promise<Page> {
  assert(browser !== undefined, 'browser launched')
  context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' })
  await context.tracing.start({ screenshots: true, snapshots: true })
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== new URL(base()).origin) { externalRequests.add(url.origin); await route.abort(); return }
    await route.continue()
  })
  const page = await context.newPage()
  page.on('pageerror', error => pageErrors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/goal/control')) {
      const body = z.object({ action: z.string() }).parse(request.postDataJSON()); controls.push(body.action)
    }
  })
  await page.goto(base(), { waitUntil: 'load' }); await openSession(page, sessionId); return page
}

try {
  host = await start('hold')
  const firstPid = host.child.pid
  const response = await fetch(base() + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: workspace, title: '持续目标 · 真实控制验收' }) })
  assert(response.ok, 'real REST creates a Session')
  const { sessionId } = z.object({ sessionId: z.string() }).parse(await response.json())
  const empty = await snapshot('empty', sessionId)
  assert(empty.goal === null && empty.driver === null && logs().every(item => item.kind !== 'request'), 'fresh GET starts no goal or Provider')
  const unknown = await fetch(base() + '/api/sessions/' + sessionId + '/goal/control', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ goalId: 'missing-goal', action: 'pause' }) })
  assert(unknown.status === 404 && z.object({ error: z.object({ code: z.literal('GOAL_NOT_FOUND') }) }).safeParse(await unknown.json()).success, 'unknown goal is rejected normally')
  checks.readsAreInertAndUnknownGoal404 = true
  const greeting = await fetch(base() + '/api/sessions/' + sessionId + '/messages', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: crypto.randomUUID(), text: '准备真实控制验收。' }) })
  assert(greeting.ok, 'one controlled greeting makes the Session nonblank')
  await until(async () => (await readSession(sessionId)).activity.kind === 'idle', 'greeting settles')
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  let page = await openPage(sessionId)
  await openGoal(page)
  assert((await page.locator('[data-goal-empty]').innerText()).includes('本会话没有持续目标'), 'real-shell empty state')
  await shoot(page, '01-real-empty'); await closeGoal(page)

  const editor = page.locator('[data-composer-input][contenteditable="true"]').last()
  await editor.fill(requestText); await editor.press('Enter')
  await until(async () => { const value = await goal(sessionId); return value.goal?.roundsUsed === 1 && value.driver?.pendingRunId !== null && value.driver?.armed === true }, 'create tool arms first real continuation')
  const created = await snapshot('createdAndContinuing', sessionId)
  assert(created.goal?.sourceRequest === requestText, 'sourceRequest comes from the explicit conversation request')
  assert(logs().filter(item => item.kind === 'tool-request' && item.name === 'create_goal').length === 1, 'Provider actually requests create_goal exactly once')
  assert((await readSession(sessionId)).approvals.length === 0, 'goal tools are correctly approval-free')
  await openGoal(page); await chip(page, 'active'); await page.locator('[data-goal-objective]').waitFor()
  assert(await page.getByText('继续目标', { exact: true }).count() === 1, 'actual automated user bubble displays the host label')
  assert(!(await page.locator('body').innerText()).includes('You are continuing a persistent goal'), 'internal continuation instructions are absent from the rendered chat')
  checks.automationShowsLabelInsteadOfInternalPrompt = true
  await shoot(page, '02-real-continuing'); checks.toolCreationAndAutomaticContinuation = true
  await closeGoal(page); await shoot(page, '02b-real-continuation-chat'); await openGoal(page)

  await page.locator('[data-goal-action="pause"]').click()
  await until(async () => { const value = await goal(sessionId); return value.goal?.status === 'paused' && value.driver?.armed === false && (await readSession(sessionId)).activity.kind === 'idle' }, 'UI pause cancels continuation')
  await chip(page, 'paused'); await snapshot('paused', sessionId)
  assert(logs().some(item => item.kind === 'aborted'), 'pause reaches the Provider AbortSignal')
  await shoot(page, '03-real-paused'); checks.pauseCancelsRealRun = true
  await page.locator('[data-goal-action="resume"]').click()
  await until(async () => (await goal(sessionId)).goal?.roundsUsed === 2 && logs().filter(item => item.kind === 'held').length === 2, 'UI resume dispatches a second continuation')
  await closeGoal(page); await openGoal(page)
  await page.locator('[data-goal-action="budget"]').click(); await page.locator('[data-goal-budget-input]').fill('9')
  await page.locator('[data-goal-budget-save]').click()
  await until(async () => (await goal(sessionId)).goal?.maxRounds === 9, 'UI budget persists in the actual store')
  await snapshot('resumedWithBudget', sessionId); await shoot(page, '04-real-budget'); checks.resumeAndBudgetPersist = true
  await page.locator('[data-goal-action="stop"]').click()
  await until(async () => { const value = await goal(sessionId); return value.goal?.status === 'paused' && value.driver?.armed === false && value.driver.lastAction === 'stopped' && (await readSession(sessionId)).activity.kind === 'idle' }, 'UI stop drains and disarms')
  const callsAfterStop = logs().filter(item => item.kind === 'request').length
  await delay(350)
  assert(logs().filter(item => item.kind === 'request').length === callsAfterStop, 'stop is followed by no late model round')
  await snapshot('stopped', sessionId); checks.stopPreventsLateContinuation = true
  await page.reload({ waitUntil: 'load' }); await openSession(page, sessionId); await openGoal(page); await chip(page, 'paused')
  assert((await page.locator('[data-helm-goal-dialog] [data-goal-rounds]').innerText()).includes('2 / 9'), 'refresh reads the real saved budget and round count')
  await shoot(page, '05-real-reloaded'); checks.refreshReadsPersistence = true

  await page.locator('[data-goal-action="resume"]').click()
  await until(async () => (await goal(sessionId)).goal?.roundsUsed === 3 && logs().filter(item => item.kind === 'held').length === 3, 'third continuation runs before restart')
  await snapshot('beforeRestart', sessionId)
  await context?.tracing.stop({ path: join(outDir, 'before-restart-trace.zip') }); await context?.close(); context = undefined
  await stop(host); host = undefined
  host = await start('complete')
  assert(host.child.pid !== firstPid, 'service restart is an actual different process')
  const restored = await snapshot('restartedDisarmed', sessionId)
  assert(restored.goal?.status === 'active' && restored.goal.maxRounds === 9 && restored.goal.roundsUsed === 3 && restored.driver?.armed === false, 'SQLite active goal survives actual restart but is disarmed')
  page = await openPage(sessionId); await openGoal(page); await chip(page, 'unarmed')
  assert(await page.getByText('继续目标', { exact: true }).count() === 3, 'all three saved automated turns restore their short display after process restart')
  await shoot(page, '06-real-restarted-disarmed')
  await page.reload({ waitUntil: 'load' }); await openSession(page, sessionId); await openGoal(page); await chip(page, 'unarmed')
  assert(logs().every(item => item.phase !== 'complete' || item.kind !== 'request'), 'restart reads and reload never implicitly call the Provider')
  checks.actualRestartIsDisarmedUntilExplicitResume = true
  await page.locator('[data-goal-action="resume"]').click()
  await until(async () => { const value = await goal(sessionId); return value.goal?.status === 'complete' && value.driver?.armed === false && (await readSession(sessionId)).activity.kind === 'idle' }, 'explicit resumed round completes with actual update_goal evidence')
  await closeGoal(page); await openGoal(page); await chip(page, 'complete')
  const completed = await snapshot('completed', sessionId)
  assert(completed.goal?.evidence.some(item => item.kind === 'ui-runtime-sqlite') === true, 'actual completion evidence is persisted')
  assert((await page.locator('[data-goal-completion-summary]').innerText()).includes('真实目标控制验收完成'), 'UI renders actual completion summary')
  assert((await page.locator('[data-helm-goal-dialog]').innerText()).includes('ui-runtime-sqlite'), 'UI renders actual evidence')
  assert(await page.locator('[data-goal-action]').count() === 0, 'completed goal has no further run controls')
  const finalSession = await readSession(sessionId)
  const automated = finalSession.messages.filter(message => message.origin?.kind === 'automation')
  assert(automated.length === 4 && automated.every(message => message.origin?.label === '继续目标' && message.content.includes('You are continuing a persistent goal')), 'SQLite retains all four original prompts and their trusted origin')
  const modelContinuations = z.array(z.object({ userContent: z.string() })).parse(logs().filter(item => item.kind === 'request' && item.continuation === true))
  assert(modelContinuations.length === 4 && modelContinuations.every(item => item.userContent.includes('Goal revision:')), 'actual Provider requests retain original revision instructions')
  assert(!(await page.locator('body').innerText()).includes('Goal revision:'), 'rendered chat contains no raw internal revision instructions')
  checks.originPersistsWhileProviderKeepsOriginalInstructions = true
  const toolNames = finalSession.messages.flatMap(message => message.toolCalls?.map(call => call.name) ?? [])
  assert(['create_goal', 'get_goal', 'update_goal'].every(name => toolNames.includes(name)), 'persisted history includes all actual goal tool calls')
  await shoot(page, '07-real-complete'); checks.evidencedToolCompletionRenders = true
  assert(pageErrors.length === 0 && consoleErrors.length === 0, 'real shell has no page or console errors')
  assert(externalRequests.size === 0, 'all browser resource requests stay in the isolated application')
  checks.cleanConsoleAndLocalResources = true
} catch (error) {
  failure = error
  const page = context?.pages()[0]
  if (page !== undefined) await shoot(page, 'failure').catch(() => {})
} finally {
  await context?.tracing.stop({ path: join(outDir, 'final-trace.zip') }).catch(() => {})
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (host !== undefined) await stop(host).catch(error => { failure ??= error })
  const sourceFiles = ['goal-real-backend.ts', 'goal-real-host.ts'].map(file => ({ file: 'apps/web/tests/' + file,
    sha256: createHash('sha256').update(readFileSync(join(webRoot, 'tests', file))).digest('hex') }))
  const evidence = { startedAt, checkedAt: new Date().toISOString(), sourceCommit, sourceFiles,
    mode: 'real DSH + Service + Runtime + SQLite + GoalDriver; controlled Provider only; actual process restart; zero direct goal-store mutation',
    passed: failure === undefined, checks, controls, snapshots, providerCalls: logs(), screenshots,
    consoleErrors, pageErrors, externalRequests: [...externalRequests], failure: failure instanceof Error ? failure.stack : failure === undefined ? null : String(failure),
    scope: { noRealProductApi: true, noRootEnv: true, noUser4317: true, approvals: 'goal tools require no approval; unrelated approval UI is outside this scenario' } }
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 })
  rmSync(tempRoot, { recursive: true, force: true })
  console.log(JSON.stringify({ passed: evidence.passed, checks, evidence: evidencePath, failure: evidence.failure }, null, 2))
}
if (failure !== undefined) throw failure
