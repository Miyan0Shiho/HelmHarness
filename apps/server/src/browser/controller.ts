import { createHash } from 'node:crypto';
import type {
  BrowserClickOptions,
  BrowserControl,
  BrowserControllerState,
  BrowserCookieSummary,
  BrowserDownload,
  BrowserDriver,
  BrowserElementInfo,
  BrowserFrameProbe,
  BrowserModifier,
  BrowserObservation,
  BrowserPageState,
  BrowserScreencastFrame,
  BrowserScreenshot,
  BrowserScrollPosition,
  BrowserStreamStats,
  BrowserTab,
  BrowserTakeoverReport,
} from './types.ts';

const DEFAULT_DRAIN_TIMEOUT_MS = 5000;
const MAX_OBSERVED_TEXT = 20_000;

export type BrowserControlErrorCode =
  | 'closed'
  | 'not-launched'
  | 'human-control'
  | 'agent-control'
  | 'transitioning'
  | 'cancelled'
  | 'invalid-action'
  | 'stale-revision'
  | 'stale-page'
  | 'unknown-action';

export class BrowserControlError extends Error {
  readonly code: BrowserControlErrorCode;
  constructor(code: BrowserControlErrorCode, message: string) {
    super(message);
    this.name = 'BrowserControlError';
    this.code = code;
  }
}

interface InflightAction {
  readonly id: string;
  readonly label: string;
  readonly abort: AbortController;
  readonly done: Promise<void>;
  readonly resolveDone: () => void;
}

export interface BrowserControllerOptions {
  readonly driver: BrowserDriver;
  readonly drainTimeoutMs?: number;
  /** Continue revision numbers across a re-created controller for one Session. */
  readonly initialRevision?: number;
}

/** State reference a panel action was based on. */
export interface BrowserActionExpectation {
  readonly revision: number;
  readonly pageId?: string | null;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const MODIFIERS: readonly BrowserModifier[] = ['Alt', 'Control', 'Meta', 'Shift'];

function validateModifiers(modifiers: readonly BrowserModifier[]): void {
  for (const modifier of modifiers) {
    if (!MODIFIERS.includes(modifier)) {
      throw new BrowserControlError('invalid-action', 'Unknown modifier: ' + String(modifier) + '.');
    }
  }
}

function validateClickOptions(options: BrowserClickOptions): void {
  if (options.button !== undefined && options.button !== 'left' && options.button !== 'right' && options.button !== 'middle') {
    throw new BrowserControlError('invalid-action', 'Unknown pointer button.');
  }
  if (options.clickCount !== undefined && options.clickCount !== 1 && options.clickCount !== 2 && options.clickCount !== 3) {
    throw new BrowserControlError('invalid-action', 'clickCount must be 1, 2 or 3.');
  }
  if (options.modifiers !== undefined) validateModifiers(options.modifiers);
}

function validateDelta(value: number, name: string): void {
  if (!Number.isFinite(value) || Math.abs(value) > 10_000) {
    throw new BrowserControlError('invalid-action', name + ' is outside the supported range.');
  }
}

function validateNavigationUrl(value: string): void {
  if (value.length === 0 || value.length > 4096) {
    throw new BrowserControlError('invalid-action', 'URL length is invalid.');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new BrowserControlError('invalid-action', 'URL is not valid.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BrowserControlError('invalid-action', 'Only http and https URLs are supported.');
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new BrowserControlError('invalid-action', 'URLs must not contain credentials.');
  }
}

/**
 * Single owner of one controlled Chromium instance.
 *
 * State machine:
 *   agent -> draining -> human | closed(quarantined)
 *   human -> releasing -> agent | human
 *
 * Agent mutations require "agent"; human input requires "human". The
 * transition states accept neither, which closes the window where a human
 * could act on a page while an aborted agent action is still running. If an
 * action cannot be drained, the browser is closed instead of handed to the
 * human, so a late action can never share a live page with human input.
 */
export class BrowserController {
  readonly #driver: BrowserDriver;
  readonly #drainTimeoutMs: number;
  #control: BrowserControl = 'agent';
  #revision = 0;
  #closed = false;
  #launched = false;
  #inflight = new Map<string, InflightAction>();
  #actionSeq = 0;
  #frameListener: ((frame: BrowserScreencastFrame) => void) | null = null;
  #stream: BrowserStreamStats = { active: false, frames: 0, lastFrameAt: null, lastFrameBytes: null };
  #lastTakeover: BrowserTakeoverReport | null = null;
  #humanChain: Promise<void> = Promise.resolve();
  #launchPromise: Promise<void> | null = null;

  constructor(options: BrowserControllerOptions) {
    this.#driver = options.driver;
    this.#drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    this.#revision = options.initialRevision ?? 0;
  }

  get control(): BrowserControl {
    return this.#control;
  }

  get revision(): number {
    return this.#revision;
  }

  profileDirectory(): string {
    return this.#driver.profileDirectory();
  }

  state(): BrowserControllerState {
    return {
      control: this.#control,
      revision: this.#revision,
      closed: this.#closed,
      launched: this.#launched,
      inflight: [...this.#inflight.values()].map(action => action.label),
      stream: { ...this.#stream },
      lastTakeover: this.#lastTakeover,
    };
  }

  streamStats(): BrowserStreamStats {
    return { ...this.#stream };
  }

  async launch(): Promise<void> {
    this.#ensureOpen();
    if (this.#launched) return;
    if (this.#launchPromise !== null) return await this.#launchPromise;
    this.#launchPromise = (async () => {
      await this.#driver.launch();
      this.#launched = true;
      this.#revision += 1;
    })();
    try {
      await this.#launchPromise;
    } finally {
      this.#launchPromise = null;
    }
  }

  async snapshot(): Promise<{ readonly url: string; readonly title: string; readonly text: string }> {
    this.#ensureOpen();
    const snapshot = await this.#driver.snapshot();
    return {
      url: snapshot.url,
      title: snapshot.title,
      text: snapshot.text.slice(0, MAX_OBSERVED_TEXT),
    };
  }

  /** Read-only observation used by both the agent and the shared view. */
  async observe(): Promise<BrowserObservation> {
    this.#ensureOpen();
    if (!this.#launched) throw new BrowserControlError('not-launched', 'Browser was not launched.');
    const snapshot = await this.#driver.snapshot();
    const screenshot = await this.#driver.screenshot();
    const cookies = await this.#driver.cookies();
    return {
      url: snapshot.url,
      title: snapshot.title,
      text: snapshot.text.slice(0, MAX_OBSERVED_TEXT),
      tabs: snapshot.tabs,
      control: this.#control,
      revision: this.#revision,
      screenshot: {
        sha256: sha256(screenshot.bytes),
        bytes: screenshot.bytes.length,
        width: screenshot.width,
        height: screenshot.height,
      },
      stream: { ...this.#stream },
      cookies,
    };
  }

  async screenshot(): Promise<BrowserScreenshot & { readonly sha256: string }> {
    this.#ensureOpen();
    const screenshot = await this.#driver.screenshot();
    return { ...screenshot, sha256: sha256(screenshot.bytes) };
  }

  async navigate(url: string, signal?: AbortSignal): Promise<void> {
    await this.#agentAction('navigate', inner => this.#driver.navigate(url, inner), signal);
  }

  async click(selector: string, signal?: AbortSignal): Promise<void> {
    await this.#agentAction('click ' + selector, inner => this.#driver.click(selector, inner), signal);
  }

  async fill(selector: string, text: string, signal?: AbortSignal): Promise<void> {
    await this.#agentAction('fill ' + selector, inner => this.#driver.fill(selector, text, inner), signal);
  }

  async press(key: string, signal?: AbortSignal): Promise<void> {
    await this.#agentAction('press ' + key, inner => this.#driver.press(key, inner), signal);
  }

  async waitFor(selector: string, timeoutMs = 5000, signal?: AbortSignal): Promise<void> {
    await this.#agentAction('waitFor ' + selector, inner => this.#driver.waitFor(selector, timeoutMs, inner), signal, false);
  }

  async selectTab(pageId: string, signal?: AbortSignal): Promise<void> {
    await this.#agentAction('selectTab ' + pageId, async inner => {
      if (inner.aborted) throw new BrowserControlError('human-control', 'selectTab was aborted.');
      await this.#driver.selectTab(pageId);
    }, signal);
  }

  async newTab(url?: string, signal?: AbortSignal): Promise<string> {
    return await this.#agentAction('newTab', inner => this.#driver.openTab(url ?? null, inner), signal);
  }

  async closeTab(pageId: string, signal?: AbortSignal): Promise<void> {
    await this.#agentAction('closeTab ' + pageId, inner => {
      if (inner.aborted) throw new BrowserControlError('human-control', 'closeTab was aborted.');
      return this.#driver.closeTab(pageId);
    }, signal);
  }

  async history(direction: 'back' | 'forward' | 'reload', signal?: AbortSignal): Promise<string | null> {
    return await this.#agentAction('history ' + direction, inner => this.#driver.history(direction, inner), signal);
  }

  async scroll(deltaX: number, deltaY: number, signal?: AbortSignal): Promise<BrowserScrollPosition> {
    return await this.#agentAction('scroll ' + String(deltaX) + ',' + String(deltaY), inner =>
      this.#driver.scroll(deltaX, deltaY, inner), signal);
  }

  async locate(selector: string, limit = 10): Promise<readonly BrowserElementInfo[]> {
    this.#ensureOpen();
    return await this.#driver.locate(selector, limit);
  }

  downloads(): readonly BrowserDownload[] {
    this.#ensureOpen();
    return this.#driver.downloads();
  }

  tabs(): readonly BrowserTab[] {
    return this.#driver.tabs();
  }

  /** Metadata the service uses to bind frames to pageId + revision. */
  async pageState(): Promise<BrowserPageState> {
    this.#ensureOpen();
    const info = await this.#driver.pageInfo();
    return {
      revision: this.#revision,
      pageId: info.pageId,
      url: info.url,
      title: info.title,
      tabs: info.tabs,
      viewport: this.#driver.viewport(),
    };
  }

  async cookies(): Promise<readonly BrowserCookieSummary[]> {
    this.#ensureOpen();
    return await this.#driver.cookies();
  }

  async frames(): Promise<readonly BrowserFrameProbe[]> {
    this.#ensureOpen();
    return await this.#driver.frames();
  }

  consoleTail(): readonly { readonly type: string; readonly text: string }[] {
    return this.#driver.consoleTail();
  }

  async elementCenter(selector: string): Promise<{ readonly x: number; readonly y: number }> {
    this.#ensureOpen();
    return await this.#driver.elementCenter(selector);
  }

  /**
   * Human action API. Every method requires control "human", rejects during
   * draining/releasing, validates boundaries before touching the page and is
   * serialized through one queue so two panel inputs cannot interleave.
   *
   * `expected` is the state the panel acted on. It is re-checked immediately
   * before dispatch, not only when the action was queued, so a stale revision
   * or page never reaches Playwright.
   */
  async humanNavigate(url: string, expected?: BrowserActionExpectation): Promise<BrowserPageState> {
    validateNavigationUrl(url);
    return await this.#humanAction('humanNavigate', expected, async signal => {
      await this.#driver.navigate(url, signal);
    });
  }

  async humanHistory(
    direction: 'back' | 'forward' | 'reload',
    expected?: BrowserActionExpectation,
  ): Promise<BrowserPageState> {
    if (direction !== 'back' && direction !== 'forward' && direction !== 'reload') {
      throw new BrowserControlError('invalid-action', 'Unknown history direction.');
    }
    return await this.#humanAction('humanHistory', expected, async signal => {
      await this.#driver.history(direction, signal);
    });
  }

  async humanNewTab(url?: string, expected?: BrowserActionExpectation): Promise<BrowserPageState> {
    if (url !== undefined) validateNavigationUrl(url);
    return await this.#humanAction('humanNewTab', expected, async signal => {
      await this.#driver.openTab(url ?? null, signal);
    });
  }

  async humanCloseTab(pageId: string, expected?: BrowserActionExpectation): Promise<BrowserPageState> {
    if (pageId.length === 0 || pageId.length > 100) {
      throw new BrowserControlError('invalid-action', 'Invalid tab id.');
    }
    if (!this.#driver.tabs().some(tab => tab.pageId === pageId)) {
      throw new BrowserControlError('invalid-action', 'Unknown tab: ' + pageId + '.');
    }
    return await this.#humanAction('humanCloseTab', expected, async () => {
      await this.#driver.closeTab(pageId);
    });
  }

  async humanSelectTab(pageId: string, expected?: BrowserActionExpectation): Promise<BrowserPageState> {
    if (pageId.length === 0 || pageId.length > 100) {
      throw new BrowserControlError('invalid-action', 'Invalid tab id.');
    }
    if (!this.#driver.tabs().some(tab => tab.pageId === pageId)) {
      throw new BrowserControlError('invalid-action', 'Unknown tab: ' + pageId + '.');
    }
    return await this.#humanAction('humanSelectTab', expected, async () => {
      await this.#driver.selectTab(pageId);
    });
  }

  async humanClick(
    x: number,
    y: number,
    options: BrowserClickOptions = {},
    expected?: BrowserActionExpectation,
  ): Promise<BrowserPageState> {
    this.#validatePoint(x, y, 'click');
    validateClickOptions(options);
    return await this.#humanAction('humanClick', expected, async () => {
      await this.#driver.humanClick(x, y, options);
    });
  }

  async humanType(text: string, expected?: BrowserActionExpectation): Promise<BrowserPageState> {
    if (text.length > 20_000) throw new BrowserControlError('invalid-action', 'Typed text exceeds 20000 characters.');
    return await this.#humanAction('humanType', expected, async () => {
      await this.#driver.humanType(text);
    });
  }

  async humanKey(
    key: string,
    modifiers: readonly BrowserModifier[] = [],
    expected?: BrowserActionExpectation,
  ): Promise<BrowserPageState> {
    if (key.length === 0 || key.length > 50) throw new BrowserControlError('invalid-action', 'Invalid key.');
    validateModifiers(modifiers);
    return await this.#humanAction('humanKey', expected, async () => {
      await this.#driver.humanKey(key, modifiers);
    });
  }

  async humanScroll(
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
    expected?: BrowserActionExpectation,
  ): Promise<BrowserPageState> {
    this.#validatePoint(x, y, 'scroll');
    validateDelta(deltaX, 'deltaX');
    validateDelta(deltaY, 'deltaY');
    return await this.#humanAction('humanScroll', expected, async () => {
      await this.#driver.humanScroll(x, y, deltaX, deltaY);
    });
  }

  async startStreaming(listener?: (frame: BrowserScreencastFrame) => void): Promise<BrowserStreamStats> {
    this.#ensureOpen();
    if (listener !== undefined) this.#frameListener = listener;
    if (this.#stream.active) return this.streamStats();
    await this.#driver.startScreencast(frame => {
      if (this.#closed) return;
      if (this.#control === 'draining' || this.#control === 'releasing') return;
      // A late frame from a tab that is no longer active must never be
      // stamped with the current page identity.
      const active = this.#driver.tabs().find(tab => tab.active);
      if (active === undefined || active.pageId !== frame.pageId) return;
      this.#stream = {
        active: true,
        frames: this.#stream.frames + 1,
        lastFrameAt: frame.capturedAt,
        lastFrameBytes: frame.bytes.length,
      };
      this.#frameListener?.(frame);
    });
    this.#stream = { ...this.#stream, active: true };
    return this.streamStats();
  }

  async stopStreaming(): Promise<void> {
    if (!this.#stream.active) return;
    await this.#driver.stopScreencast();
    this.#stream = { ...this.#stream, active: false };
  }

  /**
   * Stop agent control and hand the page to the human.
   *
   * The controller first enters "draining" (neither side may act), aborts every
   * in-flight action and waits for it to settle. Only a completed drain moves
   * to "human". If the drain times out, the browser is closed and the report
   * says quarantined, because a live page with a late agent action must never
   * become a human input surface.
   */
  async takeover(reason: string): Promise<BrowserTakeoverReport> {
    this.#ensureOpen();
    const startedAt = Date.now();
    if (this.#control === 'draining' || this.#control === 'releasing') {
      throw new BrowserControlError('transitioning', 'Control transition is already in progress.');
    }
    if (this.#control === 'human') {
      const report: BrowserTakeoverReport = {
        reason, aborted: 0, drained: true, quarantined: false, remainingActions: [], tookMs: 0,
      };
      this.#lastTakeover = report;
      return report;
    }

    this.#control = 'draining';
    this.#revision += 1;
    const victims = [...this.#inflight.values()];
    for (const action of victims) {
      action.abort.abort(new BrowserControlError('human-control', 'Human took control: ' + reason));
    }
    const drained = victims.length === 0 ? true : await this.#waitForDrain(victims);
    let quarantined = false;
    if (drained) {
      this.#control = 'human';
      this.#revision += 1;
    } else {
      // A late agent action still owns the page. Close the instance so the
      // human cannot share it; a fresh controller is the recovery path.
      quarantined = true;
      this.#closed = true;
      this.#revision += 1;
      try {
        await this.#driver.close();
      } catch {
        // The report still says quarantined; the browser is not reused.
      }
      this.#inflight.clear();
      this.#stream = { ...this.#stream, active: false };
    }
    const report: BrowserTakeoverReport = {
      reason,
      aborted: victims.length,
      drained,
      quarantined,
      remainingActions: [...this.#inflight.values()].map(action => action.label),
      tookMs: Date.now() - startedAt,
    };
    this.#lastTakeover = report;
    return report;
  }

  /**
   * Re-observe the page and only then switch to agent control atomically.
   * During observation the state is "releasing", so neither agent tools nor
   * human input are accepted. Failure restores human control.
   */
  async release(): Promise<BrowserObservation> {
    this.#ensureOpen();
    if (this.#control !== 'human') {
      const code = this.#control === 'agent' ? 'human-control' : 'transitioning';
      throw new BrowserControlError(code, 'Release requires human control.');
    }
    this.#control = 'releasing';
    this.#revision += 1;

    // Human actions have the same late-side-effect problem as agent actions.
    // Drain them before observing, otherwise a queued navigation or click can
    // land after the Agent already resumed on the same page.
    const victims = [...this.#inflight.values()];
    for (const action of victims) {
      action.abort.abort(new BrowserControlError('transitioning', 'Release interrupted an in-flight human action.'));
    }
    const drained = victims.length === 0 ? true : await this.#waitForDrain(victims);
    if (!drained) {
      this.#closed = true;
      this.#revision += 1;
      try {
        await this.#driver.close();
      } catch {
        // The browser is unusable either way; report the quarantine as closed.
      }
      this.#inflight.clear();
      this.#stream = { ...this.#stream, active: false };
      throw new BrowserControlError('closed', 'Human actions did not drain; browser was quarantined.');
    }

    let observation: BrowserObservation;
    try {
      observation = await this.observe();
    } catch (error) {
      this.#control = 'human';
      this.#revision += 1;
      throw error;
    }
    this.#control = 'agent';
    this.#revision += 1;
    return { ...observation, control: 'agent', revision: this.#revision };
  }

  async resizeViewport(width: number, height: number): Promise<BrowserPageState> {
    this.#ensureOpen();
    if (!this.#launched) throw new BrowserControlError('not-launched', 'Browser was not launched.');
    if (this.#control === 'draining' || this.#control === 'releasing') {
      throw new BrowserControlError('transitioning', 'Viewport resize cannot run during control handover.');
    }
    const clampedW = Math.max(320, Math.min(1920, Math.round(width)));
    const clampedH = Math.max(240, Math.min(1200, Math.round(height)));
    const current = this.#driver.viewport();
    if (current.width === clampedW && current.height === clampedH) {
      return await this.pageState();
    }
    if (this.#driver.resizeViewport) {
      await this.#driver.resizeViewport(clampedW, clampedH);
      this.#revision += 1;
    }
    return await this.pageState();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#control = 'draining';
    this.#revision += 1;
    const victims = [...this.#inflight.values()];
    for (const action of victims) {
      action.abort.abort(new BrowserControlError('closed', 'Browser is closing.'));
    }
    if (victims.length > 0) await this.#waitForDrain(victims);
    this.#inflight.clear();
    try {
      await this.#driver.stopScreencast();
    } catch {
      // Closing the context also stops the screencast; do not mask the close.
    }
    await this.#driver.close();
    this.#stream = { ...this.#stream, active: false };
  }

  async #waitForDrain(victims: readonly InflightAction[]): Promise<boolean> {
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), this.#drainTimeoutMs);
      timer.unref();
    });
    const settled = Promise.all(victims.map(action => action.done)).then(() => true);
    try {
      return await Promise.race([settled, timeout]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  #assertHuman(operation: string): void {
    this.#ensureOpen();
    if (this.#control !== 'human') {
      const code = this.#control === 'agent' ? 'agent-control' : 'transitioning';
      throw new BrowserControlError(code, operation + ' requires human control (current: ' + this.#control + ').');
    }
  }

  #ensureOpen(): void {
    if (this.#closed) throw new BrowserControlError('closed', 'Browser has been closed.');
  }

  #humanAction(
    label: string,
    expected: BrowserActionExpectation | undefined,
    operation: (signal: AbortSignal) => Promise<void>,
  ): Promise<BrowserPageState> {
    this.#ensureOpen();
    this.#assertHuman(label);
    const run = this.#humanChain.then(async () => {
      this.#assertHuman(label);
      await this.#assertExpectation(label, expected);
      const id = 'human_' + String(++this.#actionSeq);
      const internal = new AbortController();
      let resolveDone: () => void = () => {};
      const done = new Promise<void>(resolve => {
        resolveDone = resolve;
      });
      const entry: InflightAction = { id, label, abort: internal, done, resolveDone };
      this.#inflight.set(id, entry);
      try {
        await operation(internal.signal);
        if (internal.signal.aborted) {
          throw new BrowserControlError('transitioning', label + ' was interrupted by control handover.');
        }
        this.#revision += 1;
        return await this.pageState();
      } catch (error) {
        if (internal.signal.aborted && !(error instanceof BrowserControlError)) {
          throw new BrowserControlError('transitioning', label + ' was interrupted by control handover.');
        }
        throw error;
      } finally {
        this.#inflight.delete(id);
        resolveDone();
      }
    });
    this.#humanChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async #assertExpectation(label: string, expected: BrowserActionExpectation | undefined): Promise<void> {
    if (expected === undefined) return;
    if (expected.revision !== this.#revision) {
      throw new BrowserControlError(
        'stale-revision',
        label + ' expected revision ' + String(expected.revision) + ' but current is ' + String(this.#revision) + '.',
      );
    }
    if (expected.pageId !== undefined) {
      const info = await this.#driver.pageInfo();
      if (info.pageId !== expected.pageId) {
        throw new BrowserControlError(
          'stale-page',
          label + ' expected page ' + String(expected.pageId) + ' but current is ' + String(info.pageId) + '.',
        );
      }
    }
  }

  #validatePoint(x: number, y: number, operation: string): void {
    const size = this.#driver.viewport();
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new BrowserControlError('invalid-action', operation + ' coordinates must be finite.');
    }
    if (x < 0 || y < 0 || x > size.width || y > size.height) {
      throw new BrowserControlError('invalid-action', operation + ' coordinates are outside the viewport.');
    }
  }

  async #agentAction<T>(
    label: string,
    action: (signal: AbortSignal) => Promise<T>,
    externalSignal?: AbortSignal,
    mutates = true,
  ): Promise<T> {
    this.#ensureOpen();
    if (!this.#launched) throw new BrowserControlError('not-launched', 'Browser was not launched.');
    if (externalSignal?.aborted === true) {
      throw new BrowserControlError('cancelled', label + ' was cancelled before it started.');
    }
    if (this.#control !== 'agent') {
      const code = this.#control === 'human' ? 'human-control' : 'transitioning';
      throw new BrowserControlError(code, label + ' was rejected because control is ' + this.#control + '.');
    }
    const id = 'action_' + String(++this.#actionSeq);
    const internal = new AbortController();
    const signal = externalSignal === undefined
      ? internal.signal
      : AbortSignal.any([internal.signal, externalSignal]);
    let resolveDone: () => void = () => {};
    const done = new Promise<void>(resolve => {
      resolveDone = resolve;
    });
    const entry: InflightAction = { id, label, abort: internal, done, resolveDone };
    this.#inflight.set(id, entry);
    try {
      const result = await action(signal);
      if (signal.aborted) {
        if (internal.signal.aborted) {
          throw new BrowserControlError('human-control', label + ' was interrupted by human takeover.');
        }
        throw new BrowserControlError('cancelled', label + ' was cancelled by the run.');
      }
      if (mutates) this.#revision += 1;
      return result;
    } catch (error) {
      if (signal.aborted && !(error instanceof BrowserControlError)) {
        if (internal.signal.aborted) {
          throw new BrowserControlError('human-control', label + ' was interrupted by human takeover.');
        }
        throw new BrowserControlError('cancelled', label + ' was cancelled by the run.');
      }
      throw error;
    } finally {
      this.#inflight.delete(id);
      resolveDone();
    }
  }
}
