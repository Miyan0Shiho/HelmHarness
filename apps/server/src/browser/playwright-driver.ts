import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserContext, CDPSession, ConsoleMessage, Page } from 'playwright';
import type {
  BrowserCookieSummary,
  BrowserDriver,
  BrowserFrameProbe,
  BrowserScreencastFrame,
  BrowserScreenshot,
  BrowserSnapshot,
  BrowserTab,
} from './types.ts';

const MAX_CONSOLE_MESSAGES = 300;
const MAX_TEXT_CHARS = 20_000;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;

export interface PlaywrightDriverOptions {
  readonly headless?: boolean;
  /** Playwright browser channel; the experiment uses the installed Google Chrome. */
  readonly channel?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
}

interface ScreencastEvent {
  readonly data: string;
  readonly sessionId: number;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error('Action was aborted.');
}

/**
 * Playwright-backed implementation of the browser driver port.
 *
 * It always launches a new persistent context in a fresh temporary profile
 * directory. It never attaches to an existing browser, never reads the user's
 * default profile and removes the temporary profile on close.
 */
export class PlaywrightDriver implements BrowserDriver {
  readonly #options: PlaywrightDriverOptions;
  #context: BrowserContext | null = null;
  #profile: string | null = null;
  #closed = false;
  #launched = false;
  #active: Page | null = null;
  #pages = new Map<Page, string>();
  #meta = new Map<Page, { url: string; title: string }>();
  #pageSeq = 0;
  #console: { type: string; text: string }[] = [];
  #cdp = new Map<Page, CDPSession>();
  #streaming = false;
  #onFrame: ((frame: BrowserScreencastFrame) => void) | null = null;
  #screencastPage: Page | null = null;
  #screencastHandler: ((event: ScreencastEvent) => void) | null = null;

  constructor(options: PlaywrightDriverOptions = {}) {
    this.#options = options;
  }

  async launch(): Promise<void> {
    if (this.#launched) return;
    if (this.#closed) throw new Error('Browser driver has been closed.');
    const { chromium } = await import('playwright');
    this.#profile = mkdtempSync(join(tmpdir(), 'helmharness-browser-'));
    const context = await chromium.launchPersistentContext(this.#profile, {
      channel: this.#options.channel ?? 'chrome',
      headless: this.#options.headless ?? true,
      viewport: this.#options.viewport ?? DEFAULT_VIEWPORT,
      deviceScaleFactor: 1,
      locale: 'en-US',
      timezoneId: 'UTC',
      acceptDownloads: false,
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-sync',
        '--disable-extensions',
        '--disable-component-update',
        '--disable-background-networking',
        '--disable-features=Translate,MediaRouter',
        '--metrics-recording-only',
        '--password-store=basic',
        '--use-mock-keychain',
      ],
    });
    this.#context = context;
    context.on('page', page => {
      this.#register(page);
      this.#active = page;
      void this.#refreshMeta();
      if (this.#streaming) void this.#restartScreencast();
    });
    for (const page of context.pages()) this.#register(page);
    this.#active = context.pages()[0] ?? null;
    this.#launched = true;
  }

  closed(): boolean {
    return this.#closed;
  }

  profileDirectory(): string {
    return this.#profile ?? '';
  }

  viewport(): { width: number; height: number } {
    return this.#options.viewport ?? DEFAULT_VIEWPORT;
  }

  async snapshot(): Promise<BrowserSnapshot> {
    const page = await this.#ensurePage();
    await this.#refreshMeta();
    let text = '';
    try {
      text = await page.locator('body').innerText({ timeout: 2000 });
    } catch {
      text = '';
    }
    let title = '';
    try {
      title = await page.title();
    } catch {
      title = '';
    }
    return {
      url: page.url(),
      title,
      text: text.slice(0, MAX_TEXT_CHARS),
      tabs: this.tabs(),
    };
  }

  async screenshot(): Promise<BrowserScreenshot> {
    const page = await this.#ensurePage();
    const bytes = await page.screenshot({ type: 'png', animations: 'disabled', caret: 'hide', timeout: 5000 });
    const size = page.viewportSize() ?? this.viewport();
    return { bytes, width: size.width, height: size.height };
  }

  async frames(): Promise<readonly BrowserFrameProbe[]> {
    const page = await this.#ensurePage();
    const probes: BrowserFrameProbe[] = [];
    for (const frame of page.frames()) {
      let bodyText: string | null = null;
      try {
        const value = await frame.evaluate(() => document.body?.innerText ?? '');
        bodyText = typeof value === 'string' ? value.slice(0, 2000) : null;
      } catch {
        bodyText = null;
      }
      probes.push({
        url: frame.url(),
        main: frame === page.mainFrame(),
        bodyText,
      });
    }
    return probes;
  }

  consoleTail(): readonly { type: string; text: string }[] {
    return this.#console.slice();
  }

  async navigate(url: string, signal: AbortSignal): Promise<void> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('Navigation URL is not valid.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Navigation is limited to http and https URLs.');
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      throw new Error('Navigation URLs must not contain credentials.');
    }
    const page = await this.#ensurePage();
    const cdp = await this.#cdpFor(page);
    const stopLoading = () => {
      void cdp.send('Page.stopLoading').catch(() => {});
    };
    signal.addEventListener('abort', stopLoading, { once: true });
    try {
      if (signal.aborted) throw abortError(signal);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    } finally {
      signal.removeEventListener('abort', stopLoading);
    }
    if (signal.aborted) throw abortError(signal);
    await this.#refreshMeta();
  }

  async waitFor(selector: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
    this.#assertSelector(selector);
    const page = await this.#ensurePage();
    const deadline = Date.now() + Math.max(1, Math.min(timeoutMs, 30_000));
    while (true) {
      if (signal.aborted) throw abortError(signal);
      const count = await page.locator(selector).count();
      if (count > 0) return;
      if (Date.now() >= deadline) throw new Error('Timed out waiting for selector ' + selector + '.');
      await delay(50);
    }
  }

  async click(selector: string, signal: AbortSignal): Promise<void> {
    this.#assertSelector(selector);
    await this.waitFor(selector, 5000, signal);
    if (signal.aborted) throw abortError(signal);
    const page = await this.#ensurePage();
    await page.locator(selector).first().click({ timeout: 5000 });
  }

  async fill(selector: string, text: string, signal: AbortSignal): Promise<void> {
    this.#assertSelector(selector);
    await this.waitFor(selector, 5000, signal);
    if (signal.aborted) throw abortError(signal);
    const page = await this.#ensurePage();
    await page.locator(selector).first().fill(text, { timeout: 5000 });
  }

  async press(key: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw abortError(signal);
    const page = await this.#ensurePage();
    await page.keyboard.press(key);
  }

  tabs(): readonly BrowserTab[] {
    const result: BrowserTab[] = [];
    for (const [page, pageId] of this.#pages) {
      if (page.isClosed()) continue;
      const meta = this.#meta.get(page);
      result.push({
        pageId,
        url: meta?.url ?? page.url(),
        title: meta?.title ?? '',
        active: page === this.#active,
      });
    }
    return result;
  }

  async selectTab(pageId: string): Promise<void> {
    const found = this.#findPage(pageId);
    if (found === null) throw new Error('Unknown browser tab: ' + pageId + '.');
    this.#active = found;
    await found.bringToFront();
    if (this.#streaming) await this.#restartScreencast();
    await this.#refreshMeta();
  }

  async cookies(): Promise<readonly BrowserCookieSummary[]> {
    const context = this.#context;
    if (context === null) return [];
    const cookies = await context.cookies();
    return cookies.map(cookie => ({
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      session: cookie.expires < 0,
      valueDigest: digest(cookie.value),
    }));
  }

  async elementCenter(selector: string): Promise<{ x: number; y: number }> {
    this.#assertSelector(selector);
    const page = await this.#ensurePage();
    const locator = page.locator(selector).first();
    await locator.scrollIntoViewIfNeeded({ timeout: 3000 });
    const box = await locator.boundingBox();
    if (box === null) throw new Error('Element ' + selector + ' has no visible box.');
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }

  async humanClick(x: number, y: number): Promise<void> {
    const page = await this.#ensurePage();
    const size = page.viewportSize() ?? this.viewport();
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > size.width || y > size.height) {
      throw new Error('Human click is outside the browser viewport.');
    }
    const cdp = await this.#cdpFor(page);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async humanType(text: string): Promise<void> {
    const page = await this.#ensurePage();
    const cdp = await this.#cdpFor(page);
    for (const character of text) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: character, unmodifiedText: character });
    }
  }

  async humanKey(key: string): Promise<void> {
    const page = await this.#ensurePage();
    const cdp = await this.#cdpFor(page);
    const map: Record<string, { code: string; vk: number }> = {
      Enter: { code: 'Enter', vk: 13 },
      Tab: { code: 'Tab', vk: 9 },
      Escape: { code: 'Escape', vk: 27 },
      Backspace: { code: 'Backspace', vk: 8 },
      ArrowLeft: { code: 'ArrowLeft', vk: 37 },
      ArrowUp: { code: 'ArrowUp', vk: 38 },
      ArrowRight: { code: 'ArrowRight', vk: 39 },
      ArrowDown: { code: 'ArrowDown', vk: 40 },
    };
    const entry = map[key];
    if (entry === undefined) throw new Error('Unsupported human key: ' + key + '.');
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key, code: entry.code,
      windowsVirtualKeyCode: entry.vk, nativeVirtualKeyCode: entry.vk,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key, code: entry.code,
      windowsVirtualKeyCode: entry.vk, nativeVirtualKeyCode: entry.vk,
    });
  }

  async startScreencast(onFrame: (frame: BrowserScreencastFrame) => void): Promise<void> {
    this.#onFrame = onFrame;
    this.#streaming = true;
    await this.#restartScreencast();
  }

  async stopScreencast(): Promise<void> {
    this.#streaming = false;
    await this.#stopCdpScreencast();
    this.#onFrame = null;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#streaming = false;
    await this.#stopCdpScreencast();
    const context = this.#context;
    this.#context = null;
    this.#active = null;
    this.#pages.clear();
    this.#meta.clear();
    this.#cdp.clear();
    this.#console = [];
    if (context !== null) {
      try {
        await context.close();
      } catch {
        // The process can already be gone after an interruption.
      }
    }
    if (this.#profile !== null) {
      try {
        rmSync(this.#profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Best effort: the evidence records whether the directory was removed.
      }
      this.#profile = null;
    }
  }

  async #restartScreencast(): Promise<void> {
    if (!this.#streaming) return;
    await this.#stopCdpScreencast();
    const page = await this.#ensurePage();
    const cdp = await this.#cdpFor(page);
    const handler = (event: ScreencastEvent): void => {
      const frame: BrowserScreencastFrame = {
        pageId: this.#pages.get(page) ?? 'unknown',
        mimeType: 'image/jpeg',
        bytes: Buffer.from(event.data, 'base64'),
        capturedAt: Date.now(),
      };
      this.#onFrame?.(frame);
      void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
    };
    this.#screencastHandler = handler;
    this.#screencastPage = page;
    cdp.on('Page.screencastFrame', handler);
    await cdp.send('Page.startScreencast', {
      format: 'jpeg', quality: 70,
      maxWidth: this.viewport().width, maxHeight: this.viewport().height,
      everyNthFrame: 1,
    });
  }

  async #stopCdpScreencast(): Promise<void> {
    const page = this.#screencastPage;
    const handler = this.#screencastHandler;
    this.#screencastPage = null;
    this.#screencastHandler = null;
    if (page === null) return;
    const cdp = this.#cdp.get(page);
    if (cdp === undefined) return;
    if (handler !== null) cdp.off('Page.screencastFrame', handler);
    try {
      await cdp.send('Page.stopScreencast');
    } catch {
      // The page may already be closed.
    }
  }

  async #ensurePage(): Promise<Page> {
    if (this.#active !== null && !this.#active.isClosed()) return this.#active;
    const existing = [...this.#pages.keys()].find(page => !page.isClosed());
    if (existing !== undefined) {
      this.#active = existing;
      return existing;
    }
    const context = this.#context;
    if (context === null) throw new Error('Browser is not running.');
    const page = await context.newPage();
    this.#register(page);
    this.#active = page;
    return page;
  }

  async #cdpFor(page: Page): Promise<CDPSession> {
    const existing = this.#cdp.get(page);
    if (existing !== undefined) return existing;
    const context = this.#context;
    if (context === null) throw new Error('Browser is not running.');
    const session = await context.newCDPSession(page);
    this.#cdp.set(page, session);
    return session;
  }

  #register(page: Page): void {
    if (this.#pages.has(page)) return;
    const pageId = 'page_' + String(++this.#pageSeq);
    this.#pages.set(page, pageId);
    this.#meta.set(page, { url: page.url(), title: '' });
    page.on('console', (message: ConsoleMessage) => {
      this.#pushConsole(message.type(), message.text());
    });
    page.on('pageerror', error => {
      this.#pushConsole('pageerror', error.message);
    });
    page.on('close', () => {
      this.#pages.delete(page);
      this.#meta.delete(page);
      this.#cdp.delete(page);
      if (this.#active === page) {
        this.#active = [...this.#pages.keys()].find(candidate => !candidate.isClosed()) ?? null;
        if (this.#streaming) void this.#restartScreencast();
      }
    });
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) {
        this.#meta.set(page, { url: page.url(), title: this.#meta.get(page)?.title ?? '' });
      }
    });
  }

  #pushConsole(type: string, text: string): void {
    this.#console.push({ type, text: text.slice(0, 2000) });
    if (this.#console.length > MAX_CONSOLE_MESSAGES) this.#console.shift();
  }

  async #refreshMeta(): Promise<void> {
    for (const page of this.#pages.keys()) {
      if (page.isClosed()) continue;
      try {
        const title = await page.title();
        this.#meta.set(page, { url: page.url(), title });
      } catch {
        // Keep the previous metadata for an unloading page.
      }
    }
  }

  #findPage(pageId: string): Page | null {
    for (const [page, id] of this.#pages) {
      if (id === pageId && !page.isClosed()) return page;
    }
    return null;
  }

  #assertSelector(selector: string): void {
    if (selector.length === 0 || selector.length > 500) {
      throw new Error('Selector must be between 1 and 500 characters.');
    }
  }
}
