import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { ToolRegistry } from '@helmharness/runtime';
import { BrowserControlError, BrowserController } from './controller.ts';
import { PlaywrightDriver } from './playwright-driver.ts';
import { createBrowserTools, type BrowserArtifactOptions, type BrowserToolRegistry } from './tools.ts';
import type { BrowserPageState, BrowserDriver, BrowserScreencastFrame } from './types.ts';
import type {
  BrowserAction,
  BrowserActionResponse,
  BrowserControl,
  BrowserError,
  BrowserErrorCode,
  BrowserFrame,
  BrowserStatus,
  BrowserTab,
  BrowserView,
  BrowserViewport,
} from './wire.ts';
import { isBrowserAction } from './wire.ts';

const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;
const MAX_RESPONSE_CACHE = 256;
const MAX_FRAME_DATA = 12 * 1024 * 1024;

export interface BrowserSessionOptions {
  readonly sessionId: string;
  /** Per-Session directory for screenshots and other artifacts. */
  readonly artifactsDir: string;
  /** The engine is injected so tests can run without Chromium. */
  readonly driverFactory?: () => BrowserDriver;
  readonly viewport?: BrowserViewport;
  readonly drainTimeoutMs?: number;
  readonly clock?: () => number;
}

interface CachedResponse {
  readonly kind: string;
  readonly promise: Promise<BrowserActionResponse>;
}

/** Frames are only attributable to a state that was observed after capture. */
interface FrameGate {
  readonly generation: number;
  readonly controller: BrowserController;
  readonly revision: number;
  readonly observedAt: number;
}

function browserError(code: BrowserErrorCode, message: string, retryable = false): BrowserError {
  return { code, message, retryable };
}

function controlError(error: unknown): BrowserError {
  if (error instanceof BrowserControlError) {
    switch (error.code) {
      case 'stale-revision':
        return browserError('stale_revision', error.message);
      case 'stale-page':
        return browserError('stale_page', error.message);
      case 'human-control':
        return browserError('human_control_required', error.message);
      case 'agent-control':
        return browserError('agent_control', error.message);
      case 'transitioning':
        return browserError('control_transition', error.message);
      case 'not-launched':
        return browserError('not_started', error.message);
      case 'invalid-action':
        return browserError('invalid_action', error.message);
      case 'closed':
        return browserError('failed', error.message, false);
      case 'cancelled':
        return browserError('invalid_action', error.message);
      default:
        return browserError('internal', error.message);
    }
  }
  return browserError('internal', error instanceof Error ? error.message : String(error));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One Session's browser. It owns exactly one controller at a time, projects the
 * authoritative BrowserView, serializes panel actions, and fans out state and
 * screencast frames. It never launches Chromium until start() or an approved
 * Agent action calls ensureStarted().
 */
export class BrowserSession {
  readonly #options: BrowserSessionOptions;
  readonly #clock: () => number;
  #viewport: BrowserViewport;
  readonly #tools: BrowserToolRegistry;
  #controller: BrowserController | null = null;
  #status: BrowserStatus = 'stopped';
  #error: BrowserError | null = null;
  #lastRevision = 0;
  #updatedAt: number;
  #cached: BrowserView;
  #startPromise: Promise<BrowserView> | null = null;
  #stateListeners = new Set<(view: BrowserView) => void>();
  #frameListeners = new Set<(frame: BrowserFrame) => void>();
  #frameSubscriberCount = 0;
  #streaming = false;
  #lastCapturedAt = 0;
  #responses = new Map<string, CachedResponse>();
  #responseOrder: string[] = [];
  #generation = 0;
  #frameGate: FrameGate | null = null;
  #frameGateNeedsFresh = false;
  #viewRequestSeq = 0;
  #lastAppliedViewSeq = 0;
  #publishSeq = 0;
  #lastPublishedSeq = 0;
  #lastPublished: BrowserView;

  constructor(options: BrowserSessionOptions) {
    this.#options = options;
    this.#clock = options.clock ?? (() => Date.now());
    this.#viewport = options.viewport ?? DEFAULT_VIEWPORT;
    this.#updatedAt = this.#clock();
    this.#cached = this.#stoppedView();
    this.#lastPublished = this.#cached;
    this.#tools = createBrowserTools(() => this.#controller, {
      artifactsDir: options.artifactsDir,
      ensureStarted: () => this.#ensureStarted(),
      onBeforeChange: () => this.#invalidateFrameGate(),
      onChanged: () => this.#publish(),
    });
  }

  get sessionId(): string {
    return this.#options.sessionId;
  }

  get status(): BrowserStatus {
    return this.#status;
  }

  get controller(): BrowserController | null {
    return this.#controller;
  }

  /** Stable registry bound to whichever controller is current for this Session. */
  tools(): ToolRegistry {
    return this.#tools;
  }

  profileDirectory(): string {
    return this.#controller?.profileDirectory() ?? '';
  }

  /** Read the current view. A GET must never create or launch Chromium. */
  async view(): Promise<BrowserView> {
    const controller = this.#controller;
    if (this.#status !== 'ready' || controller === null) return this.#cached;
    const generation = this.#generation;
    const sequence = ++this.#viewRequestSeq;
    try {
      const page = await controller.pageState();
      // close()/start() (or a newer view request) may have won while pageState
      // was in flight. Never let an old page overwrite the new cached view.
      if (this.#controller !== controller || this.#generation !== generation || this.#status !== 'ready') {
        return this.#cached;
      }
      if (sequence < this.#lastAppliedViewSeq) return this.#cached;
      if (page.revision < this.#cached.revision) return this.#cached;
      this.#lastAppliedViewSeq = sequence;
      const raw = this.#fromPageState(page, controller);
      const same = this.#sameView(raw, this.#cached);
      const next = same ? { ...raw, updatedAt: this.#cached.updatedAt } : { ...raw, updatedAt: this.#nextUpdatedAt() };
      this.#cached = next;
      this.#lastRevision = Math.max(this.#lastRevision, next.revision);
      if (!same || this.#frameGate === null
        || this.#frameGate.controller !== controller || this.#frameGate.revision !== next.revision) {
        this.#armFrameGate(controller, generation, next);
      }
      return next;
    } catch (error) {
      if (controller !== this.#controller || generation !== this.#generation || this.#status !== 'ready') {
        return this.#cached;
      }
      this.#status = 'failed';
      this.#error = controlError(error);
      this.#frameGate = null;
      this.#cached = { ...this.#stoppedView(), status: 'failed', control: 'agent', error: this.#error };
      return this.#cached;
    }
  }

  /** Contract-named alias for view(). */
  async state(): Promise<BrowserView> {
    return await this.view();
  }

  /** Contract-named alias for dispatch(). */
  async action(action: BrowserAction): Promise<BrowserActionResponse> {
    return await this.dispatch(action);
  }

  subscribeState(listener: (view: BrowserView) => void): () => void {
    this.#stateListeners.add(listener);
    return () => { this.#stateListeners.delete(listener); };
  }

  subscribeFrame(listener: (frame: BrowserFrame) => void): () => void {
    this.#frameListeners.add(listener);
    this.#frameSubscriberCount += 1;
    if (this.#status === 'ready' && this.#controller !== null) {
      if (this.#frameSubscriberCount === 1) void this.#restartAndCapture();
      else void this.#ensureStreaming();
    }
    return () => {
      if (!this.#frameListeners.delete(listener)) return;
      this.#frameSubscriberCount = Math.max(0, this.#frameSubscriberCount - 1);
      if (this.#frameSubscriberCount === 0) void this.#stopStreaming();
    };
  }

  /** Lazily create and launch the browser. Idempotent while starting/ready. */
  async start(): Promise<BrowserView> {
    if (this.#status === 'ready' && this.#controller !== null) return await this.view();
    if (this.#startPromise !== null) return await this.#startPromise;
    this.#startPromise = this.#doStart();
    try {
      return await this.#startPromise;
    } finally {
      this.#startPromise = null;
    }
  }

  /** Used by approved Agent tools; returns the live controller. */
  async #ensureStarted(): Promise<BrowserController> {
    await this.start();
    const controller = this.#controller;
    if (controller === null) throw new BrowserControlError('closed', 'Browser session could not be started.');
    return controller;
  }

  async #doStart(): Promise<BrowserView> {
    if (this.#controller !== null && this.#status === 'failed') {
      const failed = this.#controller;
      this.#controller = null;
      try { await failed.close(); } catch { /* already unusable */ }
    }
    if (this.#controller === null) {
      const driver = this.#options.driverFactory?.() ?? new PlaywrightDriver({
        viewport: this.#viewport,
        onPageChange: () => { void this.#publish(); },
      });
      this.#controller = new BrowserController({
        driver,
        ...(this.#options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: this.#options.drainTimeoutMs }),
        initialRevision: this.#lastRevision,
      });
    }
    const controller = this.#controller;
    const generation = this.#generation;
    this.#frameGate = null;
    this.#status = 'starting';
    this.#error = null;
    this.#touch();
    this.#cached = { ...this.#stoppedView(), status: 'starting', control: 'agent', error: null };
    await this.#publish();
    try {
      await controller.launch();
      if (generation !== this.#generation || this.#controller !== controller) {
        throw new BrowserControlError('closed', 'Browser start was superseded by a close.');
      }
      this.#status = 'ready';
      const page = await controller.pageState();
      this.#cached = { ...this.#fromPageState(page, controller), updatedAt: this.#nextUpdatedAt() };
      this.#lastRevision = Math.max(this.#lastRevision, this.#cached.revision);
      this.#armFrameGate(controller, generation, this.#cached);
      await this.#ensureStreaming();
      await this.#publish();
      return this.#cached;
    } catch (error) {
      if (generation !== this.#generation) {
        // close() won the race; do not resurrect a stopped Session as failed.
        this.#controller = null;
        this.#streaming = false;
        try { await controller.close(); } catch { /* already closing */ }
        throw error;
      }
      this.#status = 'failed';
      this.#error = browserError('failed', 'Browser failed to start: ' + messageOf(error), true);
      try {
        await controller.close();
      } catch {
        // The driver is already unusable; release what is left.
      }
      this.#controller = null;
      this.#streaming = false;
      this.#touch();
      this.#cached = { ...this.#stoppedView(), status: 'failed', control: 'agent', error: this.#error };
      await this.#publish();
      throw error;
    }
  }

  /** Dispatch one panel action. Duplicate requestIds await the first result. */
  async dispatch(action: BrowserAction): Promise<BrowserActionResponse> {
    const candidate: unknown = action;
    if (!isBrowserAction(candidate)) {
      return this.#reject(action.requestId, 'invalid_action', 'Action does not match the browser contract.');
    }
    const previous = this.#responses.get(action.requestId);
    if (previous !== undefined) {
      if (previous.kind !== action.kind) {
        return this.#reject(action.requestId, 'invalid_action', 'requestId was already used for another action.');
      }
      return await previous.promise;
    }
    const promise = this.#dispatch(action).catch(error => this.#reject(action.requestId, 'internal', messageOf(error)));
    this.#responses.set(action.requestId, { kind: action.kind, promise });
    this.#responseOrder.push(action.requestId);
    while (this.#responseOrder.length > MAX_RESPONSE_CACHE) {
      const oldest = this.#responseOrder.shift();
      if (oldest !== undefined) this.#responses.delete(oldest);
    }
    return await promise;
  }

  async #dispatch(action: BrowserAction): Promise<BrowserActionResponse> {
    switch (action.kind) {
      case 'start': {
        try {
          if (action.viewport) {
            this.#viewport = {
              width: Math.max(320, Math.min(1920, Math.round(action.viewport.width))),
              height: Math.max(240, Math.min(1200, Math.round(action.viewport.height))),
            };
          }
          const view = await this.start();
          return this.#accept(action.requestId, view);
        } catch (error) {
          return this.#reject(action.requestId, 'failed', messageOf(error));
        }
      }
      case 'close':
        await this.close();
        return this.#accept(action.requestId, this.#cached);
      case 'resize':
        return await this.#resize(action);
      case 'takeover':
        return await this.#takeover(action);
      case 'release':
        return await this.#release(action);
      case 'navigate':
      case 'back':
      case 'forward':
      case 'reload':
      case 'new-tab':
      case 'close-tab':
      case 'select-tab':
      case 'click':
      case 'type':
      case 'key':
      case 'scroll':
        return await this.#humanAction(action);
    }
  }

  async #takeover(action: Extract<BrowserAction, { kind: 'takeover' }>): Promise<BrowserActionResponse> {
    const view = await this.#requireReady(action.requestId, action.revision);
    if ('error' in view) return view.error;
    if (view.view.control !== 'agent') {
      return this.#reject(action.requestId, view.view.control === 'human' ? 'agent_control' : 'control_transition',
        'Takeover requires agent control (current: ' + view.view.control + ').');
    }
    const controller = this.#controller;
    if (controller === null) return this.#reject(action.requestId, 'not_started', 'Browser is not running.');
    this.#invalidateFrameGate();
    try {
      const report = await controller.takeover('panel takeover');
      if (report.quarantined) {
        this.#status = 'failed';
        this.#error = browserError('failed', 'Browser was quarantined after a drain timeout.', true);
        this.#controller = null;
          this.#streaming = false;
        this.#touch();
        this.#cached = { ...this.#stoppedView(), status: 'failed', control: 'agent', error: this.#error };
        await this.#publish();
        return this.#reject(action.requestId, 'failed', 'Browser was quarantined after a drain timeout.', true);
      }
      return this.#accept(action.requestId, await this.#publishAndRead());
    } catch (error) {
      await this.#publish();
      return this.#reject(action.requestId, controlError(error).code, messageOf(error));
    }
  }

  async #release(action: Extract<BrowserAction, { kind: 'release' }>): Promise<BrowserActionResponse> {
    const view = await this.#requireReady(action.requestId, action.revision);
    if ('error' in view) return view.error;
    if (view.view.control !== 'human') {
      return this.#reject(action.requestId, 'human_control_required', 'Release requires human control.');
    }
    const controller = this.#controller;
    if (controller === null) return this.#reject(action.requestId, 'not_started', 'Browser is not running.');
    this.#invalidateFrameGate();
    try {
      const observation = await controller.release();
      this.#cached = {
        ...this.#cached,
        control: 'agent',
        revision: observation.revision,
        updatedAt: this.#nextUpdatedAt(),
      };
      this.#lastRevision = Math.max(this.#lastRevision, observation.revision);
      return this.#accept(action.requestId, await this.#publishAndRead());
    } catch (error) {
      const mapped = controlError(error);
      const controller = this.#controller;
      if (controller !== null && controller.state().closed) {
        this.#controller = null;
        this.#streaming = false;
        this.#status = 'failed';
        this.#error = mapped;
        this.#touch();
        this.#cached = { ...this.#stoppedView(), status: 'failed', control: 'agent', error: mapped };
        await this.#publish();
      } else {
        await this.#publish();
      }
      return this.#reject(action.requestId, mapped.code, mapped.message);
    }
  }

  async #resize(action: Extract<BrowserAction, { kind: 'resize' }>): Promise<BrowserActionResponse> {
    const width = Math.max(320, Math.min(1920, Math.round(action.width)));
    const height = Math.max(240, Math.min(1200, Math.round(action.height)));
    this.#viewport = { width, height };
    const controller = this.#controller;
    if (this.#status !== 'ready' || controller === null) {
      return this.#accept(action.requestId, this.#cached);
    }
    this.#invalidateFrameGate();
    try {
      await controller.resizeViewport(width, height);
      return this.#accept(action.requestId, await this.#publishAndRead());
    } catch (error) {
      await this.#publish();
      const mapped = controlError(error);
      return this.#reject(action.requestId, mapped.code, mapped.message);
    }
  }

  async #humanAction(action: Exclude<BrowserAction, { kind: 'start' | 'close' | 'resize' | 'takeover' | 'release' }>): Promise<BrowserActionResponse> {
    const view = await this.#requireReady(action.requestId, action.revision);
    if ('error' in view) return view.error;
    if (view.view.control !== 'human') {
      return this.#reject(action.requestId, 'human_control_required', 'Human actions require human control.');
    }
    const pageId = 'pageId' in action ? action.pageId : undefined;
    if (pageId !== undefined && pageId !== view.view.pageId) {
      return this.#reject(action.requestId, 'stale_page', 'The active page changed before this action was dispatched.');
    }
    const controller = this.#controller;
    if (controller === null) return this.#reject(action.requestId, 'not_started', 'Browser is not running.');
    const expected = { revision: action.revision, ...(pageId === undefined ? {} : { pageId }) };
    this.#invalidateFrameGate();
    try {
      switch (action.kind) {
        case 'navigate':
          await controller.humanNavigate(action.url, expected);
          break;
        case 'back':
        case 'forward':
        case 'reload':
          await controller.humanHistory(action.kind, expected);
          break;
        case 'new-tab':
          await controller.humanNewTab(action.url, expected);
          break;
        case 'close-tab':
          await controller.humanCloseTab(action.tabId, expected);
          break;
        case 'select-tab':
          await controller.humanSelectTab(action.tabId, expected);
          break;
        case 'click':
          await controller.humanClick(action.x, action.y, {
            ...(action.button === undefined ? {} : { button: action.button }),
            ...(action.clickCount === undefined ? {} : { clickCount: action.clickCount }),
            ...(action.modifiers === undefined ? {} : { modifiers: action.modifiers }),
          }, expected);
          break;
        case 'type':
          await controller.humanType(action.text, expected);
          break;
        case 'key':
          await controller.humanKey(action.key, action.modifiers ?? [], expected);
          break;
        case 'scroll':
          await controller.humanScroll(action.x, action.y, action.deltaX, action.deltaY, expected);
          break;
      }
      return this.#accept(action.requestId, await this.#publishAndRead());
    } catch (error) {
      await this.#publish();
      const mapped = controlError(error);
      return this.#reject(action.requestId, mapped.code, mapped.message);
    }
  }

  /** Stop the browser, release its profile and keep the Session restartable. */
  async close(): Promise<void> {
    this.#generation += 1;
    this.#frameGate = null;
    this.#frameGateNeedsFresh = false;
    const controller = this.#controller;
    this.#controller = null;
    this.#streaming = false;
    this.#startPromise = null;
    this.#lastCapturedAt = 0;
    if (controller !== null) {
      const revision = controller.revision;
      try {
        await controller.close();
      } catch {
        // Release is best effort; the profile cleanup is owned by the driver.
      }
      this.#lastRevision = Math.max(this.#lastRevision, revision);
    }
    this.#status = 'stopped';
    this.#error = null;
    this.#touch();
    this.#cached = this.#stoppedView();
    await this.#publish();
  }

  /** Terminal teardown used by the manager on server shutdown. */
  async destroy(): Promise<void> {
    await this.close();
    this.#stateListeners.clear();
    this.#frameListeners.clear();
    this.#frameSubscriberCount = 0;
    this.#responses.clear();
    this.#responseOrder = [];
  }

  #requireReady(
    requestId: string,
    revision: number,
  ): Promise<{ readonly view: BrowserView } | { readonly error: BrowserActionResponse }> {
    return (async () => {
      const view = await this.view();
      if (view.status !== 'ready') {
        return { error: this.#reject(requestId, view.status === 'failed' ? 'failed' : 'not_started',
          view.error?.message ?? 'Browser is not ready.') };
      }
      if (view.revision !== revision) {
        return { error: this.#reject(requestId, 'stale_revision',
          'Action revision ' + String(revision) + ' is stale; current is ' + String(view.revision) + '.') };
      }
      return { view };
    })();
  }

  async #publishAndRead(): Promise<BrowserView> {
    await this.#publish();
    return this.#cached;
  }

  async #publish(): Promise<void> {
    const sequence = ++this.#publishSeq;
    const needsFreshFrame = this.#frameGateNeedsFresh;
    const view = await this.view();
    if (sequence < this.#lastPublishedSeq) return;
    if (view.revision < this.#lastPublished.revision) return;
    if (view.revision === this.#lastPublished.revision && view.updatedAt < this.#lastPublished.updatedAt) return;
    const changed = !this.#sameView(view, this.#lastPublished);
    this.#lastPublishedSeq = sequence;
    this.#lastPublished = view;
    this.#cached = view;
    this.#updatedAt = view.updatedAt;
    for (const listener of [...this.#stateListeners]) {
      try { listener(view); } catch { /* one broken SSE writer must not stop others. */ }
    }
    // A screencast frame with an equal-millisecond timestamp is ambiguous, so
    // it is dropped by #onFrame. Capture one explicit screenshot after this
    // observation to guarantee a current-revision frame even on a static page.
    if ((changed || needsFreshFrame) && this.#status === 'ready' && this.#frameSubscriberCount > 0) {
      await this.#captureObservedFrame();
    }
    this.#frameGateNeedsFresh = false;
  }

  #accept(requestId: string, view: BrowserView): BrowserActionResponse {
    return { requestId, accepted: true, view };
  }

  #reject(requestId: string, code: BrowserErrorCode, message: string, retryable = false): BrowserActionResponse {
    return {
      requestId,
      accepted: false,
      error: browserError(code, message, retryable),
      view: this.#cached,
    };
  }

  #fromPageState(page: BrowserPageState, controller: BrowserController): BrowserView {
    const tabs: BrowserTab[] = page.tabs.map(tab => ({
      id: tab.pageId,
      url: tab.url,
      title: tab.title,
      active: tab.active,
    }));
    const control: BrowserControl = this.#mapControl(controller);
    return {
      sessionId: this.#options.sessionId,
      status: 'ready',
      control,
      revision: page.revision,
      pageId: page.pageId,
      url: page.url,
      title: page.title,
      tabs,
      viewport: page.viewport,
      error: null,
      updatedAt: this.#updatedAt,
    };
  }

  #sameView(left: BrowserView, right: BrowserView): boolean {
    return left.status === right.status
      && left.control === right.control
      && left.revision === right.revision
      && left.pageId === right.pageId
      && left.url === right.url
      && left.title === right.title
      && left.error?.code === right.error?.code
      && left.tabs.length === right.tabs.length
      && left.tabs.every((tab, index) => {
        const other = right.tabs[index];
        return other !== undefined && tab.id === other.id && tab.url === other.url
          && tab.title === other.title && tab.active === other.active;
      });
  }

  #mapControl(controller: BrowserController): BrowserControl {
    const control = controller.control;
    if (control === 'agent') return 'agent';
    if (control === 'human') return 'human';
    return 'transitioning';
  }

  #stoppedView(): BrowserView {
    return {
      sessionId: this.#options.sessionId,
      status: this.#status,
      control: 'agent',
      revision: this.#lastRevision,
      pageId: null,
      url: '',
      title: '',
      tabs: [],
      viewport: this.#viewport,
      error: this.#error,
      updatedAt: this.#updatedAt,
    };
  }

  #nextUpdatedAt(): number {
    const now = this.#clock();
    this.#updatedAt = Math.max(now, this.#updatedAt + 1);
    return this.#updatedAt;
  }

  #touch(): void {
    this.#nextUpdatedAt();
  }

  async #ensureStreaming(): Promise<void> {
    const controller = this.#controller;
    if (this.#streaming || this.#status !== 'ready' || controller === null) return;
    const generation = this.#generation;
    this.#streaming = true;
    try {
      await controller.startStreaming(frame => { this.#onFrame(frame, controller, generation); });
      if (controller !== this.#controller || generation !== this.#generation) {
        try { await controller.stopStreaming(); } catch { /* current stream is separate */ }
        this.#streaming = false;
      }
    } catch {
      this.#streaming = false;
    }
  }

  async #restartAndCapture(): Promise<void> {
    await this.#restartStreaming();
    await this.#captureObservedFrame();
  }

  async #captureObservedFrame(): Promise<void> {
    const controller = this.#controller;
    const gate = this.#frameGate;
    if (controller === null || gate === null || this.#status !== 'ready' || this.#frameSubscriberCount === 0) return;
    const generation = this.#generation;
    try {
      const shot = await controller.screenshot();
      if (this.#controller !== controller || this.#generation !== generation || this.#status !== 'ready') return;
      if (this.#frameGate !== gate || gate.revision !== this.#cached.revision) return;
      if (this.#cached.pageId === null) return;
      const data = shot.bytes.toString('base64');
      if (data.length > MAX_FRAME_DATA) return;
      const capturedAt = Math.max(this.#clock(), gate.observedAt + 1, this.#lastCapturedAt + 1);
      const payload: BrowserFrame = {
        pageId: this.#cached.pageId,
        revision: gate.revision,
        width: shot.width,
        height: shot.height,
        mimeType: 'image/png',
        data,
        capturedAt,
      };
      this.#lastCapturedAt = capturedAt;
      for (const listener of [...this.#frameListeners]) {
        try { listener(payload); } catch { /* isolate one slow panel. */ }
      }
    } catch {
      // The live screencast can still deliver a later, unambiguous frame.
    }
  }

  async #restartStreaming(): Promise<void> {
    const controller = this.#controller;
    if (controller === null || this.#status !== 'ready') return;
    if (this.#streaming) {
      this.#streaming = false;
      try { await controller.stopStreaming(); } catch { /* restart still tries */ }
    }
    await this.#ensureStreaming();
  }

  async #stopStreaming(): Promise<void> {
    const controller = this.#controller;
    this.#streaming = false;
    if (controller === null) return;
    try { await controller.stopStreaming(); } catch { /* close also stops the cast. */ }
  }

  #onFrame(frame: BrowserScreencastFrame, controller: BrowserController, generation: number): void {
    if (this.#status !== 'ready' || this.#controller !== controller || this.#generation !== generation) return;
    const gate = this.#frameGate;
    if (gate === null || gate.controller !== controller || gate.generation !== generation) return;
    if (this.#cached.pageId === null || frame.pageId !== this.#cached.pageId) return;
    // capturedAt must be the browser's capture time, not the receipt time. A
    // frame captured before the latest observation cannot be attributed to the
    // new revision; drop it instead of relabeling it.
    if (!Number.isFinite(frame.capturedAt) || frame.capturedAt <= 0) return;
    if (frame.capturedAt <= gate.observedAt) return;
    if (frame.capturedAt <= this.#lastCapturedAt) return;
    if (frame.bytes.length === 0) return;
    const mimeType = frame.mimeType === 'image/png' ? 'image/png' : frame.mimeType === 'image/jpeg' ? 'image/jpeg' : null;
    if (mimeType === null) return;
    const data = frame.bytes.toString('base64');
    if (data.length > MAX_FRAME_DATA) return;
    const payload: BrowserFrame = {
      pageId: this.#cached.pageId,
      revision: gate.revision,
      width: this.#cached.viewport.width,
      height: this.#cached.viewport.height,
      mimeType,
      data,
      capturedAt: frame.capturedAt,
    };
    this.#lastCapturedAt = frame.capturedAt;
    for (const listener of [...this.#frameListeners]) {
      try { listener(payload); } catch { /* isolate one slow panel. */ }
    }
  }

  #armFrameGate(controller: BrowserController, generation: number, view: BrowserView): void {
    this.#frameGate = { controller, generation, revision: view.revision, observedAt: this.#clock() };
  }

  #invalidateFrameGate(): void {
    this.#frameGate = null;
    this.#frameGateNeedsFresh = true;
  }
}

export interface BrowserSessionManagerOptions {
  readonly artifactsRoot: string;
  readonly driverFactory?: () => BrowserDriver;
  readonly viewport?: BrowserViewport;
  readonly drainTimeoutMs?: number;
  readonly clock?: () => number;
}

/**
 * Owns at most one BrowserSession per Session id. Creating a manager entry
 * costs no Chromium; only start() or an approved Agent action does.
 */
export class BrowserSessionManager {
  readonly #options: BrowserSessionManagerOptions;
  readonly #sessions = new Map<string, BrowserSession>();

  constructor(options: BrowserSessionManagerOptions) {
    this.#options = options;
  }

  session(sessionId: string): BrowserSession {
    let session = this.#sessions.get(sessionId);
    if (session === undefined) {
      session = new BrowserSession({
        sessionId,
        artifactsDir: this.artifactsDirectory(sessionId),
        ...(this.#options.driverFactory === undefined ? {} : { driverFactory: this.#options.driverFactory }),
        ...(this.#options.viewport === undefined ? {} : { viewport: this.#options.viewport }),
        ...(this.#options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: this.#options.drainTimeoutMs }),
        ...(this.#options.clock === undefined ? {} : { clock: this.#options.clock }),
      });
      this.#sessions.set(sessionId, session);
    }
    return session;
  }

  artifactsDirectory(sessionId: string): string {
    return join(this.#options.artifactsRoot, safeSegment(sessionId));
  }

  async view(sessionId: string): Promise<BrowserView> {
    return await this.session(sessionId).view();
  }

  async dispatch(sessionId: string, action: BrowserAction): Promise<BrowserActionResponse> {
    return await this.session(sessionId).dispatch(action);
  }

  tools(sessionId: string): ToolRegistry {
    return this.session(sessionId).tools();
  }

  subscribe(
    sessionId: string,
    listener: { readonly state?: (view: BrowserView) => void; readonly frame?: (frame: BrowserFrame) => void },
  ): () => void {
    const session = this.session(sessionId);
    const removeState = listener.state === undefined ? () => {} : session.subscribeState(listener.state);
    const removeFrame = listener.frame === undefined ? () => {} : session.subscribeFrame(listener.frame);
    return () => {
      removeState();
      removeFrame();
    };
  }

  async close(sessionId: string): Promise<void> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return;
    this.#sessions.delete(sessionId);
    await session.destroy();
  }

  async closeAll(): Promise<void> {
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all(sessions.map(session => session.destroy()));
  }
}

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'session';
  // Filesystem-safe prefix for humans plus a stable digest so 'a/b' and
  // 'a_b' can never share a profile/artifact directory.
  const digest = createHash('sha256').update(value).digest('hex').slice(0, 16);
  return cleaned + '-' + digest;
}

export type { BrowserArtifactOptions };
