/**
 * Browser acceptance for the real DeepSeek Harness Web client against this
 * repository's local controlled fake backend.
 *
 * It starts the backend as a child process on an ephemeral port, drives Chrome
 * through Playwright, and asserts both the rendered conversation and the
 * recorded HTTP/WebSocket wire traffic. Artifacts land in test-results/.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { Browser, BrowserContext, Page } from 'playwright'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..')
const outDir = join(webRoot, 'test-results', 'frontend-compat')
const hostLogPath = join(outDir, 'host.jsonl')
const tracePath = join(outDir, 'trace.zip')
const prompt = '你好，请演示至少三片流式回复。'
const failurePrompt = '触发失败路径'
const finalSentence = '最后正常终止。'

interface HostInfo {
  readonly url: string
  readonly port: number
  readonly pid: number
  readonly log: string | null
}

interface HostProcess {
  readonly child: ReturnType<typeof spawn>
  readonly info: HostInfo
  stderr(): string
}

function assert(condition: unknown, message: string): asserts condition {
  if (condition === false || condition === undefined || condition === null) {
    throw new Error('ASSERT FAILED: ' + message)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function startHost(): Promise<HostProcess> {
  const child = spawn(process.execPath, ['server/host.ts'], {
    cwd: webRoot,
    env: {
      ...process.env,
      HELM_FAKE_PORT: '0',
      HELM_FAKE_LOG: hostLogPath,
    },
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
  const info = JSON.parse(line.slice(line.indexOf('{'))) as HostInfo
  assert(typeof info.port === 'number' && info.port > 0, 'host reports an ephemeral port')
  assert(info.pid === child.pid, 'host reports its own pid')
  return { child, info, stderr: () => stderr }
}

async function stopHost(host: HostProcess): Promise<number | null> {
  if (host.child.exitCode !== null) return host.child.exitCode
  const exited = new Promise<number | null>((resolve) => {
    host.child.on('exit', (code) => { resolve(code) })
  })
  host.child.kill('SIGTERM')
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
    context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
      locale: 'zh-CN',
    })
    await context.tracing.start({ screenshots: true, snapshots: true })
    const page = await context.newPage()
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text())
    })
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
    await page.screenshot({ path: join(outDir, 'boot.png'), fullPage: true })

    await sendPrompt(page, prompt)
    await page.waitForFunction(
      (needle) => (document.querySelector('[data-conversation-scroll]') as HTMLElement | null)?.innerText.includes(needle) ?? false,
      prompt,
      { timeout: 15_000 },
    )

    const observed = new Set<string>()
    let sawStreaming = false
    for (let index = 0; index < 140; index += 1) {
      await sleep(70)
      const state = await page.evaluate(() => ({
        text: (document.querySelector('[data-conversation-scroll]') as HTMLElement | null)?.innerText ?? '',
        streaming: document.querySelectorAll('[data-streaming="true"]').length,
      }))
      if (state.streaming > 0) sawStreaming = true
      const current = normalize(state.text)
      if (current.includes('收到你的消息')) observed.add(current)
      if (current.includes(finalSentence) && state.streaming === 0) break
    }

    await page.waitForFunction(
      (needle) => ((document.querySelector('[data-conversation-scroll]') as HTMLElement | null)?.innerText ?? '').includes(needle)
        && document.querySelectorAll('[data-streaming="true"]').length === 0,
      finalSentence,
      { timeout: 15_000 },
    )
    const finalText = normalize(await conversationText(page))
    assert(finalText.includes(prompt), 'the user message is echoed in the conversation')
    assert(finalText.includes('收到你的消息。这是来自本地受控假后端的流式回复'), 'the assistant reply is rendered')
    assert(finalText.includes(finalSentence), 'the assistant reply reaches its final sentence')
    assert(finalText.includes('已完成'), 'the turn renders the completed state')
    const partialStates = [...observed].filter(state => !state.includes(finalSentence))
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

    // A fresh storage context starts a blank Session, so the failure check is
    // not confused by the successful conversation restored in the first page.
    const failureContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' })
    const failurePage = await failureContext.newPage()
    await failurePage.goto(host.info.url + '/', { waitUntil: 'load', timeout: 30_000 })
    await waitForComposer(failurePage)
    await sendPrompt(failurePage, failurePrompt)
    await failurePage.waitForFunction(
      (needle) => [...document.querySelectorAll('[role="alert"]')]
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
    exitCode = await stopHost(host)
    assert(exitCode === 0, 'the fake host exits cleanly after SIGTERM')
    assert(pageErrors.length === 0, 'no uncaught page errors: ' + pageErrors.join(' | '))
    assert(badResponses.length === 0, 'no HTTP responses at or above 400: ' + badResponses.join(' | '))
    assert(consoleErrors.length === 0, 'no console errors: ' + consoleErrors.join(' | '))

    const entries = readFileSync(hostLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as any)
    const rpcs = entries.filter(entry => entry.kind === 'rpc')
    assert(rpcs.some(entry => entry.method === 'session/create' && entry.result === 'ok'), 'session/create succeeded over HTTP')
    const promptRpc = rpcs.find(entry => entry.method === 'session/prompt' && entry.result === 'ok')
    assert(promptRpc !== undefined, 'session/prompt succeeded over HTTP')
    assert(promptRpc.args.request.content.some((part: any) => part.type === 'text' && part.text === prompt), 'the prompt text crossed the wire')
    const opens = entries.filter(entry => entry.kind === 'stream-open').map(entry => entry.endpoint)
    for (const endpoint of ['$events', 'session/control', 'session/follow', 'workspace/follow']) {
      assert(opens.includes(endpoint), 'WebSocket stream opened: ' + endpoint)
    }
    assert(entries.filter(entry => entry.kind === 'ws-open').length >= 1, 'the browser opened the remote.mux WebSocket')

    const frames = entries.filter(entry => entry.kind === 'assistant-frame').map(entry => entry.frame)
    const starts = frames.filter(frame => frame.type === 'start')
    const chunks = frames.filter(frame => frame.type === 'chunk')
    const ends = frames.filter(frame => frame.type === 'end')
    assert(starts.length === 1, 'exactly one assistant stream started')
    assert(ends.length === 1 && ends[0].outcome.kind === 'committed', 'exactly one assistant stream ended committed')
    const textDeltas = chunks.filter(frame => frame.chunk.type === 'text-delta')
    assert(textDeltas.length >= 3, 'at least three assistant text-delta frames were sent')
    const revisions = frames.map(frame => frame.revision)
    assert(revisions.length === frames.length, 'every assistant frame carries a revision')
    for (let index = 0; index < revisions.length; index += 1) {
      assert(revisions[index] === index + 1, 'assistant frame revisions are contiguous from 1')
    }
    for (let index = 0; index < chunks.length; index += 1) {
      assert(chunks[index].index === index, 'assistant chunk frame indexes are contiguous from 0')
    }

    const sessionEvents = entries.filter(entry => entry.kind === 'session-event')
    const eventTypes = sessionEvents.map(entry => entry.eventType)
    for (const eventType of ['turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end']) {
      assert(eventTypes.includes(eventType), 'durable Session event emitted: ' + eventType)
    }
    const turnEndIndex = entries.findIndex(entry => entry.kind === 'session-event' && entry.eventType === 'turn/end')
    const lastChunkIndex = entries.reduce((last, entry, index) => (
      entry.kind === 'assistant-frame' && entry.frame.type === 'chunk' ? index : last
    ), -1)
    assert(turnEndIndex > lastChunkIndex, 'turn/end is recorded after the last streamed chunk')
    const assistantEvent = sessionEvents.find(entry => entry.eventType === 'assistant/message')
    assert(assistantEvent !== undefined, 'assistant/message is recorded')
    assert(assistantEvent.data.message.content[0].text.includes(finalSentence), 'durable assistant text matches the streamed text')
    const complete = entries.find(entry => entry.kind === 'turn-complete')
    assert(complete !== undefined && complete.deltas === 5, 'the turn recorded five text deltas')
    const promptRejected = entries.find(entry => entry.kind === 'prompt-rejected')
    assert(promptRejected !== undefined, 'the controlled failure request reached the backend')

    assert(entries.some(entry => entry.kind === 'http' && entry.path === '/' && entry.status === 200), 'the injected shell index was served')
    assert(entries.filter(entry => entry.kind === 'plugin-serve').length >= 20, 'real plugin bundles were served from the published packages')
    assert(entries.filter(entry => entry.kind === 'http' && entry.status === 404).length === 0, 'no static request returned 404')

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
      httpRpc: rpcs.map(entry => entry.method + ':' + String(entry.result)),
      endpointsOpened: opens,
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
      muxTextDeltaFrames: browserDeltas.length,
      endpoints: opens,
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
      try { exitCode = await stopHost(host) } catch { /* process already gone */ }
    }
    if (failure !== undefined) {
      const stderr = host.stderr()
      if (stderr !== '') console.error('FAKE HOST STDERR\n' + stderr)
    }
  }
}

await main()
