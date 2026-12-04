import { createHash } from 'node:crypto';
import type {
  BrowserControl,
  BrowserControllerState,
  BrowserCookieSummary,
  BrowserDownload,
  BrowserDriver,
  BrowserElementInfo,
  BrowserFrameProbe,
  BrowserObservation,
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
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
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

  constructor(options: BrowserControllerOptions) {
    this.#driver = options.driver;
    this.#drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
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
    await this.#driver.launch();
    this.#launched = true;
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

  async navigate(url: string): Promise<void> {
    await this.#agentAction('navigate', signal => this.#driver.navigate(url, signal));
  }

  async click(selector: string): Promise<void> {
    await this.#agentAction('click ' + selector, signal => this.#driver.click(selector, signal));
  }

  async fill(selector: string, text: string): Promise<void> {
    await this.#agentAction('fill ' + selector, signal => this.#driver.fill(selector, text, signal));
  }

  async press(key: string): Promise<void> {
    await this.#agentAction('press ' + key, signal => this.#driver.press(key, signal));
  }

  async waitFor(selector: string, timeoutMs = 5000): Promise<void> {
    await this.#agentAction('waitFor ' + selector, signal => this.#driver.waitFor(selector, timeoutMs, signal));
  }

  async selectTab(pageId: string): Promise<void> {
    await this.#agentAction('selectTab ' + pageId, async signal => {
      if (signal.aborted) throw new BrowserControlError('human-control', 'selectTab was aborted.');
      await this.#driver.selectTab(pageId);
    });
  }

  async newTab(url?: string): Promise<string> {
    return await this.#agentAction('newTab', signal => this.#driver.openTab(url ?? null, signal));
  }

  async closeTab(pageId: string): Promise<void> {
    await this.#agentAction('closeTab ' + pageId, signal => {
      if (signal.aborted) throw new BrowserControlError('human-control', 'closeTab was aborted.');
      return this.#driver.closeTab(pageId);
    });
  }

  async history(direction: 'back' | 'forward' | 'reload'): Promise<string | null> {
    return await this.#agentAction('history ' + direction, signal => this.#driver.history(direction, signal));
  }

  async scroll(deltaX: number, deltaY: number): Promise<BrowserScrollPosition> {
    return await this.#agentAction('scroll ' + String(deltaX) + ',' + String(deltaY), signal =>
      this.#driver.scroll(deltaX, deltaY, signal));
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

  /** Human input is only accepted while the human holds control. */
  async humanClick(x: number, y: number): Promise<void> {
    this.#assertHuman('humanClick');
    await this.#driver.humanClick(x, y);
  }

  async humanType(text: string): Promise<void> {
    this.#assertHuman('humanType');
    await this.#driver.humanType(text);
  }

  async humanKey(key: string): Promise<void> {
    this.#assertHuman('humanKey');
    await this.#driver.humanKey(key);
  }

  async startStreaming(listener?: (frame: BrowserScreencastFrame) => void): Promise<BrowserStreamStats> {
    this.#ensureOpen();
    if (listener !== undefined) this.#frameListener = listener;
    if (this.#stream.active) return this.streamStats();
    await this.#driver.startScreencast(frame => {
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

  async #agentAction<T>(label: string, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.#ensureOpen();
    if (!this.#launched) throw new BrowserControlError('not-launched', 'Browser was not launched.');
    if (this.#control !== 'agent') {
      const code = this.#control === 'human' ? 'human-control' : 'transitioning';
      throw new BrowserControlError(code, label + ' was rejected because control is ' + this.#control + '.');
    }
    const id = 'action_' + String(++this.#actionSeq);
    const abort = new AbortController();
    let resolveDone: () => void = () => {};
    const done = new Promise<void>(resolve => {
      resolveDone = resolve;
    });
    const entry: InflightAction = { id, label, abort, done, resolveDone };
    this.#inflight.set(id, entry);
    try {
      const result = await action(abort.signal);
      if (abort.signal.aborted) {
        throw new BrowserControlError('human-control', label + ' was interrupted by human takeover.');
      }
      return result;
    } catch (error) {
      if (abort.signal.aborted && !(error instanceof BrowserControlError)) {
        throw new BrowserControlError('human-control', label + ' was interrupted by human takeover.');
      }
      throw error;
    } finally {
      this.#inflight.delete(id);
      resolveDone();
    }
  }
}
