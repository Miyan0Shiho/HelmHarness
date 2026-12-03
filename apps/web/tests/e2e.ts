/**
 * Browser acceptance for the real DeepSeek Harness Web client against this
 * repository's local controlled fake backend.
 *
 * It starts the backend as a child process on an ephemeral port, drives Chrome
 * through Playwright, and asserts the rendered conversation, branding, origin
 * policy, and recorded HTTP/WebSocket wire traffic.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { Browser, BrowserContext, Page } from 'playwright'
import { WebSocket } from 'ws'
import { z } from 'zod'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..')
const outDir = join(webRoot, 'test-results', 'frontend-compat')
const hostLogPath = join(outDir, 'host.jsonl')
const tracePath = join(outDir, 'trace.zip')
const prompt = '你好，请演示至少三片流式回复。'
const failurePrompt = '触发失败路径'
const finalSentence = '最后正常终止。'

const hostInfoSchema = z.object({
  url: z.string().url(),
  port: z.number().int().positive(),
  pid: z.number().int().positive(),
  log: z.string().nullable(),
}).strict()

type HostInfo = z.infer<typeof hostInfoSchema>

const logEntrySchema = z.object({
  t: z.number(),
  kind: z.string(),
}).passthrough()

const rpcEntrySchema = logEntrySchema.extend({
  kind: z.literal('rpc'),
  method: z.string(),
  result: z.string(),
  args: z.unknown().optional(),
})

const streamOpenSchema = logEntrySchema.extend({
  kind: z.literal('stream-open'),
  endpoint: z.string(),
})

const pluginServeSchema = logEntrySchema.extend({
  kind: z.literal('plugin-serve'),
  path: z.string(),
})

const assistantFrameSchema = logEntrySchema.extend({
  kind: z.literal('assistant-frame'),
  frame: z.object({
    type: z.string(),
    revision: z.number(),
    index: z.number().optional(),
    chunk: z.object({ type: z.string() }).passthrough().optional(),
    outcome: z.object({ kind: z.string() }).passthrough().optional(),
  }).passthrough(),
})

const sessionEventSchema = logEntrySchema.extend({
  kind: z.literal('session-event'),
  eventType: z.string(),
  data: z.unknown(),
})

const assistantDataSchema = z.object({
  message: z.object({
    content: z.array(z.object({ text: z.string() }).passthrough()),
  }).passthrough(),
}).passthrough()

const promptRequestSchema = z.object({
  request: z.object({
    content: z.array(z.object({
      type: z.string(),
      text: z.string().optional(),
    }).passthrough()),
  }).passthrough(),
}).passthrough()

const promptArgsSchema = z.union([
  promptRequestSchema,
  z.object({ args: promptRequestSchema }).passthrough(),
])

const turnCompleteSchema = logEntrySchema.extend({
  kind: z.literal('turn-complete'),
  deltas: z.number(),
})

const httpEntrySchema = logEntrySchema.extend({
  kind: z.literal('http'),
  path: z.string(),
  status: z.number(),
})

const promptRejectedSchema = logEntrySchema.extend({
  kind: z.literal('prompt-rejected'),
})

function assert(condition: unknown, message: string): asserts condition {
  if (condition === false || condition === undefined || condition === null) {
    throw new Error('ASSERT FAILED: ' + message)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function startHost(): Promise<{ child: ReturnType<typeof spawn>; info: HostInfo; stderr: () => string }> {
  const child = spawn(process.execPath, ['server/host.ts'], {
    cwd: webRoot,
    env: { ...process.env, HELM_FAKE_PORT: '0', HELM_FAKE_LOG: hostLogPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  const deadline = Date.now() + 25_000
  while (!stdout.includes('HELM_FAKE_HOST_READY')) {
    if (Date.now() > deadline) {
      throw new Error('fake host did not become ready\nSTDOUT:\n' + stdout + '\nSTDERR:\n' + stderr)
    }
    if (child.exitCode !== null) {
      throw new Error('fake host exited early with code ' + String(child.exitCode) + '\nSTDERR:\n' + stderr)
    }
    await sleep(50)
  }
  const line = stdout.split('\n').find(candidate => candidate.includes('HELM_FAKE_HOST_READY'))
  assert(line !== undefined, 'ready line is present')
  const info = hostInfoSchema.parse(JSON.parse(line.slice(line.indexOf('{'))))
  assert(info.pid === child.pid, 'host reports its own pid')
  return { child, info, stderr: () => stderr }
}

async function stopHost(child: ReturnType<typeof spawn>): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode
  const exited = new Promise<number | null>((resolve) => { child.on('exit', code => { resolve(code) }) })
  child.kill('SIGTERM')
  return await exited
}

async function waitForComposer(page: Page): Promise<void> {
  await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 25_000 })
}

async function sendPrompt(page: Page, text: string): Promise<void> {
  const composer = page.locator('[data-composer-input][contenteditable="true"]').last()
  await composer.click()
  await composer.fill(text)
  await page.waitForTimeout(150)
  await composer.press('Enter')
}

async function conversationText(page: Page): Promise<string> {
  return await page.locator('[data-conversation-scroll]').innerText().catch(() => '')
}

function normalize(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  const startedAt = new Date().toISOString()
  const host = await startHost()
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  const badResponses: string[] = []
  const muxSent: string[] = []
  const muxReceived: string[] = []
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  let exitCode: number | null = null
  let failure: unknown

  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN' })
    await context.tracing.start({ screenshots: true, snapshots: true })
    const page = await context.newPage()
    page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()) })
    page.on('pageerror', (error) => { pageErrors.push(String(error)) })
    page.on('response', (response) => {
      if (response.status() >= 400) badResponses.push(String(response.status()) + ' ' + response.url())
    })
    page.on('websocket', (socket) => {
      if (!socket.url().endsWith('/api/remote.mux')) return
      socket.on('framesent', (frame) => { muxSent.push(String(frame.payload)) })
      socket.on('framereceived', (frame) => { muxReceived.push(String(frame.payload)) })
    })

    await page.goto(host.info.url + '/', { waitUntil: 'load', timeout: 30_000 })
    await waitForComposer(page)
    await page.evaluate(() => {
      const target = document.querySelector('[data-conversation-scroll]')
      if (target === null) return
      const states: string[] = []
      const record = (): void => {
        const text = target instanceof HTMLElement ? target.innerText : target.textContent ?? ''
        if (states.length === 0 || states[states.length - 1] !== text) states.push(text)
      }
      record()
      const observer = new MutationObserver(record)
      observer.observe(target, { subtree: true, childList: true, characterData: true })
      Reflect.set(window, '__harnessStates', states)
      Reflect.set(window, '__harnessObserver', observer)
    })
    const bootBody = normalize(await page.locator('body').innerText())
    assert(bootBody.includes('HelmHarness'), 'the sidebar brand renders HelmHarness')
    assert(!bootBody.includes('DSH 本地构建'), 'the default local-build brand is replaced')
    await page.screenshot({ path: join(outDir, 'boot.png'), fullPage: true })

    await sendPrompt(page, prompt)
    await page.waitForFunction(
      (needle) => document.querySelector<HTMLElement>('[data-conversation-scroll]')?.innerText.includes(needle) ?? false,
      prompt,
      { timeout: 15_000 },
    )

    const observed = new Set<string>()
    let sawStreaming = false
    for (let index = 0; index < 140; index += 1) {
      await sleep(70)
      const state = await page.evaluate(() => ({
        text: document.querySelector<HTMLElement>('[data-conversation-scroll]')?.innerText ?? '',
        streaming: document.querySelectorAll<HTMLElement>('[data-streaming="true"]').length,
      }))
      if (state.streaming > 0) sawStreaming = true
      const current = normalize(state.text)
      if (current.includes('收到你的消息')) observed.add(current)
      if (current.includes(finalSentence) && state.streaming === 0) break
    }

    await page.waitForFunction(
      (needle) => (document.querySelector<HTMLElement>('[data-conversation-scroll]')?.innerText ?? '').includes(needle)
        && document.querySelectorAll('[data-streaming="true"]').length === 0,
      finalSentence,
      { timeout: 15_000 },
    )
    const recordedStates = await page.evaluate(() => {
      const value = Reflect.get(window, '__harnessStates')
      const observer = Reflect.get(window, '__harnessObserver')
      if (observer instanceof MutationObserver) observer.disconnect()
      return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
    })
    const finalText = normalize(await conversationText(page))
    assert(finalText.includes(prompt), 'the user message is echoed in the conversation')
    assert(finalText.includes('收到你的消息。这是来自本地受控假后端的流式回复'), 'the assistant reply is rendered')
    assert(finalText.includes(finalSentence), 'the assistant reply reaches its final sentence')
    assert(finalText.includes('已完成'), 'the turn renders the completed state')
    const partialStates = [...new Set([
      ...recordedStates.map(normalize).filter(state => state.includes('收到你的消息')),
      ...observed,
    ])].filter(state => !state.includes(finalSentence))
    assert(partialStates.length >= 3, 'at least three distinct partial assistant states were rendered')
    assert(sawStreaming, 'the streaming indicator was observed while chunks arrived')
    await page.screenshot({ path: join(outDir, 'desktop.png'), fullPage: true })

    await page.setViewportSize({ width: 390, height: 844 })
    await sleep(700)
    const narrow = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      composer: Boolean(document.querySelector('[data-composer-input]')),
    }))
    assert(narrow.composer, 'the composer remains present at 390px width')
    assert(narrow.overflow <= 1, 'the narrow viewport has no horizontal overflow')
    await page.screenshot({ path: join(outDir, 'narrow.png'), fullPage: true })

    // Default admission must reject a cross-site Origin on HTTP and WebSocket.
    const evilHttp = await fetch(host.info.url + '/api/session/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'evil-http', method: 'session/list', payload: { args: {} } }),
    })
    assert(evilHttp.status === 403, 'cross-site HTTP Origin is rejected with 403')
    const evilWsStatus = await new Promise<number>((resolve) => {
      const socket = new WebSocket(host.info.url.replace('http', 'ws') + '/api/remote.mux', {
        headers: { origin: 'http://evil.example' },
      })
      socket.on('unexpected-response', (_request, response) => {
        resolve(response.statusCode ?? 0)
        socket.terminate()
      })
      socket.on('open', () => { resolve(101); socket.terminate() })
      socket.on('error', () => { resolve(0) })
    })
    assert(evilWsStatus === 403, 'cross-site WebSocket Origin is rejected with 403')

    // A fresh storage context starts a blank Session, so the failure check is
    // not confused by the successful conversation restored in the first page.
    const failureContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' })
    const failurePage = await failureContext.newPage()
    await failurePage.goto(host.info.url + '/', { waitUntil: 'load', timeout: 30_000 })
    await waitForComposer(failurePage)
    await sendPrompt(failurePage, failurePrompt)
    await failurePage.waitForFunction(
      (needle) => [...document.querySelectorAll<HTMLElement>('[role="alert"]')]
        .some(element => (element.textContent ?? '').includes(needle)),
      '本地受控假后端拒绝了这次发送',
      { timeout: 10_000 },
    )
    const failureText = normalize(await failurePage.locator('body').innerText())
    assert(failureText.includes('fake-host/prompt-rejected'), 'the failure state exposes the backend error code')
    assert(!failureText.includes('收到你的消息。这是来自本地受控假后端的流式回复'), 'a rejected prompt renders no assistant reply')
    await failurePage.screenshot({ path: join(outDir, 'failure.png'), fullPage: true })
    await failureContext.close()

    await context.tracing.stop({ path: tracePath })
    context = undefined
    await browser.close()
    browser = undefined
    exitCode = await stopHost(host.child)
    assert(exitCode === 0, 'the fake host exits cleanly after SIGTERM')
    assert(pageErrors.length === 0, 'no uncaught page errors: ' + pageErrors.join(' | '))
    assert(badResponses.length === 0, 'no unexpected HTTP responses at or above 400: ' + badResponses.join(' | '))
    assert(consoleErrors.length === 0, 'no console errors: ' + consoleErrors.join(' | '))

    const rawEntries: unknown[] = readFileSync(hostLogPath, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line))
    const entries = rawEntries.map(entry => logEntrySchema.parse(entry))
    const rpcs = entries.flatMap((entry) => {
      const parsed = rpcEntrySchema.safeParse(entry)
      return parsed.success ? [parsed.data] : []
    })
    assert(rpcs.some(entry => entry.method === 'session/create' && entry.result === 'ok'), 'session/create succeeded over HTTP')
    const promptRpc = rpcs.find(entry => entry.method === 'session/prompt' && entry.result === 'ok')
    assert(promptRpc !== undefined, 'session/prompt succeeded over HTTP')
    const promptArgs = promptArgsSchema.parse(promptRpc.args)
    const promptRequest = promptRequestSchema.parse('args' in promptArgs ? promptArgs.args : promptArgs)
    assert(
      promptRequest.request.content.some(part => part.type === 'text' && part.text === prompt),
      'the prompt text crossed the wire',
    )
    const opens = entries.flatMap((entry) => {
      const parsed = streamOpenSchema.safeParse(entry)
      return parsed.success ? [parsed.data.endpoint] : []
    })
    for (const endpoint of ['$events', 'session/control', 'session/follow', 'workspace/follow']) {
      assert(opens.includes(endpoint), 'WebSocket stream opened: ' + endpoint)
    }
    const servedBrand = entries.some((entry) => {
      const parsed = pluginServeSchema.safeParse(entry)
      return parsed.success && parsed.data.path === '/plugins/@helmharness/brand/client.js'
    })
    assert(servedBrand, 'the local brand slot bundle was served')
    assert(entries.some(entry => logEntrySchema.extend({ kind: z.literal('ws-open') }).safeParse(entry).success), 'the browser opened the remote.mux WebSocket')

    const frames = entries.flatMap((entry) => {
      const parsed = assistantFrameSchema.safeParse(entry)
      return parsed.success ? [parsed.data.frame] : []
    })
    const starts = frames.filter(frame => frame.type === 'start')
    const chunks = frames.filter(frame => frame.type === 'chunk')
    const ends = frames.filter(frame => frame.type === 'end')
    assert(starts.length === 1, 'exactly one assistant stream started')
    assert(ends.length === 1 && ends[0].outcome?.kind === 'committed', 'exactly one assistant stream ended committed')
    const textDeltas = chunks.filter(frame => frame.chunk?.type === 'text-delta')
    assert(textDeltas.length >= 3, 'at least three assistant text-delta frames were sent')
    for (let index = 0; index < frames.length; index += 1) {
      assert(frames[index].revision === index + 1, 'assistant frame revisions are contiguous from 1')
    }
    for (let index = 0; index < chunks.length; index += 1) {
      assert(chunks[index].index === index, 'assistant chunk frame indexes are contiguous from 0')
    }

    const sessionEvents = entries.flatMap((entry) => {
      const parsed = sessionEventSchema.safeParse(entry)
      return parsed.success ? [parsed.data] : []
    })
    const eventTypes = sessionEvents.map(entry => entry.eventType)
    for (const eventType of ['turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end']) {
      assert(eventTypes.includes(eventType), 'durable Session event emitted: ' + eventType)
    }
    const frameEntries = entries.flatMap((entry, index) => {
      const parsed = assistantFrameSchema.safeParse(entry)
      return parsed.success ? [{ index, frame: parsed.data.frame }] : []
    })
    const turnEndIndex = entries.findIndex((entry) => {
      const parsed = sessionEventSchema.safeParse(entry)
      return parsed.success && parsed.data.eventType === 'turn/end'
    })
    const lastChunkIndex = frameEntries.reduce((last, entry) => entry.frame.type === 'chunk' ? entry.index : last, -1)
    assert(turnEndIndex > lastChunkIndex, 'turn/end is recorded after the last streamed chunk')
    const assistantEvent = sessionEvents.find(entry => entry.eventType === 'assistant/message')
    assert(assistantEvent !== undefined, 'assistant/message is recorded')
    const assistantData = assistantDataSchema.parse(assistantEvent.data)
    assert(assistantData.message.content[0]?.text.includes(finalSentence), 'durable assistant text matches the streamed text')
    const complete = entries.flatMap((entry) => {
      const parsed = turnCompleteSchema.safeParse(entry)
      return parsed.success ? [parsed.data] : []
    })[0]
    assert(complete !== undefined && complete.deltas === 5, 'the turn recorded five text deltas')
    assert(entries.some(entry => promptRejectedSchema.safeParse(entry).success), 'the controlled failure request reached the backend')
    assert(entries.some((entry) => {
      const parsed = httpEntrySchema.safeParse(entry)
      return parsed.success && parsed.data.path === '/' && parsed.data.status === 200
    }), 'the injected shell index was served')
    assert(entries.filter(entry => entry.kind === 'plugin-serve').length >= 20, 'real plugin bundles were served from the published packages')
    assert(!entries.some((entry) => {
      const parsed = httpEntrySchema.safeParse(entry)
      return parsed.success && parsed.data.status === 404
    }), 'no static request returned 404')

    const browserDeltas = muxReceived.filter(text => text.includes('"assistant-stream"') && text.includes('"text-delta"'))
    assert(browserDeltas.length >= 3, 'the browser received at least three text-delta frames over the WebSocket')
    assert(muxSent.some(text => text.includes('"endpoint":"session/follow"')), 'the browser opened session/follow over the WebSocket')
    assert(muxSent.some(text => text.includes('"endpoint":"$events"')), 'the browser opened $events over the WebSocket')

    const evidence = {
      startedAt,
      finishedAt: new Date().toISOString(),
      url: host.info.url,
      hostPid: host.info.pid,
      hostPort: host.info.port,
      chromeChannel: 'chrome',
      prompt,
      partialStatesObserved: partialStates.length,
      streamingIndicatorObserved: sawStreaming,
      assistantTextDeltas: textDeltas.length,
      assistantFrames: frames.length,
      muxTextDeltaFrames: browserDeltas.length,
      sessionEvents: eventTypes,
      httpRpc: rpcs.map(entry => entry.method + ':' + entry.result),
      endpointsOpened: opens,
      crossSiteHttpStatus: evilHttp.status,
      crossSiteWebSocketStatus: evilWsStatus,
      brand: 'HelmHarness (sidebar.brand.mark + sidebar.brand.name slot plugin)',
      artifacts: {
        hostLog: hostLogPath,
        trace: tracePath,
        screenshots: ['boot.png', 'desktop.png', 'narrow.png', 'failure.png'].map(name => join(outDir, name)),
      },
      narrowViewport: narrow,
      failureState: 'rejected prompt rendered role=alert with fake-host/prompt-rejected and no assistant reply',
      exitCode,
    }
    writeFileSync(join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    console.log('PASS frontend-compat browser acceptance')
    console.log(JSON.stringify({
      url: host.info.url,
      hostPid: host.info.pid,
      partialStates: partialStates.length,
      deltas: textDeltas.length,
      crossSiteHttpStatus: evilHttp.status,
      crossSiteWebSocketStatus: evilWsStatus,
      brand: evidence.brand,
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
    if (host.child.exitCode === null) {
      try { exitCode = await stopHost(host.child) } catch { /* process already gone */ }
    }
    if (failure !== undefined) {
      const stderr = host.stderr()
      if (stderr !== '') console.error('FAKE HOST STDERR\n' + stderr)
    }
  }
}

await main()
