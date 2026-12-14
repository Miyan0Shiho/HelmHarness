/**
 * Browser ownership boundary for the in-app browser.
 *
 * The controller below is the only component allowed to drive the Chromium
 * instance. It deliberately does not know about Playwright, HTTP or the DSH
 * wire: the driver port keeps the browser engine replaceable and lets tests
 * exercise takeover/cleanup semantics without launching a real browser.
 */

export type BrowserControl = 'agent' | 'human' | 'draining' | 'releasing';

export type BrowserPointerButton = 'left' | 'right' | 'middle';
export type BrowserModifier = 'Alt' | 'Control' | 'Meta' | 'Shift';

export interface BrowserClickOptions {
  readonly button?: BrowserPointerButton;
  readonly clickCount?: 1 | 2 | 3;
  readonly modifiers?: readonly BrowserModifier[];
}

export interface BrowserPageState {
  readonly revision: number;
  readonly pageId: string | null;
  readonly url: string;
  readonly title: string;
  readonly tabs: readonly BrowserTab[];
  readonly viewport: { readonly width: number; readonly height: number };
}

export interface BrowserPageInfo {
  readonly pageId: string | null;
  readonly url: string;
  readonly title: string;
  readonly tabs: readonly BrowserTab[];
}

export interface BrowserTab {
  readonly pageId: string;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
}

export interface BrowserSnapshot {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly tabs: readonly BrowserTab[];
}

export interface BrowserCookieSummary {
  readonly name: string;
  readonly domain: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly session: boolean;
  /** Short digest of the value; the value itself never leaves the driver. */
  readonly valueDigest: string;
}

export interface BrowserElementInfo {
  readonly tag: string;
  readonly text: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  readonly visible: boolean;
}

export interface BrowserScrollPosition {
  readonly x: number;
  readonly y: number;
}

export interface BrowserDownload {
  readonly id: string;
  readonly filename: string;
  readonly url: string;
  readonly path: string;
  readonly bytes: number;
  readonly failure: string | null;
  readonly completedAt: number;
}

export interface BrowserScreenshot {
  readonly bytes: Buffer;
  readonly width: number;
  readonly height: number;
}

export interface BrowserFrameProbe {
  readonly url: string;
  readonly main: boolean;
  /** Body text when the frame is same-origin readable; null when blocked/cross-origin. */
  readonly bodyText: string | null;
}

export interface BrowserScreencastFrame {
  readonly pageId: string;
  readonly mimeType: string;
  readonly bytes: Buffer;
  readonly capturedAt: number;
}

export interface BrowserStreamStats {
  readonly active: boolean;
  readonly frames: number;
  readonly lastFrameAt: number | null;
  readonly lastFrameBytes: number | null;
}

export interface BrowserObservation extends BrowserSnapshot {
  readonly control: BrowserControl;
  readonly revision: number;
  readonly screenshot: {
    readonly sha256: string;
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
  };
  readonly stream: BrowserStreamStats;
  readonly cookies: readonly BrowserCookieSummary[];
}

export interface BrowserControllerState {
  readonly control: BrowserControl;
  readonly revision: number;
  readonly closed: boolean;
  readonly launched: boolean;
  readonly inflight: readonly string[];
  readonly stream: BrowserStreamStats;
  readonly lastTakeover: BrowserTakeoverReport | null;
}

export interface BrowserTakeoverReport {
  readonly reason: string;
  readonly aborted: number;
  readonly drained: boolean;
  /** True when the controller closed the browser because the drain timed out. */
  readonly quarantined: boolean;
  readonly remainingActions: readonly string[];
  readonly tookMs: number;
}

/**
 * Engine port. Implementations must never fall back to a user's personal
 * browser/profile; the profile directory is expected to be a fresh directory
 * owned by the driver and removed on close.
 */
export interface BrowserDriver {
  launch(): Promise<void>;
  close(): Promise<void>;
  closed(): boolean;
  profileDirectory(): string;
  viewport(): { readonly width: number; readonly height: number };
  resizeViewport?(width: number, height: number): Promise<void>;

  snapshot(): Promise<BrowserSnapshot>;
  screenshot(): Promise<BrowserScreenshot>;
  frames(): Promise<readonly BrowserFrameProbe[]>;
  consoleTail(): readonly { readonly type: string; readonly text: string }[];

  navigate(url: string, signal: AbortSignal): Promise<void>;
  click(selector: string, signal: AbortSignal): Promise<void>;
  fill(selector: string, text: string, signal: AbortSignal): Promise<void>;
  press(key: string, signal: AbortSignal): Promise<void>;
  waitFor(selector: string, timeoutMs: number, signal: AbortSignal): Promise<void>;

  tabs(): readonly BrowserTab[];
  selectTab(pageId: string): Promise<void>;
  openTab(url: string | null, signal: AbortSignal): Promise<string>;
  closeTab(pageId: string): Promise<void>;
  history(direction: 'back' | 'forward' | 'reload', signal: AbortSignal): Promise<string | null>;
  cookies(): Promise<readonly BrowserCookieSummary[]>;

  scroll(deltaX: number, deltaY: number, signal: AbortSignal): Promise<BrowserScrollPosition>;
  locate(selector: string, limit: number): Promise<readonly BrowserElementInfo[]>;
  downloads(): readonly BrowserDownload[];

  pageInfo(): Promise<BrowserPageInfo>;
  elementCenter(selector: string): Promise<{ readonly x: number; readonly y: number }>;
  humanClick(x: number, y: number, options: BrowserClickOptions): Promise<void>;
  humanType(text: string): Promise<void>;
  humanKey(key: string, modifiers: readonly BrowserModifier[]): Promise<void>;
  humanScroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void>;

  startScreencast(onFrame: (frame: BrowserScreencastFrame) => void): Promise<void>;
  stopScreencast(): Promise<void>;
}
