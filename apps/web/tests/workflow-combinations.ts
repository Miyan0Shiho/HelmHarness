/// <reference lib="es2023.array" />
/** Full application acceptance. Only the model and Search/Fetch HTTP peer are controlled. */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { z } from 'zod'
import type { Provider, ProviderEvent, ProviderRequest, ToolCall, ToolMessage } from '../../../packages/runtime/src/index.ts'
import { createApplication } from '../../server/src/application.ts'
import { createDshBackend } from '../../server/src/dsh/index.ts'
import { openHarnessStore } from '../../server/src/storage/index.ts'
import { GoalStore } from '../../server/src/goals/store.ts'
import { goalViewSchema } from '../src/goals/api.ts'

const webRoot = join(import.meta.dirname, '..')
const root = join(webRoot, '..', '..')
const startedAt = new Date().toISOString()
const outDir = join(webRoot, 'test-results', 'workflow-combinations', startedAt.replace(/[:.]/gu, '-'))
mkdirSync(outDir, { recursive: true })
const temporary = mkdtempSync(join(tmpdir(), 'helm-workflow-'))
const workspace = join(temporary, 'workspace')
const dataDir = join(temporary, 'data')
const secret = 'local-workflow-' + randomUUID()
const checks: Record<string, boolean> = {}
const snapshots: Record<string, unknown> = {}
const screenshots: string[] = []
const requests: object[] = []
const protocol: { path: string; body: unknown; authorized: boolean; closedEarly?: boolean }[] = []
const uiActions: { kind: string; tool?: string; at: number }[] = []
const errors: string[] = []
const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
let app: Awaited<ReturnType<typeof createApplication>> | undefined
let browser: Browser | undefined
let context: BrowserContext | undefined
let page: Page | undefined
let failure: unknown
let origin = ''
let fixtureOrigin = ''
let goalTaskId = ''
let goalPid = 0
let codeTaskId = ''
let calls = 0
let heldRounds = 0
let summaries = 0
let providerFailure: string | undefined
let activeSkillSeenAfterSummary = false
const codeRequest = '请按项目规则和 code-check 技能修改问候代码，用跨文件定义确认位置，精确编辑并运行后台检查，最后回读检查结果。'
const goalRequest = '请创建持续目标：运行真实后台任务，在暂停与压缩后继续检查同一个任务，等我明确停止。'
const researchRequest = '请搜索本地资料，抓取来源，操作动态网页，再保存带来源引用的研究资料；如实记录抓取失败。'
const cancelRequest = '请抓取慢速来源，我会取消这次请求。'
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error('WORKFLOW ASSERT: ' + message)
}
function write(path: string, content: string): void { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content) }
function hash(content: string | Buffer): string { return createHash('sha256').update(content).digest('hex') }
function record(value: object): void { appendFileSync(join(outDir, 'provider.jsonl'), JSON.stringify(value) + '\n', { mode: 0o600 }) }
async function until(predicate: () => boolean | Promise<boolean>, name: string, timeout = 25_000): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (await predicate()) return; await delay(40) }
  throw new Error('Timed out: ' + name)
}
async function* answer(content: string, toolCalls: readonly ToolCall[] = []): AsyncIterable<ProviderEvent> {
  if (content) yield { type: 'content', delta: content }
  yield { type: 'turn', usage: null, message: { role: 'assistant', content, reasoning: '', toolCalls,
    finishReason: toolCalls.length ? 'tool_calls' : 'stop' } }
}
type ToolStep = { kind: 'tool'; name: string; input: () => object; verify?: (result: ToolMessage, request: ProviderRequest) => void; allowError?: boolean }
type Step = ToolStep | { kind: 'final'; content: string } | { kind: 'hold' }
let steps: Step[] = []
let previous: ToolStep | undefined
function tool(name: string, input: Readonly<Record<string, unknown>> | (() => object), verify?: ToolStep['verify'], allowError = false): ToolStep {
  return { kind: 'tool', name, input: typeof input === 'function' ? input : () => input, verify, allowError }
}
function final(content: string): Step { return { kind: 'final', content } }
function parseTask(content: string): { id: string; pid: number } {
  const match = /task (task_[a-f0-9-]+) \[\w+\] pid=(\d+)/u.exec(content)
  assert(match?.[1] && match[2], 'actual task_start returns task handle and pid: ' + content)
  return { id: match[1], pid: Number(match[2]) }
}
function activeRules(request: ProviderRequest): void {
  assert(request.instructions.includes('WORKFLOW_PROJECT_RULE'), 'real AGENTS.md is injected')
  assert(request.instructions.includes('WORKFLOW_SKILL_BODY'), 'activated project Skill stays injected')
}
const provider: Provider = {
  id: 'controlled-workflow-combinations',
  async *stream(request, { signal }) {
    try {
    assert(++calls <= 64, 'bounded controlled Provider step count')
    const last = request.messages.at(-1)
    const summary = request.instructions.includes('You maintain a compact, factual summary')
    const entry = { call: calls, at: Date.now(), summary, instructionSha256: hash(request.instructions),
      projectRules: request.instructions.includes('WORKFLOW_PROJECT_RULE'), skillBody: request.instructions.includes('WORKFLOW_SKILL_BODY'),
      role: last?.role, lastContent: last?.content, tools: request.tools.map(value => value.name) }
    requests.push(entry); record(entry)
    if (summary) {
      summaries++
      assert(last?.role === 'user' && last.content.includes('TOOL RESULT'), 'actual compaction summarizes actual closed history')
      yield* answer('Code was checked with real LSP/edit/patch/background tools. code-check remains active. '
        + 'Persistent goal is paused; existing live task ' + goalTaskId + ' pid=' + String(goalPid) + ' must be inspected after explicit resume. Do not spawn a replacement.')
      return
    }
    if (previous !== undefined) {
      assert(last?.role === 'tool', 'actual tool result returns to Provider for ' + previous.name)
      assert(previous.allowError || !last.isError, previous.name + ' failed: ' + last.content)
      previous.verify?.(last, request)
      previous = undefined
    }
    if (last?.role === 'user') {
      assert(steps.length === 0, 'a new request cannot skip unfinished controlled steps')
      if (last.content === codeRequest) {
        assert(request.instructions.includes('WORKFLOW_PROJECT_RULE'), 'AGENTS discovered before tool calls')
        assert(request.instructions.includes('code-check (project)'), 'project Skill catalog discovered')
        assert(!request.instructions.includes('WORKFLOW_SKILL_BODY'), 'Skill body is initially lazy')
        assert(!request.instructions.includes('WORKFLOW_RESOURCE_BODY'), 'Skill resources are initially lazy')
        checks.rulesAndCatalogBeforeActivation = true
        steps = [
          tool('skill', { name: 'code-check' }, (result, next) => {
            activeRules(next); assert(!result.content.includes('WORKFLOW_SKILL_BODY'), 'activation receipt avoids duplicating Skill body')
            assert(result.content.includes('references/check.md'), 'resource catalog is returned'); checks.skillBodyLoadedProgressively = true
          }),
          tool('skill', { name: 'code-check', resource: 'references/check.md' }, result => {
            assert(result.content.includes('WORKFLOW_RESOURCE_BODY'), 'actual resource is loaded on demand'); checks.skillResourceLoadedProgressively = true
          }),
          tool('lsp_definition', { path: 'main.ts', line: 1, character: 14 }, result => {
            assert(result.content.includes('types.ts') && result.content.includes('export function greet'), 'real TS LSP resolves across files')
            checks.realCrossFileDefinition = true
          }),
          tool('edit', { path: 'types.ts', oldText: 'Hello ', newText: 'Helm ' }),
          tool('apply_patch', { patch: "diff --git a/main.ts b/main.ts\n--- a/main.ts\n+++ b/main.ts\n@@ -1,2 +1,2 @@\n import { greet } from './types.ts';\n-console.log(greet('World'));\n+console.log(greet('Agent'));\n" }),
          tool('task_start', { command: 'node check.cjs', name: 'code verification', timeoutMs: 15_000 }, result => { codeTaskId = parseTask(result.content).id }),
          tool('task_wait', () => ({ taskId: codeTaskId, timeoutMs: 10_000 }), result => {
            assert(result.content.includes('[completed]') && result.content.includes('exit code: 0'), 'real background check exits successfully')
          }),
          tool('task_read', () => ({ taskId: codeTaskId }), result => {
            assert(result.content.includes('CODE_CHECK_OK Helm Agent'), 'complete process output can be read back'); checks.backgroundOutputReadback = true
          }),
          tool('read_file', { path: 'verification.txt' }, result => {
            assert(result.content.includes('CODE_CHECK_OK Helm Agent'), 'actual filesystem result can be read back'); checks.codeArtifactReadback = true
          }), final('代码组合验收完成：定义、精确编辑、补丁和真实后台检查结果均已回读。'),
        ]
      } else if (last.content === goalRequest) {
        activeRules(request)
        steps = [tool('create_goal', { objective: '在暂停与压缩后检查同一个真实后台任务，等待明确停止。', userRequest: goalRequest, maxRounds: 6 }),
          tool('task_start', { command: 'node ongoing.cjs', name: 'goal persistent background', timeoutMs: 120_000 }, result => {
            const task = parseTask(result.content); goalTaskId = task.id; goalPid = task.pid
          }), final('目标与真实后台任务已经创建，接下来自动续行。')]
      } else if (last.content.includes('persistent goal')) {
        activeRules(request)
        if (summaries > 0) {
          assert(request.messages.some(message => message.content?.includes(goalTaskId)), 'post-compaction Provider projection retains the existing task handle')
          activeSkillSeenAfterSummary = true
        }
        steps = [tool('task_list', {}, result => {
          assert(result.content.includes(goalTaskId) && result.content.includes('pid=' + String(goalPid)), 'continuation sees the same live process')
          assert(result.content.includes('[running]'), 'background task is alive across pause/compaction')
        }), tool('task_wait', () => ({ taskId: goalTaskId, timeoutMs: 500 })), tool('task_read', () => ({ taskId: goalTaskId }), result => {
          assert(result.content.includes('GOAL_BACKGROUND_READY') && result.content.includes('tick'), 'continuation reads real background output')
        }), { kind: 'hold' }]
      } else if (last.content === '停止后的清理：读取并停止原后台任务。') {
        activeRules(request)
        steps = [tool('task_read', () => ({ taskId: goalTaskId }), result => {
          assert(result.content.includes('[running]') && result.content.includes('pid=' + String(goalPid)), 'goal stop preserves the existing background task until explicit cleanup')
        }), tool('task_stop', () => ({ taskId: goalTaskId })),
          tool('task_read', () => ({ taskId: goalTaskId }), result => {
            assert(!result.content.includes('[running]'), 'explicit task_stop terminates original process'); checks.explicitBackgroundCleanup = true
          }), final('原后台任务已停止，持续目标保持停止状态。')]
      } else if (last.content === researchRequest) {
        steps = [tool('web_search', { query: 'local workflow source', count: 1 }, result => {
          assert(result.content.includes(fixtureOrigin + '/article'), 'search returns a traceable real local source URL')
        }), tool('web_fetch', { url: fixtureOrigin + '/article' }, result => {
          assert(result.content.includes('Static source evidence') && result.content.includes(fixtureOrigin + '/dynamic'), 'fetch returns static content and dynamic link')
        }), tool('browser_navigate', { url: fixtureOrigin + '/dynamic' }), tool('browser_click', { selector: '#reveal' }),
          tool('browser_wait', { selector: '[data-loaded="true"]', timeoutMs: 5000 }), tool('browser_observe', {}, result => {
            assert(result.content.includes('DYNAMIC_EVIDENCE_42'), 'actual Chrome DOM contains content loaded after click and fetch')
            checks.searchFetchToDynamicChrome = true
          }), tool('web_fetch', { url: fixtureOrigin + '/missing' }, result => {
            assert(result.isError && result.content.includes('HTTP 404'), 'actual HTTP fetch failure is recognizable')
            assert(!result.content.includes(secret), 'upstream error credential is redacted'); checks.fetchFailureAndCredentialRedaction = true
          }, true), tool('write_file', { path: 'research.md', content: '# Local research\n\nStatic source evidence is confirmed in [article]('
            + fixtureOrigin + '/article). The interactive [dynamic page](' + fixtureOrigin
            + '/dynamic) yielded DYNAMIC_EVIDENCE_42 after the reveal action.\n\nThe missing source returned HTTP 404 and is excluded.\n' }),
          tool('read_file', { path: 'research.md' }, result => {
            assert(result.content.includes(fixtureOrigin + '/article') && result.content.includes('DYNAMIC_EVIDENCE_42'), 'saved research includes source citations and observed dynamic evidence')
            checks.citedResearchArtifactReadback = true
          }), final('研究组合验收完成，带来源引用的资料已经保存，并记录抓取失败。')]
      } else if (last.content === cancelRequest) {
        steps = [tool('web_fetch', { url: fixtureOrigin + '/slow' }), final('Slow fetch finished unexpectedly.')]
      } else yield* answer('受控组合验收已就绪。')
    }
    const step = steps.shift()
    if (step === undefined) return
    if (step.kind === 'final') { yield* answer(step.content); return }
    if (step.kind === 'tool') {
      previous = step
      yield* answer('', [{ id: 'workflow-' + String(calls) + '-' + step.name, name: step.name, argumentsJson: JSON.stringify(step.input()) }])
      return
    }
    heldRounds++
    record({ kind: 'held', round: heldRounds, taskId: goalTaskId, pid: goalPid })
    yield { type: 'content', delta: '已读取原后台任务，等待明确暂停或停止。' }
    await new Promise<never>((_resolve, reject) => {
      const abort = (): void => { record({ kind: 'held-aborted', round: heldRounds }); const error = new Error('Controlled hold cancelled.'); error.name = 'AbortError'; reject(error) }
      if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true })
    })
    } catch (error) {
      if (!(signal.aborted && error instanceof Error && error.name === 'AbortError')) {
        providerFailure = error instanceof Error ? error.message : String(error)
        record({ kind: 'provider-failure', message: providerFailure })
      }
      throw error
    }
  },
}

mkdirSync(workspace, { recursive: true })
execFileSync('git', ['init', '--quiet', workspace])
write(join(workspace, 'AGENTS.md'), 'WORKFLOW_PROJECT_RULE: preserve source evidence and inspect the actual result.\n')
write(join(workspace, '.agents', 'skills', 'code-check', 'SKILL.md'), '---\nname: code-check\ndescription: Verify source edits and real process output.\n---\nWORKFLOW_SKILL_BODY: use semantic navigation, inspect edits, then run a real check.\n')
write(join(workspace, '.agents', 'skills', 'code-check', 'references', 'check.md'), 'WORKFLOW_RESOURCE_BODY: the verified output must match the edited sources.\n')
write(join(workspace, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, allowImportingTsExtensions: true, noEmit: true } }))
write(join(workspace, 'types.ts'), 'export function greet(name: string) { return "Hello " + name; }\n')
write(join(workspace, 'main.ts'), "import { greet } from './types.ts';\nconsole.log(greet('World'));\n")
write(join(workspace, 'check.cjs'), "const {execFileSync}=require('node:child_process');const fs=require('node:fs');fs.writeFileSync('process-started.txt',String(process.pid));const output=execFileSync(process.execPath,['main.ts'],{encoding:'utf8'}).trim();if(output!=='Helm Agent')throw new Error(output);setTimeout(()=>{const text='CODE_CHECK_OK '+output;fs.writeFileSync('verification.txt',text);console.log(text)},300);\n")
write(join(workspace, 'ongoing.cjs'), "const fs=require('node:fs');fs.writeFileSync('goal-process-started.txt',String(process.pid));console.log('GOAL_BACKGROUND_READY');let n=0;setInterval(()=>{console.log('tick '+(++n));fs.writeFileSync('goal-ticks.txt',String(n))},100);\n")

const fixture = createServer((request, response) => {
  const chunks: Buffer[] = []
  request.on('data', (chunk: Buffer) => chunks.push(chunk))
  request.on('end', () => {
    const path = request.url ?? ''
    const body: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
    const event = { path, body, authorized: request.headers.authorization === 'Bearer ' + secret, closedEarly: false }
    protocol.push(event)
    if (path === '/v1/tools/search') {
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ results: [{ title: 'Local primary source', url: fixtureOrigin + '/article', snippet: 'Static source evidence' }] })); return
    }
    if (path === '/v1/tools/fetch') {
      const target = z.object({ url: z.string().url() }).parse(body).url
      if (target.endsWith('/slow')) { response.on('close', () => { event.closedEarly = !response.writableEnded }); return }
      if (target.endsWith('/missing')) { response.writeHead(404, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'missing source credential=' + secret } })); return }
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ title: 'Local source', content: 'Static source evidence. [Interactive evidence](' + fixtureOrigin + '/dynamic).' })); return
    }
    if (path === '/dynamic') {
      response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><html><head><title>Local dynamic evidence</title></head><body><h1>Research evidence</h1><button id="reveal">Reveal evidence</button><div id="result"></div><script>document.querySelector("#reveal").onclick=async()=>{const value=await fetch("/detail").then(r=>r.text());const target=document.querySelector("#result");target.textContent=value;target.dataset.loaded="true"}</script></body></html>'); return
    }
    if (path === '/detail') { response.writeHead(200, { 'content-type': 'text/plain' }); response.end('DYNAMIC_EVIDENCE_42'); return }
    response.writeHead(path === '/favicon.ico' ? 204 : 404); response.end()
  })
})

const viewSchema = z.object({ activity: z.object({ kind: z.string() }).passthrough(), checkpoint: z.unknown().nullable(),
  approvals: z.array(z.object({ approvalId: z.string(), toolName: z.string(), input: z.unknown() }).passthrough()),
  messages: z.array(z.object({ role: z.string(), content: z.string(), toolCallId: z.string().optional(), isError: z.boolean().optional() }).passthrough()) }).passthrough()
async function get(path: string): Promise<unknown> { const response = await fetch(origin + path); assert(response.ok, path + ' returns success'); return response.json() }
async function post(path: string, body: object): Promise<unknown> {
  const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert(response.ok, path + ' returns success: ' + String(response.status)); return response.json()
}
async function view(id: string) { return viewSchema.parse(await get('/api/sessions/' + id)) }
async function goal(id: string) { return goalViewSchema.parse(await get('/api/sessions/' + id + '/goal')) }
async function shoot(name: string): Promise<void> {
  assert(page !== undefined, 'page exists')
  await page.evaluate(async () => {
    const finite = document.getAnimations().filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
    await Promise.all(finite.map(animation => animation.finished.catch(() => {})))
  })
  const path = join(outDir, name + '.png'); await page.screenshot({ path, fullPage: true }); screenshots.push(path)
}
async function idle(id: string): Promise<void> {
  assert(page !== undefined, 'page exists')
  await until(async () => (await view(id)).activity.kind === 'idle', 'final run settles')
  await page.locator('[data-helm-stop]').waitFor({ state: 'detached' })
}
async function openSession(id: string): Promise<void> {
  assert(page !== undefined, 'page exists')
  await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 25_000 })
  await page.locator('[data-row-key="session:' + id + '"]').click()
  await page.locator('[data-helm-goal-entry][data-goal-session="' + id + '"]').waitFor()
}
async function send(text: string): Promise<void> {
  assert(page !== undefined, 'page exists'); const editor = page.locator('[data-composer-input][contenteditable="true"]').last()
  await editor.fill(text); await editor.press('Enter')
}
const beforeChecks: Record<string, () => void> = {
  edit() { assert(readFileSync(join(workspace, 'types.ts'), 'utf8').includes('Hello '), 'before approval edit has no side effect') },
  apply_patch() { assert(readFileSync(join(workspace, 'main.ts'), 'utf8').includes("greet('World')"), 'before approval patch has no side effect') },
  task_start() {
    const marker = goalTaskId === '' && codeTaskId !== '' ? 'goal-process-started.txt' : 'process-started.txt'
    assert(!existsSync(join(workspace, marker)), 'before approval task_start has no process side effect')
  },
  web_search() { assert(!protocol.some(event => event.path === '/v1/tools/search'), 'before approval search sends no HTTP request') },
  browser_navigate() { assert(!protocol.some(event => event.path === '/dynamic'), 'before approval browser navigation sends no page request') },
  write_file() { assert(!existsSync(join(workspace, 'research.md')), 'before approval research write creates no artifact') },
}
async function drain(id: string, finish: () => Promise<boolean>, timeout = 60_000): Promise<void> {
  assert(page !== undefined, 'page exists')
  const deadline = Date.now() + timeout
  const approved = new Set<string>()
  while (Date.now() < deadline) {
    assert(providerFailure === undefined, 'controlled Provider: ' + String(providerFailure))
    if (await finish()) return
    const current = await view(id)
    for (const approval of current.approvals) {
      if (approved.has(approval.approvalId)) continue
      beforeChecks[approval.toolName]?.()
      await page.locator('[data-approval-key]').waitFor({ timeout: 20_000 })
      await page.locator('[data-helm-approval-detail]').filter({ hasText: approval.toolName }).waitFor({ timeout: 20_000 })
      assert((await page.locator('[data-helm-approval-detail]').innerText()).includes(approval.toolName), 'real DSH approval names pending tool')
      uiActions.push({ kind: 'allow-once', tool: approval.toolName, at: Date.now() })
      await shoot('approval-' + approval.toolName + '-' + String(uiActions.length))
      await page.getByRole('button', { name: '允许一次', exact: true }).click()
      approved.add(approval.approvalId)
      await until(async () => (await view(id)).approvals.every(value => value.approvalId !== approval.approvalId), 'DSH approval reaches Runtime')
    }
    await delay(40)
  }
  const current = await view(id); snapshots.failureSession = current
  throw new Error('Timed out draining real DSH workflow; activity=' + current.activity.kind + '; lastSeq=' + String(current.lastSeq))
}

try {
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve))
  const address = fixture.address(); assert(address !== null && typeof address !== 'string', 'fixture listens on an isolated TCP port')
  fixtureOrigin = 'http://127.0.0.1:' + String(address.port)
  app = await createApplication({ dataDir, workspace, webRoot, environment: { HELMHARNESS_API_KEY: secret, HELMHARNESS_BASE_URL: fixtureOrigin },
    providerFactory: () => provider, backendFactory: service => createDshBackend(service, { approvalTransport: 'waterfall' }) })
  origin = await app.listen(0)
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  context = await browser.newContext({ viewport: { width: 1360, height: 960 }, locale: 'zh-CN' })
  await context.tracing.start({ screenshots: true, snapshots: true })
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    assert(url.origin === origin, 'DSH resources remain local: ' + url.origin)
    await route.continue()
  })
  page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await page.goto(origin, { waitUntil: 'load' })
  const { sessionId: codeId } = z.object({ sessionId: z.string() }).parse(await post('/api/sessions', { cwd: workspace, title: '代码与持续目标 · 组合验收' }))
  await post('/api/sessions/' + codeId + '/messages', { requestId: randomUUID(), text: '准备组合验收。' })
  await until(async () => (await view(codeId)).activity.kind === 'idle', 'session greeting')
  await openSession(codeId); await send(codeRequest)
  await drain(codeId, async () => (await view(codeId)).messages.some(value => value.content.startsWith('代码组合验收完成')))
  await idle(codeId)
  snapshots.code = await view(codeId)
  checks.approvalPreventsCodeAndProcessSideEffects = true
  await shoot('01-code-complete')

  await send(goalRequest)
  await drain(codeId, async () => heldRounds === 1)
  assert(goalTaskId !== '' && goalPid > 0, 'goal owns a real background task')
  const createdGoal = await goal(codeId)
  assert(createdGoal.goal?.sourceRequest === goalRequest && createdGoal.goal.roundsUsed === 1, 'real create_goal and actual automatic continuation')
  snapshots.goalContinuing = createdGoal
  await page.locator('[data-helm-goal-entry]').click()
  await page.locator('[data-goal-action="pause"]').click()
  uiActions.push({ kind: 'pause', at: Date.now() })
  await until(async () => (await goal(codeId)).goal?.status === 'paused' && (await view(codeId)).activity.kind === 'idle', 'pause drains the actual run')
  const pausedCalls = calls
  await delay(300); assert(calls === pausedCalls, 'paused goal makes no hidden Provider restart')
  process.kill(goalPid, 0)
  const ticksBefore = Number(readFileSync(join(workspace, 'goal-ticks.txt'), 'utf8'))
  await shoot('02-paused-with-background')
  await page.locator('[data-goal-close]').click()
  await page.locator('[data-helm-compact]').click()
  uiActions.push({ kind: 'compact', at: Date.now() })
  await until(async () => summaries === 1 && (await view(codeId)).activity.kind === 'idle', 'manual compaction finishes through real UI')
  const compacted = await view(codeId)
  assert(compacted.checkpoint !== null, 'actual Runtime checkpoint is persisted')
  assert(Number(readFileSync(join(workspace, 'goal-ticks.txt'), 'utf8')) > ticksBefore, 'same background command continues during compaction')
  process.kill(goalPid, 0)
  snapshots.afterCompaction = compacted
  checks.goalBackgroundSurvivesPauseAndRealCompaction = true
  await shoot('03-compaction-complete')
  await page.locator('[data-helm-goal-entry]').click()
  await page.locator('[data-goal-action="resume"]').click()
  uiActions.push({ kind: 'resume', at: Date.now() })
  await drain(codeId, async () => heldRounds === 2)
  assert(activeSkillSeenAfterSummary, 'same active Skill and effective AGENTS reach resumed post-compaction Provider')
  const resumed = await goal(codeId)
  assert(resumed.goal?.roundsUsed === 2 && resumed.driver?.armed === true, 'explicit resume runs exactly one next goal round')
  snapshots.goalResumed = resumed
  checks.goalResumesSameTaskAndActiveSkillAfterCompaction = true
  await page.locator('[data-goal-close]').click(); await page.locator('[data-helm-goal-entry]').click()
  await page.locator('[data-goal-action="stop"]').click()
  uiActions.push({ kind: 'stop', at: Date.now() })
  await until(async () => (await goal(codeId)).driver?.lastAction === 'stopped' && (await view(codeId)).activity.kind === 'idle', 'goal stop drains and disarms')
  const stoppedCalls = calls
  await delay(350); assert(calls === stoppedCalls, 'stop cannot silently restart a new goal round')
  snapshots.goalStopped = await goal(codeId)
  await shoot('04-stopped-goal')
  checks.goalStopHasNoHiddenRestart = true
  await page.locator('[data-goal-close]').click()
  await send('停止后的清理：读取并停止原后台任务。')
  await drain(codeId, async () => (await view(codeId)).messages.some(value => value.content.startsWith('原后台任务已停止')))
  await idle(codeId)
  assert((await goal(codeId)).driver?.armed === false, 'ordinary cleanup message does not rearm stopped goal')

  const { sessionId: researchId } = z.object({ sessionId: z.string() }).parse(await post('/api/sessions', { cwd: workspace, title: '研究资料 · 组合验收' }))
  await post('/api/sessions/' + researchId + '/messages', { requestId: randomUUID(), text: '准备研究验收。' })
  await until(async () => (await view(researchId)).activity.kind === 'idle', 'research greeting')
  await openSession(researchId); await send(researchRequest)
  await drain(researchId, async () => (await view(researchId)).messages.some(value => value.content.startsWith('研究组合验收完成')), 90_000)
  await idle(researchId)
  snapshots.research = await view(researchId)
  assert(protocol.some(value => value.path === '/dynamic') && protocol.some(value => value.path === '/detail'), 'dynamic page and script data actually reached local HTTP server')
  assert(protocol.filter(value => value.path.startsWith('/v1/tools/')).every(value => value.authorized), 'real web client sends its origin-bound fixture credential')
  checks.actualProtocolAndDynamicPageRequests = true
  await shoot('05-cited-research-complete')

  await send(cancelRequest)
  await drain(researchId, async () => protocol.some(value => value.path === '/v1/tools/fetch' && z.object({ url: z.string() }).safeParse(value.body).data?.url.endsWith('/slow') === true))
  await page.locator('[data-helm-stop]').click()
  uiActions.push({ kind: 'cancel-fetch', at: Date.now() })
  await until(async () => (await view(researchId)).activity.kind === 'idle', 'cancelled fetch run settles')
  await until(() => protocol.some(value => value.closedEarly), 'cancel closes actual pending local HTTP request')
  const cancelledCalls = calls
  await delay(300); assert(calls === cancelledCalls, 'cancelled tool does not trigger another Provider request')
  previous = undefined; steps = []
  snapshots.cancelledResearch = await view(researchId)
  const cancelled = viewSchema.parse(snapshots.cancelledResearch)
  assert(cancelled.messages.some(value => value.role === 'tool' && value.isError && /cancel/iu.test(value.content)), 'cancelled tool result is persisted and recognizable')
  checks.cancelReachesActualHttpAndPersistsError = true
  await shoot('06-fetch-cancelled')
  const eventCode = await app.service.events({ sessionId: codeId })
  const eventResearch = await app.service.events({ sessionId: researchId })
  for (const journal of [eventCode, eventResearch]) {
    for (const started of journal) {
      if (started.event.type !== 'tool.started' || started.event.approvalId === null) continue
      const id = started.event.approvalId
      const approval = journal.find(value => value.event.type === 'approval.resolved' && value.event.approvalId === id)
      assert(approval?.event.type === 'approval.resolved' && approval.event.decision === 'approved' && approval.seq < started.seq,
        'every side-effecting tool starts after its actual durable approval')
    }
  }
  checks.runtimeJournalApprovalsPrecedeSideEffects = true
  writeFileSync(join(outDir, 'runtime-events.json'), JSON.stringify({ code: eventCode, research: eventResearch }, null, 2) + '\n', { mode: 0o600 })
  for (const file of ['main.ts', 'types.ts', 'verification.txt', 'research.md']) writeFileSync(join(outDir, file), readFileSync(join(workspace, file)))
  await context.tracing.stop({ path: join(outDir, 'trace.zip') }); await context.close(); context = undefined
  await browser.close(); browser = undefined
  await app.close(); app = undefined
  const restored = await openHarnessStore({ dataDir })
  try {
    const code = await restored.store.loadSession(codeId)
    const research = await restored.store.loadSession(researchId)
    assert(code.checkpoint !== null, 'reopened SQLite retains actual checkpoint')
    assert(code.messages.some(value => value.role === 'tool' && value.content.includes('CODE_CHECK_OK')), 'SQLite retains real background check result')
    assert(research.messages.some(value => value.role === 'tool' && value.content.includes('DYNAMIC_EVIDENCE_42')), 'SQLite retains actual dynamic DOM evidence')
    snapshots.sqliteReopened = { code, research }
  } finally { restored.close() }
  const goals = GoalStore.open({ dataDir })
  try { const value = goals.getOpen(codeId); assert(value?.status === 'paused' && value.roundsUsed === 2, 'reopened goal SQLite retains stopped lifecycle and round count'); snapshots.sqliteGoal = value }
  finally { goals.close() }
  checks.sqliteArtifactsReopenedThroughPublicStores = true
  assert(errors.length === 0, 'real DSH frontend has no page/console errors: ' + errors.join(' | '))
  assert(!JSON.stringify({ requests, snapshots, protocol, uiActions }).includes(secret), 'credential absent from observable results, requests, and evidence')
  checks.noCredentialEchoAndCleanDshConsole = true
} catch (error) {
  failure = error
  await shoot('failure').catch(() => {})
} finally {
  await context?.tracing.stop({ path: join(outDir, 'failure-trace.zip') }).catch(() => {})
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  await app?.close().catch(error => { failure ??= error })
  fixture.closeAllConnections()
  await new Promise<void>(resolve => fixture.close(() => resolve()))
  const sourcePaths = ['apps/web/tests/workflow-combinations.ts', 'apps/server/src/application.ts', 'apps/server/src/service.ts',
    'apps/server/src/tools/local-tools.ts', 'apps/server/src/web/client.ts', 'apps/server/src/browser/tools.ts', 'packages/runtime/src/runtime.ts']
  const productionPaths = execFileSync('git', ['ls-files', 'apps/server/src', 'packages/runtime/src', 'apps/web/src', 'apps/web/shared', 'apps/web/server'],
    { cwd: root, encoding: 'utf8' }).trim().split('\n').filter(Boolean)
  const productionSources = productionPaths.map(file => ({ file, sha256: hash(readFileSync(join(root, file))) }))
  const evidence = { startedAt, checkedAt: new Date().toISOString(), sourceCommit,
    sourceFiles: sourcePaths.map(file => ({ file, sha256: hash(readFileSync(join(root, file))) })),
    productionSourceSha256: hash(JSON.stringify(productionSources)), productionSources,
    passed: failure === undefined, checks, snapshots, requests, protocol, uiActions, screenshots, errors,
    calls, heldRounds, summaries, goalTaskId, goalPid, origin, fixtureOrigin,
    boundary: 'Real createApplication + Service + Runtime + SQLite + DSH waterfall approvals + installed Chrome + TS language server + files/processes. Provider has at most 64 scripted calls; Search/Fetch peer is a local HTTP protocol fixture. No real product model, API account, external web search, root .env, user desktop, private setter, or direct SQLite mutation.',
    failure: failure instanceof Error ? failure.stack : failure === undefined ? null : String(failure) }
  writeFileSync(join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 })
  rmSync(temporary, { recursive: true, force: true })
  console.log(JSON.stringify({ passed: evidence.passed, checks, evidence: join(outDir, 'evidence.json'), failure: evidence.failure }, null, 2))
}
if (failure !== undefined) throw failure
