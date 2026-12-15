import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserContext, CDPSession, ConsoleMessage, Download, Page } from 'playwright';
import type {
  BrowserClickOptions,
  BrowserCookieSummary,
  BrowserDownload,
  BrowserDriver,
  BrowserElementInfo,
  BrowserFrameProbe,
  BrowserModifier,
  BrowserPageInfo,
  BrowserScreencastFrame,
  BrowserScreenshot,
  BrowserScrollPosition,
  BrowserSnapshot,
  BrowserTab,
} from './types.ts';

const MAX_CONSOLE_MESSAGES = 300;
const MAX_TEXT_CHARS = 20_000;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;
const LOCATE_ATTRIBUTES = new Set([
  'id', 'class', 'name', 'type', 'role', 'href', 'title', 'placeholder',
  'aria-label', 'alt', 'src', 'rel', 'target', 'disabled', 'checked', 'selected',
]);

export interface PlaywrightDriverOptions {
  readonly headless?: boolean;
  /** Playwright browser channel; defaults to 'chrome' with automatic fallback to bundled Chromium. */
  readonly channel?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  /** Optional persistent profile directory (preserved across close when provided). */
  readonly profileDir?: string;
  /** Optional browser locale (defaults to 'zh-CN,zh;q=0.9,en-US;q=0.8' via 'zh-CN' or caller choice). */
  readonly locale?: string;
  /** Notified whenever a popup/new tab opens or closes so BrowserSession publishes immediately. */
  readonly onPageChange?: () => void;
}

interface ScreencastEvent {
  readonly data: string;
  readonly sessionId: number;
  /** CDP Page.screencastFrame metadata; timestamp is epoch seconds. */
  readonly metadata?: { readonly timestamp?: number };
}

/**
 * Capture time must not be confused with the time this process received the
 * event. When CDP omits metadata, return 0 so the consumer can reject the
 * frame as unattributable instead of guessing.
 */
function captureTime(event: ScreencastEvent): number {
  const seconds = event.metadata?.timestamp;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.round(seconds * 1000);
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function modifierMask(modifiers: readonly BrowserModifier[]): number {
  let mask = 0;
  if (modifiers.includes('Alt')) mask |= 1;
  if (modifiers.includes('Control')) mask |= 2;
  if (modifiers.includes('Meta')) mask |= 4;
  if (modifiers.includes('Shift')) mask |= 8;
  return mask;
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
  #viewport: { width: number; height: number };
  #context: BrowserContext | null = null;
  #profile: string | null = null;
  #ownsProfile = true;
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
  #downloadsDir: string | null = null;
  #downloads: BrowserDownload[] = [];
  #downloadSeq = 0;

  constructor(options: PlaywrightDriverOptions = {}) {
    this.#options = options;
    this.#viewport = { ...(options.viewport ?? DEFAULT_VIEWPORT) };
  }

  async launch(): Promise<void> {
    if (this.#launched) return;
    if (this.#closed) throw new Error('Browser driver has been closed.');
    const { chromium } = await import('playwright');
    if (this.#options.profileDir !== undefined) {
      this.#profile = this.#options.profileDir;
      this.#ownsProfile = false;
    } else {
      this.#profile = mkdtempSync(join(tmpdir(), 'helmharness-browser-'));
      this.#ownsProfile = true;
    }
    this.#downloadsDir = mkdtempSync(join(tmpdir(), 'helmharness-browser-downloads-'));
    const launchOpts = {
      headless: this.#options.headless ?? true,
      viewport: this.#viewport,
      deviceScaleFactor: 1,
      locale: this.#options.locale ?? 'en-US',
      timezoneId: 'UTC',
      acceptDownloads: true,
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
    };
    let context: BrowserContext;
    try {
      context = await chromium.launchPersistentContext(this.#profile, {
        ...launchOpts,
        channel: this.#options.channel ?? 'chrome',
      });
    } catch {
      // Fallback to Playwright's bundled Chromium if system Google Chrome isn't installed.
      context = await chromium.launchPersistentContext(this.#profile, launchOpts);
    }
    this.#context = context;
    context.on('download', download => {
      void this.#captureDownload(download);
    });
    context.on('page', page => {
      this.#register(page);
      this.#active = page;
      void this.#refreshMeta();
      if (this.#streaming) void this.#restartScreencast().catch(() => {});
      this.#options.onPageChange?.();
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
    return { ...this.#viewport };
  }

  async resizeViewport(width: number, height: number): Promise<void> {
    const clampedWidth = Math.max(320, Math.min(1920, Math.round(width)));
    const clampedHeight = Math.max(240, Math.min(1200, Math.round(height)));
    if (this.#viewport.width === clampedWidth && this.#viewport.height === clampedHeight) return;
    this.#viewport = { width: clampedWidth, height: clampedHeight };
    if (!this.#launched || this.#closed) return;
    for (const page of this.#pages.keys()) {
      if (page.isClosed()) continue;
      try {
        await page.setViewportSize({ width: clampedWidth, height: clampedHeight });
      } catch {
        // Ignore pages closing concurrently.
      }
    }
    if (this.#streaming) {
      await this.#restartScreencast();
    }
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

  async pageInfo(): Promise<BrowserPageInfo> {
    await this.#refreshMeta();
    const tabs = this.tabs();
    const active = tabs.find(tab => tab.active);
    return {
      pageId: active?.pageId ?? null,
      url: active?.url ?? '',
      title: active?.title ?? '',
      tabs,
    };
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
    // Playwright pointer actions cannot be aborted mid-flight. Do not race
    // them against the signal: a Promise.race would report interruption while
    // the click could still land later. The controller awaits this promise and
    // drains it before handover, or quarantines the context on timeout.
    await page.locator(selector).first().click({ timeout: 5000 });
  }

  async fill(selector: string, text: string, signal: AbortSignal): Promise<void> {
    this.#assertSelector(selector);
    await this.waitFor(selector, 5000, signal);
    if (signal.aborted) throw abortError(signal);
    const page = await this.#ensurePage();
    // Playwright pointer actions cannot be aborted mid-flight. Do not race
    // them against the signal: a Promise.race would report interruption while
    // the click could still land later. The controller awaits this promise and
    // drains it before handover, or quarantines the context on timeout.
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

  async openTab(url: string | null, signal: AbortSignal): Promise<string> {
    const context = this.#context;
    if (context === null) throw new Error('Browser is not running.');
    if (signal.aborted) throw abortError(signal);
    const page = await context.newPage();
    this.#register(page);
    this.#active = page;
    if (url !== null) {
      try {
        await this.navigate(url, signal);
      } catch (error) {
        await page.close().catch(() => {});
        throw error;
      }
    }
    await this.#refreshMeta();
    if (this.#streaming) await this.#restartScreencast();
    const pageId = this.#pages.get(page);
    if (pageId === undefined) throw new Error('New tab was not registered.');
    return pageId;
  }

  async closeTab(pageId: string): Promise<void> {
    const page = this.#findPage(pageId);
    if (page === null) throw new Error('Unknown browser tab: ' + pageId + '.');
    await page.close();
    const next = [...this.#pages.keys()].find(candidate => !candidate.isClosed());
    this.#active = next ?? null;
    await this.#refreshMeta();
  }

  async history(direction: 'back' | 'forward' | 'reload', signal: AbortSignal): Promise<string | null> {
    const page = await this.#ensurePage();
    const cdp = await this.#cdpFor(page);
    const stopLoading = () => {
      void cdp.send('Page.stopLoading').catch(() => {});
    };
    signal.addEventListener('abort', stopLoading, { once: true });
    try {
      if (signal.aborted) throw abortError(signal);
      if (direction === 'reload') {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 });
      } else if (direction === 'back') {
        const response = await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 });
        if (response === null) return null;
      } else {
        const response = await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15_000 });
        if (response === null) return null;
      }
      if (signal.aborted) throw abortError(signal);
      await this.#refreshMeta();
      return page.url();
    } finally {
      signal.removeEventListener('abort', stopLoading);
    }
  }

  async scroll(deltaX: number, deltaY: number, signal: AbortSignal): Promise<BrowserScrollPosition> {
    const page = await this.#ensurePage();
    if (signal.aborted) throw abortError(signal);
    const size = page.viewportSize() ?? this.viewport();
    const cdp = await this.#cdpFor(page);
    const x = size.width / 2;
    const y = size.height / 2;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x, y, deltaX, deltaY,
    });
    await delay(120);
    const position = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
    return position;
  }

  async locate(selector: string, limit: number): Promise<readonly BrowserElementInfo[]> {
    this.#assertSelector(selector);
    const page = await this.#ensurePage();
    const locator = page.locator(selector);
    const count = await locator.count();
    const take = Math.min(count, Math.max(0, Math.min(limit, 50)));
    const results: BrowserElementInfo[] = [];
    for (let index = 0; index < take; index += 1) {
      const element = locator.nth(index);
      const info = await element.evaluate((node, allowed) => {
        const el = node as HTMLElement;
        const names = new Set(allowed);
        const attributes: Record<string, string> = {};
        for (const attribute of Array.from(el.attributes)) {
          if (names.has(attribute.name)) attributes[attribute.name] = attribute.value;
        }
        const style = window.getComputedStyle(el);
        const visible = style.display !== 'none' && style.visibility !== 'hidden'
          && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0);
        return {
          tag: el.tagName.toLowerCase(),
          text: (el.innerText ?? '').trim().slice(0, 500),
          attributes,
          visible,
        };
      }, [...LOCATE_ATTRIBUTES]);
      const box = await element.boundingBox();
      results.push({ ...info, box });
    }
    return results;
  }

  downloads(): readonly BrowserDownload[] {
    return this.#downloads.slice();
  }

  async #captureDownload(download: Download): Promise<void> {
    const directory = this.#downloadsDir;
    if (directory === null) return;
    const id = 'download_' + String(++this.#downloadSeq);
    const suggested = download.suggestedFilename().length > 0 ? download.suggestedFilename() : 'download';
    const safe = suggested.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'download';
    const path = join(directory, id + '-' + safe);
    let failure: string | null = null;
    let bytes = 0;
    try {
      await download.saveAs(path);
      bytes = statSync(path).size;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    this.#downloads.push({
      id,
      filename: suggested,
      url: download.url(),
      path,
      bytes,
      failure,
      completedAt: Date.now(),
    });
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

  async humanClick(x: number, y: number, options: BrowserClickOptions): Promise<void> {
    const page = await this.#ensurePage();
    const size = page.viewportSize() ?? this.viewport();
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > size.width || y > size.height) {
      throw new Error('Human click is outside the browser viewport.');
    }
    const button = options.button ?? 'left';
    const count = options.clickCount ?? 1;
    const modifiers = modifierMask(options.modifiers ?? []);
    const cdp = await this.#cdpFor(page);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', modifiers });
    for (let press = 1; press <= count; press += 1) {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button, clickCount: press, modifiers,
      });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button, clickCount: press, modifiers,
      });
    }
  }

  async humanType(text: string): Promise<void> {
    if (text.length === 0) return;
    const page = await this.#ensurePage();
    const cdp = await this.#cdpFor(page);
    // Input.insertText delivers full CJK/IME/pasted strings in a single CDP round-trip.
    await cdp.send('Input.insertText', { text });
  }

  async humanKey(key: string, modifiers: readonly BrowserModifier[]): Promise<void> {
    const page = await this.#ensurePage();
    const cdp = await this.#cdpFor(page);
    const mask = modifierMask(modifiers);
    const characterInput = modifiers.every(modifier => modifier === 'Shift');
    const map: Record<string, { code: string; vk: number }> = {
      Enter: { code: 'Enter', vk: 13 },
      Tab: { code: 'Tab', vk: 9 },
      Escape: { code: 'Escape', vk: 27 },
      Backspace: { code: 'Backspace', vk: 8 },
      Delete: { code: 'Delete', vk: 46 },
      ArrowLeft: { code: 'ArrowLeft', vk: 37 },
      ArrowUp: { code: 'ArrowUp', vk: 38 },
      ArrowRight: { code: 'ArrowRight', vk: 39 },
      ArrowDown: { code: 'ArrowDown', vk: 40 },
      Home: { code: 'Home', vk: 36 },
      End: { code: 'End', vk: 35 },
      PageUp: { code: 'PageUp', vk: 33 },
      PageDown: { code: 'PageDown', vk: 34 },
      ' ': { code: 'Space', vk: 32 },
    };
    const entry = map[key];
    if (entry !== undefined) {
      // Match Playwright's key descriptions: Enter/Space carry characters, shortcuts do not.
      const text = characterInput ? key === 'Enter' ? '\r' : key === ' ' ? ' ' : '' : '';
      await cdp.send('Input.dispatchKeyEvent', {
        type: text === '' ? 'rawKeyDown' : 'keyDown', key, code: entry.code, modifiers: mask,
        text, unmodifiedText: text,
        windowsVirtualKeyCode: entry.vk, nativeVirtualKeyCode: entry.vk,
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key, code: entry.code, modifiers: mask,
        windowsVirtualKeyCode: entry.vk, nativeVirtualKeyCode: entry.vk,
      });
      return;
    }
    if ([...key].length !== 1) throw new Error('Unsupported human key: ' + key + '.');
    const upper = key.toUpperCase();
    const code = /[A-Z]/u.test(upper)
      ? 'Key' + upper
      : /[0-9]/u.test(key) ? 'Digit' + key : '';
    const vk = upper.charCodeAt(0);
    const text = characterInput ? key : '';
    await cdp.send('Input.dispatchKeyEvent', {
      type: text === '' ? 'rawKeyDown' : 'keyDown', key, code, modifiers: mask, text, unmodifiedText: text,
      windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key, code, modifiers: mask,
      windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
    });
  }

  async humanScroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    const page = await this.#ensurePage();
    const size = page.viewportSize() ?? this.viewport();
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > size.width || y > size.height) {
      throw new Error('Human scroll is outside the browser viewport.');
    }
    const cdp = await this.#cdpFor(page);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x, y, deltaX, deltaY,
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
      if (this.#ownsProfile) {
        try {
          rmSync(this.#profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // Best effort: the evidence records whether the directory was removed.
        }
      }
      this.#profile = null;
    }
    if (this.#downloadsDir !== null) {
      try {
        rmSync(this.#downloadsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Best effort; downloads are temporary by design.
      }
      this.#downloadsDir = null;
    }
  }

  async #restartScreencast(): Promise<void> {
    if (!this.#streaming || this.#closed || this.#context === null) return;
    await this.#stopCdpScreencast();
    const page = await this.#ensurePage();
    const cdp = await this.#cdpFor(page);
    const handler = (event: ScreencastEvent): void => {
      const frame: BrowserScreencastFrame = {
        pageId: this.#pages.get(page) ?? 'unknown',
        mimeType: 'image/jpeg',
        bytes: Buffer.from(event.data, 'base64'),
        capturedAt: captureTime(event),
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
    page.on('dialog', dialog => {
      this.#pushConsole('dialog', `${dialog.type()}: ${dialog.message()}`);
      void dialog.dismiss().catch(() => {});
    });
    page.on('close', () => {
      this.#pages.delete(page);
      this.#meta.delete(page);
      this.#cdp.delete(page);
      if (this.#active === page) {
        this.#active = [...this.#pages.keys()].find(candidate => !candidate.isClosed()) ?? null;
        if (this.#streaming) void this.#restartScreencast().catch(() => {});
      }
      this.#options.onPageChange?.();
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
