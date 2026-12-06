/**
 * Controlled browser backend for the right-Sidebar panel acceptance.
 *
 * This is a TEST FIXTURE, not a product BrowserController. It drives a real
 * local Chrome page so the panel's transport, scaling, scrolling and IME
 * bridge can be exercised end to end, while every response is still the same
 * wire contract a production controller must serve.
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { chromium } from 'playwright'
import type { Browser, BrowserContext, Page } from 'playwright'
import {
  isBrowserAction,
  type BrowserAction,
  type BrowserControl,
  type BrowserError,
  type BrowserFrame,
  type BrowserStatus,
  type BrowserTab,
  type BrowserView,
} from '../shared/browser-contract.ts'

const VIEWPORT = { width: 1024, height: 700 } as const
const BASE_TITLE = '浏览器协作检查'
const MAX_BODY = 2 * 1024 * 1024
const STREAM_RETRY_MS = 900

interface TabState {
  readonly id: string
  readonly pageId: string
  readonly page: Page
  url: string
  title: string
}

interface SessionState {
  readonly sessionId: string
  status: BrowserStatus
  control: BrowserControl
  revision: number
  pageId: string | null
  url: string
  title: string
  tabs: TabState[]
  error: BrowserError | null
  updatedAt: number
  context: BrowserContext | undefined
  streams: Set<ServerResponse>
  launchGeneration: number
  transitionTimer: NodeJS.Timeout | undefined
  lastCapturedAt: number
  lastFrame: BrowserFrame | undefined
  capturing: boolean
  recapture: boolean
  lastAction: { kind: string; detail: string } | undefined
  lastKey: string | undefined
  delayNextGetMs: number
  streamBlockedUntil: number
}

export interface BrowserFixture {
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>
  close(): Promise<void>
}

interface FixtureOptions {
  /** Absolute origin of the fixture Host, available once it listens. */
  readonly baseUrl: () => string
}

function json(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function text(res: ServerResponse, status: number, body: string, contentType = 'text/plain; charset=utf-8'): void {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store' })
  res.end(body)
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      if (body === '') { resolve({}); return }
      try { resolve(JSON.parse(body) as unknown) } catch { reject(new Error('invalid JSON')) }
    })
    req.on('error', reject)
  })
}

function activeTab(session: SessionState): TabState | undefined {
  return session.tabs.find(tab => tab.pageId === session.pageId)
}

/** A small, real page the panel can display and operate. */
function pageHtml(second: boolean): string {
  const title = second ? '第二页 · 浏览器协作检查' : BASE_TITLE
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #fbfaf6; color: #20251f; font: 15px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; }
  .page { width: min(100%, 1024px); margin: 0 auto; padding: 42px 48px 64px; }
  .eyebrow { display: flex; align-items: center; gap: 10px; color: #6d7268; font-size: 11.5px; letter-spacing: .08em; text-transform: uppercase; }
  .dot { width: 6px; height: 6px; border-radius: 50%; background: #4b7b63; }
  h1 { margin: 14px 0 8px; font: 600 34px/1.15 "Songti SC", "STSong", Georgia, serif; letter-spacing: -.01em; }
  .lede { margin: 0 0 30px; max-width: 640px; color: #5f655c; font-size: 14.5px; }
  .rule { height: 1px; background: #e2e1d8; }
  .grid { display: grid; grid-template-columns: minmax(0, 1fr) 268px; gap: 34px; padding: 28px 0 0; }
  h2 { margin: 0 0 12px; font-size: 12px; font-weight: 600; letter-spacing: .08em; color: #747a70; text-transform: uppercase; }
  .card { padding: 22px; border: 1px solid #deddd3; border-radius: 10px; background: #fffefa; }
  .card p { margin: 0 0 14px; color: #5f655c; font-size: 13.5px; }
  button { height: 36px; padding: 0 15px; border: 1px solid #d8d7cc; border-radius: 8px; background: #fff; color: #20251f; font: inherit; font-size: 13.5px; cursor: pointer; }
  button:hover { border-color: #b9c3b4; background: #f7f8f2; }
  button.primary { border-color: #366b5a; background: #366b5a; color: #fff; }
  button.primary:hover { background: #2c5a4b; }
  .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  .result { min-height: 24px; margin: 14px 0 0; color: #366b5a; font-size: 13.5px; }
  label { display: block; margin: 20px 0 7px; color: #4f554d; font-size: 12.5px; }
  input { width: 100%; height: 38px; padding: 0 11px; border: 1px solid #d8d7cc; border-radius: 8px; background: #fff; color: #20251f; font: inherit; font-size: 14px; outline: none; }
  input:focus { border-color: #366b5a; box-shadow: 0 0 0 3px rgba(54, 107, 90, .12); }
  .saved { min-height: 22px; margin: 10px 0 0; color: #6d7268; font-size: 12.5px; }
  .side { padding-top: 2px; }
  .note { padding: 16px; border-left: 2px solid #c8d2c1; color: #656b62; font-size: 12.5px; line-height: 1.7; }
  .note strong { display: block; margin-bottom: 4px; color: #3d463c; font-size: 12.5px; }
  .link { display: inline-block; margin-top: 18px; color: #2f6a55; text-decoration: none; border-bottom: 1px solid #a9c1b4; font-size: 13.5px; }
  .timeline { margin-top: 38px; }
  .entry { display: grid; grid-template-columns: 82px 120px minmax(0, 1fr); gap: 16px; padding: 13px 0; border-top: 1px solid #e6e5dc; color: #5f655c; font-size: 13px; }
  .entry time { color: #8a8f84; font-variant-numeric: tabular-nums; }
  .entry b { color: #343a32; font-weight: 500; }
  .entry span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .foot { margin-top: 26px; color: #8a8f84; font-size: 11.5px; }
  @media (max-width: 760px) { .page { padding: 28px 22px 48px; } h1 { font-size: 28px; } .grid { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<main class="page">
  <div class="eyebrow"><span class="dot"></span><span>本地受控页面 · 非真实站点</span></div>
  <h1>${second ? '第二页' : '浏览器协作检查'}</h1>
  <p class="lede">这页由 HelmHarness 的受控 fixture 提供，用来验证右侧栏里的浏览器画面、接管、点击、中文输入和滚动。画面与点击都来自真实的本地 Chrome。</p>
  <div class="rule"></div>
  <div class="grid">
    <section>
      <h2>动作</h2>
      <div class="card">
        <p>按钮会记录一次真实点击。点击后页面内容变化，右侧栏应收到新的画面。</p>
        <div class="row">
          <button id="primary" class="primary" type="button">记录一次点击</button>
          <button id="secondary" type="button">普通按钮</button>
        </div>
        <p class="result" id="result">等待点击…</p>
        <label for="note">备注（支持中文输入）</label>
        <input id="note" type="text" autocomplete="off" placeholder="在这里输入中文…">
        <div class="row" style="margin-top:12px">
          <button id="save" type="button">保存备注</button>
        </div>
        <p class="saved" id="saved"></p>
      </div>
    </section>
    <aside class="side">
      <h2>页面信息</h2>
      <div class="note">
        <strong>固定视口</strong>
        1024 × 700 CSS 像素。右侧栏按比例缩放显示；点击坐标会映射回页面视口。
      </div>
      <a class="link" id="next" href="/__browser/page?screen=${second ? 'first' : 'second'}">${second ? '返回第一页' : '打开第二页'}</a>
    </aside>
  </div>
  <section class="timeline">
    <h2>访问记录</h2>
    ${Array.from({ length: 16 }, (_, index) => {
      const minute = String((index * 7) % 60).padStart(2, '0')
      const label = ['页面打开', '输入聚焦', '画面捕获', '接管检查', '滚动位置', '标签切换', '坐标映射', '连接心跳'][index % 8]
      return '<div class="entry"><time>10:' + minute + '</time><b>' + label + '</b><span>本地 fixture 记录 ' + String(index + 1) + ' · 用于验证长页面滚动</span></div>'
    }).join('')}
  </section>
  <p class="foot">HelmHarness v0.2.0 · 浏览器面板受控验证页</p>
</main>
<script>
  window.__fixtureClicks = 0;
  window.__fixtureKeys = [];
  const result = document.getElementById('result');
  const saved = document.getElementById('saved');
  const note = document.getElementById('note');
  document.getElementById('primary').addEventListener('click', () => {
    window.__fixtureClicks += 1;
    result.textContent = '已记录第 ' + window.__fixtureClicks + ' 次点击';
  });
  document.getElementById('secondary').addEventListener('click', () => {
    result.textContent = '普通按钮已点击';
  });
  document.getElementById('save').addEventListener('click', () => {
    saved.textContent = note.value === '' ? '备注为空' : '已保存：' + note.value;
  });
  note.addEventListener('keydown', (event) => {
    window.__fixtureKeys.push(event.key);
    if (event.key === 'Enter') { saved.textContent = note.value === '' ? '备注为空' : '已保存：' + note.value; }
  });
  document.addEventListener('keydown', (event) => { window.__lastKey = event.key; });
</script>
</body>
</html>`
}

/** Create the controlled browser backend. */
export function createBrowserFixture(options: FixtureOptions): BrowserFixture {
  const sessions = new Map<string, SessionState>()
  let browser: Browser | undefined
  let closing = false

  const ensureSession = (sessionId: string): SessionState => {
    const existing = sessions.get(sessionId)
    if (existing !== undefined) return existing
    const created: SessionState = {
      sessionId,
      status: 'stopped',
      control: 'agent',
      revision: 0,
      pageId: null,
      url: '',
      title: '',
      tabs: [],
      error: null,
      updatedAt: Date.now(),
      context: undefined,
      streams: new Set(),
      launchGeneration: 0,
      transitionTimer: undefined,
      lastCapturedAt: 0,
      lastFrame: undefined,
      capturing: false,
      recapture: false,
      lastAction: undefined,
      lastKey: undefined,
      delayNextGetMs: 0,
      streamBlockedUntil: 0,
    }
    sessions.set(sessionId, created)
    return created
  }

  const viewOf = (session: SessionState): BrowserView => ({
    sessionId: session.sessionId,
    status: session.status,
    control: session.control,
    revision: session.revision,
    pageId: session.pageId,
    url: session.url,
    title: session.title,
    tabs: session.tabs.map((tab): BrowserTab => ({
      id: tab.id,
      url: tab.url,
      title: tab.title,
      active: tab.pageId === session.pageId,
    })),
    viewport: VIEWPORT,
    error: session.error,
    updatedAt: session.updatedAt,
  })

  const touch = (session: SessionState): void => {
    session.updatedAt = Date.now()
  }

  const emit = (session: SessionState, event: 'state' | 'frame', data: BrowserView | BrowserFrame): void => {
    const line = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'
    for (const stream of session.streams) {
      if (!stream.writableEnded) stream.write(line)
    }
  }

  const emitState = (session: SessionState): void => {
    emit(session, 'state', viewOf(session))
  }

  const bump = (session: SessionState): void => {
    session.revision += 1
    touch(session)
  }

  const clearTransition = (session: SessionState): void => {
    if (session.transitionTimer !== undefined) {
      clearTimeout(session.transitionTimer)
      session.transitionTimer = undefined
    }
  }

  const nextCapturedAt = (session: SessionState): number => {
    const value = Math.max(Date.now(), session.lastCapturedAt + 1)
    session.lastCapturedAt = value
    return value
  }

  const screenshot = async (session: SessionState): Promise<void> => {
    if (session.status !== 'ready') return
    if (session.capturing) { session.recapture = true; return }
    session.capturing = true
    try {
      do {
        session.recapture = false
        const tab = activeTab(session)
        if (tab === undefined || session.status !== 'ready') return
        const revision = session.revision
        const pageId = tab.pageId
        const buffer = await tab.page.screenshot({ type: 'jpeg', quality: 72, animations: 'disabled' })
        if (session.status !== 'ready' || session.revision !== revision || session.pageId !== pageId) continue
        const frame: BrowserFrame = {
          pageId,
          revision,
          width: VIEWPORT.width,
          height: VIEWPORT.height,
          mimeType: 'image/jpeg',
          data: buffer.toString('base64'),
          capturedAt: nextCapturedAt(session),
        }
        session.lastFrame = frame
        emit(session, 'frame', frame)
      } while (session.recapture)
    } catch (error) {
      session.error = { code: 'internal', message: '画面捕获失败：' + (error instanceof Error ? error.message : String(error)), retryable: true }
      bump(session)
      emitState(session)
    } finally {
      session.capturing = false
    }
  }

  const locationOf = async (session: SessionState, tab: TabState): Promise<void> => {
    const url = tab.page.url()
    let title = ''
    try { title = await tab.page.title() } catch { title = '' }
    const nextTitle = title.trim() === '' ? '新标签页' : title.trim()
    if (session.url === url && session.title === nextTitle && tab.url === url && tab.title === nextTitle) return
    session.url = url
    session.title = nextTitle
    tab.url = url
    tab.title = nextTitle
    bump(session)
    emitState(session)
  }

  const openTab = async (session: SessionState, url: string, tabId: string): Promise<TabState | undefined> => {
    const context = session.context
    if (context === undefined) return undefined
    const page = await context.newPage()
    await page.goto(url, { waitUntil: 'load', timeout: 15_000 })
    const pageId = 'page-' + randomUUID().slice(0, 8)
    const title = (await page.title().catch(() => '')).trim() || '新标签页'
    const tab: TabState = { id: tabId, pageId, page, url: page.url(), title }
    session.tabs.push(tab)
    session.pageId = pageId
    session.url = tab.url
    session.title = title
    bump(session)
    emitState(session)
    return tab
  }

  const stop = async (session: SessionState): Promise<void> => {
    clearTransition(session)
    session.launchGeneration += 1
    const context = session.context
    session.context = undefined
    session.tabs = []
    session.pageId = null
    session.url = ''
    session.title = ''
    session.lastFrame = undefined
    session.status = 'stopped'
    session.control = 'agent'
    session.error = null
    bump(session)
    emitState(session)
    if (context !== undefined) await context.close().catch(() => {})
  }

  const launch = async (session: SessionState): Promise<void> => {
    const generation = ++session.launchGeneration
    try {
      if (browser === undefined || !browser.isConnected()) {
        browser = await chromium.launch({ channel: 'chrome', headless: true })
      }
      if (generation !== session.launchGeneration) return
      const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: 'zh-CN',
        colorScheme: 'light',
      })
      if (generation !== session.launchGeneration) { await context.close(); return }
      const page = await context.newPage()
      await page.goto(options.baseUrl() + '/__browser/page', { waitUntil: 'load', timeout: 15_000 })
      if (generation !== session.launchGeneration) { await context.close(); return }
      const pageId = 'page-' + randomUUID().slice(0, 8)
      const title = (await page.title().catch(() => '')).trim() || BASE_TITLE
      session.context = context
      session.tabs = [{ id: 'tab-1', pageId, page, url: page.url(), title }]
      session.pageId = pageId
      session.url = page.url()
      session.title = title
      session.status = 'ready'
      session.control = 'agent'
      session.error = null
      bump(session)
      emitState(session)
      await screenshot(session)
    } catch (error) {
      if (generation !== session.launchGeneration) return
      session.status = 'failed'
      session.control = 'agent'
      session.error = {
        code: 'failed',
        message: '受控页面启动失败：' + (error instanceof Error ? error.message : String(error)),
        retryable: true,
      }
      bump(session)
      emitState(session)
    }
  }

  const accept = (res: ServerResponse, requestId: string, session: SessionState): void => {
    json(res, 200, { requestId, accepted: true, view: viewOf(session) })
  }

  const reject = (res: ServerResponse, requestId: string, session: SessionState, error: BrowserError, status = 409): void => {
    json(res, status, { requestId, accepted: false, error, view: viewOf(session) })
  }

  const requireHuman = (session: SessionState): BrowserError | undefined => {
    if (session.status !== 'ready') return { code: 'not_ready', message: '浏览器尚未就绪', retryable: true }
    if (session.control === 'transitioning') return { code: 'control_transition', message: '正在切换控制，请等待新的状态' }
    if (session.control !== 'human') return { code: 'human_control_required', message: '请先接管浏览器再操作页面' }
    return undefined
  }

  const requireRevision = (session: SessionState, revision: number, pageId?: string): BrowserError | undefined => {
    if (revision !== session.revision) return { code: 'stale_revision', message: '页面状态已变化，请重试', retryable: true }
    if (pageId !== undefined && pageId !== session.pageId) return { code: 'stale_page', message: '页面已切换，请等待新画面', retryable: true }
    return undefined
  }

  const runAction = async (session: SessionState, action: BrowserAction): Promise<void> => {
    switch (action.kind) {
      case 'start':
        if (session.status !== 'starting' && session.status !== 'ready') {
          session.status = 'starting'
          session.control = 'agent'
          session.error = null
          bump(session)
          emitState(session)
          void launch(session)
        }
        return
      case 'close':
        await stop(session)
        return
      case 'takeover':
        if (session.status !== 'ready') return
        if (session.control === 'human') return
        if (session.control === 'transitioning') return
        clearTransition(session)
        session.control = 'transitioning'
        bump(session)
        emitState(session)
        session.transitionTimer = setTimeout(() => {
          session.transitionTimer = undefined
          if (session.status !== 'ready' || session.control !== 'transitioning') return
          session.control = 'human'
          bump(session)
          emitState(session)
          void screenshot(session)
        }, 220)
        return
      case 'release':
        if (session.status !== 'ready') return
        if (session.control === 'agent') return
        clearTransition(session)
        session.control = 'transitioning'
        bump(session)
        emitState(session)
        session.transitionTimer = setTimeout(() => {
          session.transitionTimer = undefined
          if (session.status !== 'ready' || session.control !== 'transitioning') return
          session.control = 'agent'
          bump(session)
          emitState(session)
          void screenshot(session)
        }, 220)
        return
      case 'navigate': {
        const tab = activeTab(session)
        if (tab === undefined) return
        const target = new URL(action.url)
        const base = new URL(options.baseUrl())
        if (target.origin !== base.origin) throw new Error('fixture only serves its local pages')
        clearTransition(session)
        bump(session)
        emitState(session)
        await tab.page.goto(target.toString(), { waitUntil: 'load', timeout: 15_000 })
        await locationOf(session, tab)
        await screenshot(session)
        return
      }
      case 'back':
      case 'forward': {
        const tab = activeTab(session)
        if (tab === undefined) return
        bump(session)
        emitState(session)
        if (action.kind === 'back') await tab.page.goBack({ waitUntil: 'load', timeout: 10_000 }).catch(() => null)
        else await tab.page.goForward({ waitUntil: 'load', timeout: 10_000 }).catch(() => null)
        await locationOf(session, tab)
        await screenshot(session)
        return
      }
      case 'reload': {
        const tab = activeTab(session)
        if (tab === undefined) return
        bump(session)
        emitState(session)
        await tab.page.reload({ waitUntil: 'load', timeout: 15_000 })
        await locationOf(session, tab)
        await screenshot(session)
        return
      }
      case 'new-tab': {
        const url = action.url === undefined ? options.baseUrl() + '/__browser/page?tab=' + String(session.tabs.length + 1) : action.url
        const target = new URL(url)
        const base = new URL(options.baseUrl())
        if (target.origin !== base.origin) throw new Error('fixture only serves its local pages')
        bump(session)
        emitState(session)
        const tab = await openTab(session, target.toString(), 'tab-' + randomUUID().slice(0, 6))
        if (tab !== undefined) await screenshot(session)
        return
      }
      case 'close-tab': {
        const index = session.tabs.findIndex(tab => tab.id === action.tabId)
        if (index < 0) return
        const [removed] = session.tabs.splice(index, 1)
        await removed?.page.close().catch(() => {})
        if (session.tabs.length === 0) { await stop(session); return }
        if (session.pageId === removed?.pageId) {
          const next = session.tabs[Math.min(index, session.tabs.length - 1)]
          if (next !== undefined) {
            session.pageId = next.pageId
            session.url = next.url
            session.title = next.title
          }
        }
        bump(session)
        emitState(session)
        await screenshot(session)
        return
      }
      case 'select-tab': {
        const tab = session.tabs.find(item => item.id === action.tabId)
        if (tab === undefined || tab.pageId === session.pageId) return
        session.pageId = tab.pageId
        session.url = tab.url
        session.title = tab.title
        bump(session)
        emitState(session)
        await screenshot(session)
        return
      }
      case 'click': {
        const tab = activeTab(session)
        if (tab === undefined) return
        for (const modifier of action.modifiers ?? []) await tab.page.keyboard.down(modifier)
        try {
          await tab.page.mouse.click(action.x, action.y, {
            button: action.button ?? 'left',
            clickCount: action.clickCount ?? 1,
          })
        } finally {
          for (const modifier of [...(action.modifiers ?? [])].reverse()) await tab.page.keyboard.up(modifier)
        }
        session.lastAction = { kind: 'click', detail: String(action.x) + ',' + String(action.y) + ' ' + (action.button ?? 'left') }
        await tab.page.waitForTimeout(60)
        await locationOf(session, tab)
        await screenshot(session)
        return
      }
      case 'type': {
        const tab = activeTab(session)
        if (tab === undefined) return
        await tab.page.keyboard.insertText(action.text)
        session.lastAction = { kind: 'type', detail: action.text }
        await tab.page.waitForTimeout(40)
        await screenshot(session)
        return
      }
      case 'key': {
        const tab = activeTab(session)
        if (tab === undefined) return
        const combo = [...(action.modifiers ?? []), action.key].join('+')
        await tab.page.keyboard.press(combo)
        session.lastKey = action.key
        session.lastAction = { kind: 'key', detail: combo }
        await tab.page.waitForTimeout(40)
        await screenshot(session)
        return
      }
      case 'scroll': {
        const tab = activeTab(session)
        if (tab === undefined) return
        await tab.page.mouse.move(action.x, action.y)
        await tab.page.mouse.wheel(action.deltaX, action.deltaY)
        session.lastAction = { kind: 'scroll', detail: String(action.deltaX) + ',' + String(action.deltaY) }
        await tab.page.waitForTimeout(90)
        await screenshot(session)
        return
      }
    }
  }

  const handleStream = (session: SessionState, req: IncomingMessage, res: ServerResponse): void => {
    if (Date.now() < session.streamBlockedUntil) {
      // End a valid SSE response instead of returning 5xx: EventSource treats
      // an abnormal HTTP status as fatal, while a closed stream reconnects.
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      res.write('retry: ' + String(STREAM_RETRY_MS) + '\n\n')
      res.end()
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write('retry: ' + String(STREAM_RETRY_MS) + '\n\n')
    res.write('event: state\ndata: ' + JSON.stringify(viewOf(session)) + '\n\n')
    if (session.status === 'ready' && session.lastFrame !== undefined
      && session.lastFrame.pageId === session.pageId && session.lastFrame.revision === session.revision) {
      res.write('event: frame\ndata: ' + JSON.stringify(session.lastFrame) + '\n\n')
    }
    session.streams.add(res)
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n')
    }, 15_000)
    req.on('close', () => {
      clearInterval(heartbeat)
      session.streams.delete(res)
    })
  }

  const debugInfo = async (session: SessionState): Promise<unknown> => {
    const tab = activeTab(session)
    if (tab === undefined) return { ok: true, lastAction: session.lastAction ?? null, lastKey: session.lastKey ?? null, pageText: '', scrollY: 0, inputValue: '', boxes: null, clicks: 0 }
    const info = await tab.page.evaluate(() => {
      const rect = (selector: string): unknown => {
        const element = document.querySelector(selector)
        if (element === null) return null
        const box = element.getBoundingClientRect()
        return { x: box.x, y: box.y, width: box.width, height: box.height }
      }
      return {
        pageText: document.body.innerText.slice(0, 4000),
        scrollY: window.scrollY,
        inputValue: (document.querySelector('#note') as HTMLInputElement | null)?.value ?? '',
        clicks: (window as unknown as { __fixtureClicks?: number }).__fixtureClicks ?? 0,
        boxes: { primary: rect('#primary'), note: rect('#note'), save: rect('#save'), next: rect('#next') },
      }
    })
    return {
      ok: true,
      lastAction: session.lastAction ?? null,
      lastKey: session.lastKey ?? null,
      url: tab.page.url(),
      frame: session.lastFrame === undefined
        ? null
        : {
          revision: session.lastFrame.revision,
          pageId: session.lastFrame.pageId,
          capturedAt: session.lastFrame.capturedAt,
          bytes: session.lastFrame.data.length,
        },
      ...info,
    }
  }

  const handleBrowser = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const actionMatch = /^\/api\/sessions\/([^/]+)\/browser\/actions$/u.exec(url.pathname)
    const streamMatch = /^\/api\/sessions\/([^/]+)\/browser\/stream$/u.exec(url.pathname)
    const debugMatch = /^\/api\/sessions\/([^/]+)\/browser\/debug(?:\/([a-z-]+))?$/u.exec(url.pathname)
    const stateMatch = /^\/api\/sessions\/([^/]+)\/browser$/u.exec(url.pathname)

    if (actionMatch !== null) {
      const session = ensureSession(decodeURIComponent(actionMatch[1] ?? ''))
      if (req.method !== 'POST') { json(res, 405, { error: { code: 'invalid_action', message: 'POST required' } }); return true }
      let body: unknown
      try { body = await readBody(req) } catch { json(res, 400, { error: { code: 'invalid_action', message: 'invalid JSON body' } }); return true }
      if (!isBrowserAction(body)) {
        json(res, 400, { requestId: 'unknown', accepted: false, error: { code: 'invalid_action', message: '动作不符合浏览器契约' }, view: viewOf(session) })
        return true
      }
      const action = body
      const requestId = action.requestId
      const inputAction = action.kind === 'click'
        || action.kind === 'type'
        || action.kind === 'key'
        || action.kind === 'scroll'
        || action.kind === 'navigate'
        || action.kind === 'back'
        || action.kind === 'forward'
        || action.kind === 'reload'
        || action.kind === 'new-tab'
        || action.kind === 'close-tab'
        || action.kind === 'select-tab'
      const controlError = inputAction ? requireHuman(session) : undefined
      if (controlError !== undefined) { reject(res, requestId, session, controlError); return true }
      if (inputAction || action.kind === 'takeover' || action.kind === 'release') {
        const pageId = action.kind === 'click' || action.kind === 'type' || action.kind === 'key' || action.kind === 'scroll'
          ? action.pageId
          : action.kind === 'back' || action.kind === 'forward' || action.kind === 'reload'
            ? action.pageId
            : undefined
        const revisionError = requireRevision(session, action.revision, pageId)
        if (revisionError !== undefined) { reject(res, requestId, session, revisionError); return true }
      }
      try {
        await runAction(session, action)
        accept(res, requestId, session)
      } catch (error) {
        reject(res, requestId, session, {
          code: 'invalid_action',
          message: error instanceof Error ? error.message : String(error),
        }, 400)
      }
      return true
    }

    if (streamMatch !== null) {
      const session = ensureSession(decodeURIComponent(streamMatch[1] ?? ''))
      if (req.method !== 'GET') { json(res, 405, { error: { code: 'invalid_action', message: 'GET required' } }); return true }
      handleStream(session, req, res)
      return true
    }

    if (debugMatch !== null) {
      const session = ensureSession(decodeURIComponent(debugMatch[1] ?? ''))
      const command = debugMatch[2]
      if (req.method === 'POST' && command === 'disconnect') {
        session.streamBlockedUntil = Date.now() + 2_400
        for (const stream of session.streams) stream.end()
        session.streams.clear()
        json(res, 200, { ok: true, view: viewOf(session) })
        return true
      }
      if (req.method === 'POST' && command === 'fail') {
        await stop(session)
        session.status = 'failed'
        session.error = { code: 'failed', message: '受控失败：用于验证失败与重试状态', retryable: true }
        bump(session)
        emitState(session)
        json(res, 200, { ok: true, view: viewOf(session) })
        return true
      }
      if (req.method === 'POST' && command === 'delay-next-get') {
        let body: unknown
        try { body = await readBody(req) } catch { body = {} }
        const ms = typeof body === 'object' && body !== null ? Number(Reflect.get(body, 'ms')) : 0
        session.delayNextGetMs = Number.isFinite(ms) ? Math.max(0, Math.min(5_000, ms)) : 0
        json(res, 200, { ok: true, ms: session.delayNextGetMs })
        return true
      }
      if (req.method === 'POST' && command === 'capture') {
        await screenshot(session)
        json(res, 200, { ok: true, view: viewOf(session) })
        return true
      }
      if (req.method === 'GET' && (command === 'info' || command === undefined)) {
        json(res, 200, await debugInfo(session))
        return true
      }
      json(res, 404, { error: { code: 'invalid_action', message: 'unknown fixture debug command' } })
      return true
    }

    if (stateMatch !== null) {
      const session = ensureSession(decodeURIComponent(stateMatch[1] ?? ''))
      if (req.method !== 'GET') { json(res, 405, { error: { code: 'invalid_action', message: 'GET required' } }); return true }
      const delay = session.delayNextGetMs
      session.delayNextGetMs = 0
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      json(res, 200, viewOf(session))
      return true
    }

    if (url.pathname === '/__browser/page') {
      if (req.method !== 'GET') { text(res, 405, 'GET required'); return true }
      text(res, 200, pageHtml(url.searchParams.get('screen') === 'second'), 'text/html; charset=utf-8')
      return true
    }
    return false
  }

  return {
    handle: handleBrowser,
    async close(): Promise<void> {
      if (closing) return
      closing = true
      for (const session of sessions.values()) {
        clearTransition(session)
        session.launchGeneration += 1
        for (const stream of session.streams) stream.end()
        session.streams.clear()
        await session.context?.close().catch(() => {})
        session.context = undefined
      }
      sessions.clear()
      if (browser !== undefined) await browser.close().catch(() => {})
      browser = undefined
    },
  }
}