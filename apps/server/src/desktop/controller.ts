/**
 * Single owner of one session's macOS desktop connection.
 *
 * Control starts with the agent, but every action still passes through the
 * Runtime approval gate. Takeover and release fence input while actions drain
 * or observations refresh. A failed drain or unconfirmed held-input release
 * quarantines the connection. Closing attempts release and disconnects,
 * including a connection still being established.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonObject, JsonValue } from '@helmharness/runtime';
import { DesktopHelperConnection, type DesktopHelperConnectOptions } from './helper-client.ts';
import {
  DesktopError,
  type DesktopActionOptions,
  type DesktopApplication,
  type DesktopControl,
  type DesktopControlState,
  type DesktopElement,
  type DesktopObservation,
  type DesktopPermission,
  type DesktopPermissionState,
  type DesktopScreenshot,
  type DesktopTakeoverReport,
  type DesktopWindow,
} from './types.ts';

const DEFAULT_DRAIN_TIMEOUT_MS = 5000;
const MAX_TREE_CHARS = 200_000;
const PERMISSION_CACHE_MS = 500;
const SETTINGS: Readonly<Record<DesktopPermission, string>> = {
  accessibility: 'System Settings > Privacy & Security > Accessibility: enable "HelmHarness Desktop Helper".',
  screenRecording: 'System Settings > Privacy & Security > Screen Recording: enable "HelmHarness Desktop Helper".',
};

interface InflightAction {
  readonly id: string;
  readonly label: string;
  readonly abort: AbortController;
  readonly done: Promise<void>;
  readonly resolveDone: () => void;
}

export interface DesktopControllerOptions {
  readonly sessionId: string;
  readonly workspace: string;
  readonly artifactsDir: string;
  readonly helper?: DesktopHelperConnectOptions;
  readonly drainTimeoutMs?: number;
  readonly maxTreeChars?: number;
  readonly permissionCacheMs?: number;
}

export interface DesktopObserveInput {
  readonly appHandle: string;
  readonly windowId?: string;
  readonly maxElements?: number;
  readonly maxDepth?: number;
  readonly includeMenus?: boolean;
}

export interface DesktopClickInput {
  readonly appHandle: string;
  readonly windowId?: string;
  readonly snapshotId?: string;
  readonly elementId?: string;
  readonly x?: number;
  readonly y?: number;
  readonly revision?: number;
  readonly mouseButton?: 'left' | 'right' | 'middle';
  readonly clickCount?: 1 | 2;
  readonly modifiers?: readonly string[];
  readonly holdMs?: number;
}

export interface DesktopScrollInput {
  readonly appHandle: string;
  readonly windowId: string;
  readonly x: number;
  readonly y: number;
  readonly deltaLinesX: number;
  readonly deltaLinesY: number;
  readonly snapshotId?: string;
  readonly revision?: number;
}

export interface DesktopDragInput {
  readonly appHandle: string;
  readonly windowId: string;
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  readonly durationMs: number;
  readonly steps: number;
  readonly mouseButton?: 'left' | 'right' | 'middle';
  readonly modifiers?: readonly string[];
  readonly snapshotId?: string;
  readonly revision?: number;
}

export interface DesktopElementTarget {
  readonly appHandle: string;
  readonly snapshotId: string;
  readonly elementId: string;
  readonly windowId?: string;
  readonly revision: number;
}

export class DesktopController {
  readonly sessionId: string;
  readonly workspace: string;
  readonly artifactsDir: string;
  readonly #helperOptions: DesktopHelperConnectOptions;
  readonly #drainTimeoutMs: number;
  readonly #maxTreeChars: number;
  readonly #permissionCacheMs: number;
  #connection: DesktopHelperConnection | null = null;
  #connecting: Promise<DesktopHelperConnection> | null = null;
  #control: DesktopControl = 'agent';
  #revision = 0;
  #closed = false;
  #quarantined = false;
  #inflight = new Map<string, InflightAction>();
  #actionSeq = 0;
  #lastTakeover: DesktopTakeoverReport | null = null;
  #permissionCache: { readonly at: number; readonly value: DesktopPermissionState } | null = null;

  constructor(options: DesktopControllerOptions) {
    this.sessionId = options.sessionId;
    this.workspace = options.workspace;
    this.artifactsDir = options.artifactsDir;
    this.#helperOptions = options.helper ?? {};
    this.#drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    this.#maxTreeChars = options.maxTreeChars ?? MAX_TREE_CHARS;
    this.#permissionCacheMs = options.permissionCacheMs ?? PERMISSION_CACHE_MS;
  }

  get control(): DesktopControl { return this.#control; }
  get revision(): number { return this.#revision; }
  get closed(): boolean { return this.#closed; }
  get quarantined(): boolean { return this.#quarantined; }

  assertOwner(sessionId: string): void {
    if (sessionId !== this.sessionId) {
      throw new DesktopError('DESKTOP_SESSION_MISMATCH',
        'Desktop tools belong to session ' + this.sessionId + ', not ' + sessionId + '.');
    }
  }

  state(): DesktopControlState {
    return {
      control: this.#control,
      revision: this.#revision,
      closed: this.#closed,
      connected: this.#connection !== null && !this.#connection.closed,
      inflight: [...this.#inflight.values()].map(action => action.label),
      lastTakeover: this.#lastTakeover,
    };
  }

  async permissions(): Promise<DesktopPermissionState> {
    this.#ensureOpen();
    const cached = this.#permissionCache;
    if (cached !== null && Date.now() - cached.at < this.#permissionCacheMs) return cached.value;
    const connection = await this.#connected();
    const result = await connection.request('getCapabilities', {});
    const record = asRecord(result, 'getCapabilities');
    const permissions = asRecord(record.permissions, 'getCapabilities.permissions');
    const value: DesktopPermissionState = {
      accessibility: permissions.accessibility === true,
      screenRecording: permissions.screenRecording === true,
      sessionLocked: typeof record.sessionLocked === 'boolean' ? record.sessionLocked : null,
      platform: 'darwin',
      helperPid: connection.info.serverPid,
      helperPath: connection.info.executablePath,
      settings: SETTINGS,
    };
    this.#permissionCache = { at: Date.now(), value };
    return value;
  }

  async listApps(): Promise<readonly DesktopApplication[]> {
    this.#ensureOpen();
    const connection = await this.#connected();
    const result = await connection.request('listApps', {});
    if (!Array.isArray(result)) throw new DesktopError('DESKTOP_PROTOCOL', 'listApps did not return an array.');
    return result.map((value, index) => this.#application(value, index, false));
  }

  async findApps(query: string, limit = 50): Promise<readonly DesktopApplication[]> {
    this.#ensureOpen();
    const connection = await this.#connected();
    const result = await connection.request('findApps', { query, maxAppMatches: limit });
    if (!Array.isArray(result)) throw new DesktopError('DESKTOP_PROTOCOL', 'findApps did not return an array.');
    return result.map((value, index) => {
      const record = asRecord(value, 'findApps[' + String(index) + ']');
      return {
        name: typeof record.displayName === 'string' ? record.displayName : '',
        running: record.isRunning === true,
        ...(typeof record.pid === 'number' ? { pid: record.pid } : {}),
        ...(typeof record.path === 'string' ? { path: record.path } : {}),
      };
    });
  }

  async getApp(selector: string): Promise<DesktopApplication> {
    this.#ensureOpen();
    const connection = await this.#connected();
    const result = await connection.request('getApp', { selector });
    return this.#application(result, 0, true);
  }

  async listWindows(appHandle: string): Promise<readonly DesktopWindow[]> {
    this.#ensureOpen();
    const connection = await this.#connected();
    const result = await connection.request('listWindows', { appHandle });
    if (!Array.isArray(result)) throw new DesktopError('DESKTOP_PROTOCOL', 'listWindows did not return an array.');
    return result.map((value, index) => this.#window(value, 'listWindows[' + String(index) + ']'));
  }

  async observe(input: DesktopObserveInput): Promise<DesktopObservation> {
    this.#ensureOpen();
    const connection = await this.#connected();
    await this.#requirePermission('accessibility');
    const params: JsonObject = { appHandle: input.appHandle };
    if (input.windowId !== undefined) params.windowId = input.windowId;
    if (input.maxElements !== undefined) params.maxElements = input.maxElements;
    if (input.maxDepth !== undefined) params.maxDepth = input.maxDepth;
    if (input.includeMenus !== undefined) params.includeMenus = input.includeMenus;
    const result = await connection.request('getState', params);
    const record = asRecord(result, 'getState');
    const revision = ++this.#revision;
    const tree = typeof record.tree === 'string' ? record.tree : '';
    return {
      appHandle: typeof record.appHandle === 'string' ? record.appHandle : input.appHandle,
      windowId: typeof record.windowId === 'string' ? record.windowId : null,
      focusedWindowId: typeof record.focusedWindowId === 'string' ? record.focusedWindowId : null,
      snapshotId: requireString(record.snapshotId, 'getState.snapshotId'),
      revision,
      tree: tree.length > this.#maxTreeChars ? tree.slice(0, this.#maxTreeChars) + '\n[tree truncated at ' + String(this.#maxTreeChars) + ' characters]' : tree,
      elements: Array.isArray(record.elements) ? record.elements.map((value, index) => this.#element(value, index)) : [],
      windows: Array.isArray(record.windows) ? record.windows.map((value, index) => this.#window(value, 'getState.windows[' + String(index) + ']')) : [],
      truncated: record.truncated === true,
      hasUnreadableElements: record.hasUnreadableElements === true,
      observedAt: Date.now(),
    };
  }

  async screenshot(appHandle: string, windowId: string, options: DesktopActionOptions): Promise<DesktopScreenshot> {
    return await this.#runAction('screenshot', options.signal, async signal => {
      await this.#requirePermission('screenRecording');
      const connection = await this.#connected();
      const result = await connection.request('screenshot', { appHandle, windowId }, {
        signal, kind: 'screenshot',
      });
      const record = asRecord(result, 'screenshot');
      const data = requireString(record.data, 'screenshot.data');
      const bytes = Buffer.from(data, 'base64');
      if (bytes.length === 0) throw new DesktopError('DESKTOP_PROTOCOL', 'Desktop helper returned an empty screenshot.');
      if (bytes.length > 16 * 1024 * 1024) {
        throw new DesktopError('DESKTOP_INPUT_INVALID', 'Screenshot exceeds the 16 MiB tool limit.');
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      mkdirSync(this.artifactsDir, { recursive: true, mode: 0o700 });
      const path = join(this.artifactsDir, 'desktop-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + sha256.slice(0, 8) + '.png');
      writeFileSync(path, bytes, { mode: 0o600 });
      const revision = ++this.#revision;
      return {
        path,
        bytes: bytes.length,
        width: typeof record.pixelWidth === 'number' ? record.pixelWidth : 0,
        height: typeof record.pixelHeight === 'number' ? record.pixelHeight : 0,
        sha256,
        mimeType: 'image/png',
        windowId: typeof record.windowId === 'string' ? record.windowId : windowId,
        bounds: this.#bounds(record.bounds, 'screenshot.bounds'),
        revision,
      };
    });
  }

  async activate(appHandle: string, options: DesktopActionOptions): Promise<JsonValue> {
    return await this.#action('activate', options, { appHandle });
  }

  async invoke(target: DesktopElementTarget, options: DesktopActionOptions): Promise<JsonValue> {
    return await this.#action('invoke', options, this.#elementParams(target));
  }

  async performAction(target: DesktopElementTarget, action: string, argument: JsonValue | undefined, options: DesktopActionOptions): Promise<JsonValue> {
    const params = this.#elementParams(target);
    params.action = action;
    if (argument !== undefined) params.argument = argument;
    return await this.#action('performAction', options, params);
  }

  async setValue(target: DesktopElementTarget, value: JsonValue, options: DesktopActionOptions): Promise<JsonValue> {
    const params = this.#elementParams(target);
    params.value = value;
    return await this.#action('setValue', options, params);
  }

  async selectText(target: DesktopElementTarget, text: string, selection: 'text' | 'cursor_before' | 'cursor_after', prefix: string | undefined, suffix: string | undefined, options: DesktopActionOptions): Promise<JsonValue> {
    const params = this.#elementParams(target);
    params.text = text;
    params.selectionType = selection;
    if (prefix !== undefined) params.prefix = prefix;
    if (suffix !== undefined) params.suffix = suffix;
    return await this.#action('selectText', options, params);
  }

  async listActions(target: DesktopElementTarget, options: DesktopActionOptions): Promise<JsonValue> {
    const params = this.#elementParams(target);
    await this.#requirePermission('accessibility');
    return await this.#read('listActions', params, options.signal);
  }

  async click(input: DesktopClickInput, options: DesktopActionOptions): Promise<JsonValue> {
    this.#assertRevision(input.revision);
    const params: JsonObject = { appHandle: input.appHandle };
    const hasElement = input.elementId !== undefined;
    const hasCoordinate = input.x !== undefined || input.y !== undefined;
    if (hasElement === hasCoordinate) {
      throw new DesktopError('DESKTOP_INPUT_INVALID', 'Click requires either elementId or x/y, not both.');
    }
    if (hasElement) {
      if (input.snapshotId === undefined) throw new DesktopError('DESKTOP_INPUT_INVALID', 'Element click requires snapshotId.');
      params.elementId = input.elementId as string;
      params.snapshotId = input.snapshotId;
      if (input.windowId !== undefined) params.windowId = input.windowId;
    } else {
      if (input.windowId === undefined) throw new DesktopError('DESKTOP_INPUT_INVALID', 'Coordinate click requires windowId.');
      params.windowId = input.windowId;
      params.x = requireFinite(input.x, 'x');
      params.y = requireFinite(input.y, 'y');
      if (input.snapshotId !== undefined) params.snapshotId = input.snapshotId;
    }
    if (input.mouseButton !== undefined) params.mouseButton = input.mouseButton;
    if (input.clickCount !== undefined) params.clickCount = input.clickCount;
    if (input.modifiers !== undefined && input.modifiers.length > 0) params.modifiers = [...input.modifiers];
    if (input.holdMs !== undefined) params.holdMs = input.holdMs;
    return await this.#action('click', options, params);
  }

  async scroll(input: DesktopScrollInput, options: DesktopActionOptions): Promise<JsonValue> {
    this.#assertRevision(input.revision);
    const params: JsonObject = {
      appHandle: input.appHandle, windowId: input.windowId,
      x: requireFinite(input.x, 'x'), y: requireFinite(input.y, 'y'),
      deltaLinesX: input.deltaLinesX, deltaLinesY: input.deltaLinesY,
    };
    if (input.snapshotId !== undefined) params.snapshotId = input.snapshotId;
    return await this.#action('scroll', options, params);
  }

  async drag(input: DesktopDragInput, options: DesktopActionOptions): Promise<JsonValue> {
    this.#assertRevision(input.revision);
    const params: JsonObject = {
      appHandle: input.appHandle, windowId: input.windowId,
      fromX: requireFinite(input.fromX, 'fromX'), fromY: requireFinite(input.fromY, 'fromY'),
      toX: requireFinite(input.toX, 'toX'), toY: requireFinite(input.toY, 'toY'),
      durationMs: input.durationMs, steps: input.steps,
    };
    if (input.mouseButton !== undefined) params.mouseButton = input.mouseButton;
    if (input.modifiers !== undefined && input.modifiers.length > 0) params.modifiers = [...input.modifiers];
    if (input.snapshotId !== undefined) params.snapshotId = input.snapshotId;
    return await this.#action('drag', options, params);
  }

  async typeText(appHandle: string, text: string, options: DesktopActionOptions): Promise<JsonValue> {
    return await this.#action('typeText', options, { appHandle, text });
  }

  async pressKey(appHandle: string, key: string, modifiers: readonly string[], options: DesktopActionOptions): Promise<JsonValue> {
    const params: JsonObject = { appHandle, key };
    if (modifiers.length > 0) params.modifiers = [...modifiers];
    return await this.#action('pressKey', options, params);
  }

  async keyEvent(appHandle: string, key: string, direction: 'down' | 'up', options: DesktopActionOptions): Promise<JsonValue> {
    return await this.#action('sendKeyEvent', options, { appHandle, key, direction });
  }

  async releaseHeldInputs(): Promise<readonly string[]> {
    const connection = this.#connection;
    if (connection === null) {
      this.#ensureOpen();
      return [];
    }
    try {
      return await connection.releaseHeldInputs();
    } catch (error) {
      await this.#quarantine();
      throw error;
    }
  }

  /**
   * Abort and drain this connection's in-flight input without deciding the
   * final control mode. An application-wide coordinator uses this to drain
   * every session before it grants human control; a failed drain quarantines
   * this connection and closes it. The caller must then call
   * enterHumanMode(), returnToAgentAfterDrain(), or leave the connection
   * closed.
   */
  async drainForTakeover(reason: string): Promise<DesktopTakeoverReport> {
    this.#ensureOpen();
    if (this.#control === 'draining' || this.#control === 'releasing') {
      throw new DesktopError('DESKTOP_TRANSITION', 'Desktop control is transitioning. Wait for it to finish.');
    }
    const startedAt = Date.now();
    this.#control = 'draining';
    this.#revision += 1;
    const victims = [...this.#inflight.values()];
    for (const action of victims) {
      action.abort.abort(new DesktopError('DESKTOP_HUMAN_CONTROL', 'Human took desktop control: ' + reason));
    }
    const drained = victims.length === 0 || await this.#waitForDrain(victims);
    let releasedInputs: readonly string[] = [];
    if (drained) {
      releasedInputs = await this.releaseHeldInputs();
      this.#ensureOpen();
    } else {
      await this.#quarantine();
      this.#inflight.clear();
    }
    const report: DesktopTakeoverReport = {
      reason,
      aborted: victims.length,
      drained,
      quarantined: !drained,
      remainingActions: [...this.#inflight.values()].map(action => action.label),
      releasedInputs,
      tookMs: Date.now() - startedAt,
    };
    this.#lastTakeover = report;
    return report;
  }

  /** Finish a successful drain by gating input behind human control. */
  enterHumanMode(): void {
    this.#ensureOpen();
    this.#control = 'human';
    this.#revision += 1;
  }

  /** Undo a drain that did not become a human takeover. Never opens a closed connection. */
  returnToAgentAfterDrain(): void {
    if (this.#closed) return;
    if (this.#control !== 'draining') return;
    this.#control = 'agent';
    this.#revision += 1;
  }

  /** Adopt the application-wide human gate for a session created while it is held. */
  adoptHumanMode(): void {
    if (this.#closed || this.#control !== 'agent') return;
    this.#control = 'human';
    this.#revision += 1;
  }

  async takeover(reason: string): Promise<DesktopTakeoverReport> {
    const report = await this.drainForTakeover(reason);
    if (report.drained) this.enterHumanMode();
    return report;
  }

  async release(): Promise<{ readonly permissions: DesktopPermissionState; readonly apps: readonly DesktopApplication[] }> {
    this.#ensureOpen();
    if (this.#control !== 'human') {
      throw new DesktopError('DESKTOP_HUMAN_CONTROL', 'Returning desktop control requires a completed human takeover.');
    }
    this.#control = 'releasing';
    this.#revision += 1;
    try {
      const permissions = await this.permissions();
      const apps = await this.listApps();
      this.#ensureOpen();
      this.#control = 'agent';
      this.#revision += 1;
      return { permissions, apps };
    } catch (error) {
      if (!this.#closed) this.#control = 'human';
      this.#revision += 1;
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#control = 'draining';
    this.#revision += 1;
    const victims = [...this.#inflight.values()];
    for (const action of victims) {
      action.abort.abort(new DesktopError('DESKTOP_CLOSED', 'Desktop controller is closing.'));
    }
    if (victims.length > 0) await this.#waitForDrain(victims);
    this.#inflight.clear();
    await this.#disconnect();
  }

  async #disconnect(): Promise<void> {
    // A launch already in progress still owns a socket. Wait for it to settle;
    // #connected closes a connection arriving after shutdown before publishing it.
    await this.#connecting?.catch(() => {});
    const connection = this.#connection;
    this.#connection = null;
    this.#connecting = null;
    if (connection !== null) await connection.close();
  }

  async #quarantine(): Promise<void> {
    this.#closed = true;
    this.#quarantined = true;
    this.#control = 'draining';
    this.#revision += 1;
    for (const action of this.#inflight.values()) action.abort.abort();
    // This may run inside an action's cancellation cleanup; do not wait on
    // that action's own done promise as close() would.
    await this.#disconnect();
  }

  async #connected(): Promise<DesktopHelperConnection> {
    this.#ensureOpen();
    if (this.#connection !== null && !this.#connection.closed) return this.#connection;
    if (this.#connecting === null) {
      this.#connecting = DesktopHelperConnection.connect(this.#helperOptions).then(async connection => {
        if (this.#closed) {
          await connection.close();
          throw new DesktopError('DESKTOP_CLOSED', 'Desktop controller closed while its helper was starting.');
        }
        this.#connection = connection;
        return connection;
      }).finally(() => {
        this.#connecting = null;
      });
    }
    try {
      return await this.#connecting;
    } catch (error) {
      if (error instanceof DesktopError) throw error;
      throw new DesktopError('DESKTOP_HELPER_START_FAILED',
        'Cannot connect to the macOS desktop helper: ' + messageOf(error));
    }
  }

  async #requirePermission(permission: DesktopPermission): Promise<void> {
    const state = await this.permissions();
    if (state[permission]) return;
    throw new DesktopError('DESKTOP_PERMISSION_DENIED',
      'macOS ' + (permission === 'accessibility' ? 'Accessibility' : 'Screen Recording') +
      ' permission is not granted for the HelmHarness desktop helper. ' + SETTINGS[permission],
      { permission, settings: SETTINGS[permission], bundleId: 'com.helmharness.desktop-helper' });
  }

  #ensureOpen(): void {
    if (this.#closed) throw new DesktopError('DESKTOP_CLOSED', 'Desktop controller has been closed.');
  }

  #assertControl(): void {
    if (this.#control !== 'agent') {
      throw new DesktopError('DESKTOP_HUMAN_CONTROL',
        'Desktop action rejected while control is ' + this.#control + '. Wait for control to return to the agent.');
    }
  }

  #assertRevision(revision: number | undefined): void {
    if (revision === undefined) return;
    if (!Number.isInteger(revision) || revision !== this.#revision) {
      throw new DesktopError('DESKTOP_STALE_OBSERVATION',
        'Observation revision is stale (expected ' + String(this.#revision) + ', got ' + String(revision) +
        '). Call desktop_observe again and use its snapshotId and revision.',
        { currentRevision: this.#revision, providedRevision: revision, reobserve: true });
    }
  }

  #elementParams(target: DesktopElementTarget): JsonObject {
    this.#assertRevision(target.revision);
    const params: JsonObject = {
      appHandle: target.appHandle,
      snapshotId: target.snapshotId,
      elementId: target.elementId,
    };
    if (target.windowId !== undefined) params.windowId = target.windowId;
    return params;
  }

  async #read(method: string, params: JsonObject, signal?: AbortSignal): Promise<JsonValue> {
    this.#ensureOpen();
    const connection = await this.#connected();
    try {
      return await connection.request(method, params, signal === undefined ? {} : { signal });
    } catch (error) {
      throw this.#translate(error);
    }
  }

  async #action(method: string, options: DesktopActionOptions, params: JsonObject): Promise<JsonValue> {
    return await this.#runAction(method, options.signal, async signal => {
      await this.#requirePermission('accessibility');
      const connection = await this.#connected();
      try {
        return await connection.request(method, params, { signal });
      } catch (error) {
        throw this.#translate(error);
      }
    });
  }

  async #runAction<T>(label: string, signal: AbortSignal, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.#ensureOpen();
    this.#assertControl();
    if (signal.aborted) {
      throw new DesktopError('DESKTOP_CANCELLED', label + ' was cancelled before it started.', { outcome: 'not-dispatched' });
    }
    const id = 'desktop-action-' + String(++this.#actionSeq);
    const abort = new AbortController();
    let resolveDone: () => void = () => {};
    const done = new Promise<void>(resolve => { resolveDone = resolve; });
    const entry: InflightAction = { id, label, abort, done, resolveDone };
    const forward = () => abort.abort(signal.reason);
    signal.addEventListener('abort', forward, { once: true });
    this.#inflight.set(id, entry);
    try {
      const result = await action(abort.signal);
      if (abort.signal.aborted) {
        throw new DesktopError('DESKTOP_CANCELLED',
          label + ' was interrupted; its side effects may be partial. Observe before deciding what to do.',
          { method: label, outcome: 'partial-or-unknown' });
      }
      return result;
    } catch (error) {
      const interrupted = error instanceof DesktopError &&
        (error.code === 'DESKTOP_CANCELLED' || error.code === 'DESKTOP_OUTCOME_UNKNOWN' || error.code === 'DESKTOP_TIMEOUT');
      const failure = abort.signal.aborted && !interrupted
        ? new DesktopError('DESKTOP_CANCELLED',
          label + ' was interrupted; its side effects may be partial. Observe before deciding what to do.',
          { method: label, outcome: 'partial-or-unknown' })
        : error;
      if (failure instanceof DesktopError &&
          (failure.code === 'DESKTOP_CANCELLED' || failure.code === 'DESKTOP_OUTCOME_UNKNOWN' || failure.code === 'DESKTOP_TIMEOUT')) {
        let released: readonly string[];
        try {
          released = await this.releaseHeldInputs();
        } catch (releaseError) {
          throw new DesktopError('DESKTOP_OUTCOME_UNKNOWN',
            failure.message + ' Held-input release could not be confirmed; this desktop session is closed. ' +
            'Explicitly recover it before using it again.',
            {
              ...failure.details, outcome: 'unknown', releaseConfirmed: false, interruptedCode: failure.code,
              releaseError: {
                code: releaseError instanceof DesktopError ? releaseError.code : 'Error',
                message: messageOf(releaseError),
                ...(releaseError instanceof DesktopError ? { details: releaseError.details } : {}),
              },
            });
        }
        throw new DesktopError(failure.code, failure.message,
          { ...failure.details, releaseConfirmed: true, releasedInputs: released });
      }
      throw failure;
    } finally {
      signal.removeEventListener('abort', forward);
      this.#inflight.delete(id);
      resolveDone();
    }
  }

  #translate(error: unknown): unknown {
    if (!(error instanceof DesktopError)) return error;
    const nativeCode = typeof error.details.nativeCode === 'string' ? error.details.nativeCode : '';
    if (nativeCode === 'PERMISSION_DENIED') {
      return new DesktopError('DESKTOP_PERMISSION_DENIED',
        error.message + ' ' + SETTINGS.accessibility + ' ' + SETTINGS.screenRecording,
        { ...error.details, permission: 'accessibility', settings: SETTINGS });
    }
    if (['STALE_APP', 'STALE_SNAPSHOT', 'WINDOW_CHANGED', 'WINDOW_UNAVAILABLE', 'APP_UNAVAILABLE', 'APP_PATH_UNAVAILABLE', 'AMBIGUOUS_APP'].includes(nativeCode)) {
      return new DesktopError('DESKTOP_STALE_OBSERVATION',
        error.message + ' Re-observe applications/windows with desktop_list_apps, desktop_list_windows and desktop_observe before another action.',
        { ...error.details, reobserve: true });
    }
    return error;
  }

  #application(value: JsonValue, index: number, requireHandle: boolean): DesktopApplication {
    const record = asRecord(value, 'application[' + String(index) + ']');
    const appHandle = typeof record.appHandle === 'string' && record.appHandle !== '' ? record.appHandle : undefined;
    if (requireHandle && appHandle === undefined) {
      throw new DesktopError('DESKTOP_PROTOCOL', 'getApp did not return an application handle.');
    }
    return {
      ...(appHandle === undefined ? {} : { appHandle }),
      name: typeof record.name === 'string' ? record.name : typeof record.displayName === 'string' ? record.displayName : '',
      running: record.running === undefined ? record.isRunning === true : record.running === true,
      ...(typeof record.pid === 'number' ? { pid: record.pid } : {}),
      ...(typeof record.bundleId === 'string' ? { bundleId: record.bundleId } : {}),
      ...(typeof record.authorization === 'object' && record.authorization !== null && !Array.isArray(record.authorization)
        ? { authorization: record.authorization as JsonObject } : {}),
    };
  }

  #window(value: JsonValue, label: string): DesktopWindow {
    const record = asRecord(value, label);
    return {
      windowId: requireString(record.windowId, label + '.windowId'),
      appName: typeof record.appName === 'string' ? record.appName : '',
      title: typeof record.title === 'string' ? record.title : '',
      bounds: this.#bounds(record.bounds, label + '.bounds'),
      isOnScreen: record.isOnScreen === true,
      onCurrentSpace: typeof record.onCurrentSpace === 'boolean' ? record.onCurrentSpace : null,
      ...(record.cacheOnly === true ? { cacheOnly: true } : {}),
    };
  }

  #bounds(value: JsonValue | undefined, label: string): { x: number; y: number; width: number; height: number } {
    const record = asRecord(value, label);
    return {
      x: requireFinite(record.x, label + '.x'),
      y: requireFinite(record.y, label + '.y'),
      width: requireFinite(record.width, label + '.width'),
      height: requireFinite(record.height, label + '.height'),
    };
  }

  #element(value: JsonValue, index: number): DesktopElement {
    const label = 'element[' + String(index) + ']';
    const record = asRecord(value, label);
    const bounds = Array.isArray(record.bounds) && record.bounds.length === 4
      ? record.bounds.map((item, position) => requireFinite(item, label + '.bounds[' + String(position) + ']')) as [number, number, number, number]
      : null;
    return {
      elementId: requireString(record.elementId, label + '.elementId'),
      role: typeof record.role === 'string' ? record.role : '',
      title: typeof record.title === 'string' ? record.title : null,
      value: typeof record.value === 'string' ? record.value : null,
      description: typeof record.description === 'string' ? record.description : null,
      identifier: typeof record.identifier === 'string' ? record.identifier : null,
      bounds,
      actions: Array.isArray(record.actions) ? record.actions.filter((item): item is string => typeof item === 'string') : [],
      enabled: typeof record.enabled === 'boolean' ? record.enabled : null,
      selected: typeof record.selected === 'boolean' ? record.selected : null,
    };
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
}

function asRecord(value: JsonValue | undefined, label: string): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DesktopError('DESKTOP_PROTOCOL', 'Expected an object for ' + label + '.');
  }
  return value as JsonObject;
}

function requireString(value: JsonValue | undefined, label: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new DesktopError('DESKTOP_PROTOCOL', 'Expected a non-empty string for ' + label + '.');
  }
  return value;
}

function requireFinite(value: JsonValue | undefined, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new DesktopError('DESKTOP_PROTOCOL', 'Expected a finite number for ' + label + '.');
  }
  return value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
