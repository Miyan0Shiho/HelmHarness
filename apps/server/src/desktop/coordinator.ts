/**
 * Application-wide macOS desktop coordinator.
 *
 * Every Session keeps its own DesktopController and helper connection, but
 * the physical macOS desktop is shared. This coordinator owns the two facts a
 * per-Session controller cannot own by itself:
 *
 * 1. One Agent run at a time may dispatch desktop input (a runId lease).
 * 2. Human control is a gate over the whole application, not one Session.
 *
 * The mature helper already serializes native operations and cleans up held
 * input on disconnect. This layer only decides admission, drains existing
 * actions before a human handover, releases held input when a run ends, and
 * quarantines a session whose drain fails instead of claiming it was handed
 * over. It does not reimplement keyboard or pointer dispatch.
 */
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonObject, ToolExecutionContext, ToolResult } from '@helmharness/runtime';
import { windowsPrivateLeaf } from '../private-path.ts';
import { DesktopController, type DesktopControllerOptions } from './controller.ts';
import { DesktopToolRegistry, type DesktopToolGate } from './tools.ts';
import {
  DesktopError,
  type DesktopApplication,
  type DesktopControl,
  type DesktopPermissionState,
  type DesktopTakeoverReport,
  type DesktopTakeoverSessionReport,
} from './types.ts';

const DEFAULT_LEASE_WAIT_MS = 30_000;
const READ_ONLY_TOOLS = new Set([
  'desktop_permissions',
  'desktop_list_apps',
  'desktop_get_app',
  'desktop_list_windows',
  'desktop_observe',
  'desktop_screenshot',
  'desktop_control_status',
  'desktop_list_actions',
]);
const CONTROL_TOOL = 'desktop_control';

export type DesktopManagerMode = DesktopControl;
export type DesktopSessionStatus = 'idle' | 'connected' | 'quarantined' | 'closed';
export type DesktopControlOperation = 'take' | 'release' | 'release_inputs';

export interface DesktopSessionRecord {
  readonly sessionId: string;
  readonly cwd?: string;
}

export interface DesktopManagerOptions {
  /** Root under which each Session gets a hashed, private artifact directory. */
  readonly artifactsRoot: string;
  readonly defaultWorkspace: string;
  readonly helper?: DesktopControllerOptions['helper'];
  readonly drainTimeoutMs?: number;
  /** How long an input attempt waits for another run's lease. */
  readonly leaseWaitMs?: number;
  readonly maxTreeChars?: number;
  readonly permissionCacheMs?: number;
}

export interface DesktopLeaseView {
  readonly runId: string;
  readonly sessionId: string;
  readonly acquiredAt: number;
}

export interface DesktopSessionSummary {
  readonly sessionId: string;
  readonly status: DesktopSessionStatus;
  readonly control: DesktopControl;
  readonly revision: number;
  readonly connected: boolean;
  readonly inflight: readonly string[];
  readonly artifactsDir: string;
  readonly lastTakeover: DesktopTakeoverReport | null;
}

export interface DesktopManagerState {
  readonly mode: DesktopManagerMode;
  readonly revision: number;
  readonly lease: DesktopLeaseView | null;
  readonly sessions: readonly DesktopSessionSummary[];
  readonly lastTakeover: DesktopTakeoverReport | null;
  readonly updatedAt: number;
}

export interface DesktopFinishRunReport {
  readonly runId: string;
  readonly sessionId?: string;
  /** True only when this call confirmed the owning controller's input cleanup. */
  readonly released: boolean;
  readonly releasedInputs: readonly string[];
}

export interface DesktopControlResult {
  readonly action: DesktopControlOperation;
  readonly mode: DesktopManagerMode;
  readonly takeover?: DesktopTakeoverReport;
  readonly released?: {
    readonly permissions: DesktopPermissionState;
    readonly apps: readonly DesktopApplication[];
  };
  readonly releasedInputs?: readonly string[];
}

/** The stable per-Session facade the service composes next to its other tools. */
export interface DesktopSessionHandle {
  readonly sessionId: string;
  readonly controller: DesktopController;
  readonly tools: DesktopToolRegistry;
  readonly artifactsDir: string;
  view(): DesktopSessionSummary;
  control(action: DesktopControlOperation, reason?: string): Promise<DesktopControlResult>;
  close(): Promise<void>;
}

interface Lease {
  readonly runId: string;
  readonly sessionId: string;
  readonly acquiredAt: number;
}

interface LeaseWaiter {
  readonly runId: string;
  readonly sessionId: string;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
  onAbort: (() => void) | null;
  settled: boolean;
  settle(error?: DesktopError): void;
}

class ManagedSession implements DesktopSessionHandle {
  readonly sessionId: string;
  readonly controller: DesktopController;
  readonly tools: DesktopToolRegistry;
  readonly artifactsDir: string;
  readonly #manager: DesktopManager;

  constructor(manager: DesktopManager, record: DesktopSessionRecord, controller: DesktopController,
    tools: DesktopToolRegistry, artifactsDir: string) {
    this.#manager = manager;
    this.sessionId = record.sessionId;
    this.controller = controller;
    this.tools = tools;
    this.artifactsDir = artifactsDir;
  }

  view(): DesktopSessionSummary {
    return sessionSummary(this);
  }

  async control(action: DesktopControlOperation, reason?: string): Promise<DesktopControlResult> {
    return await this.#manager.control(this.sessionId, action, reason);
  }

  async close(): Promise<void> {
    await this.#manager.closeSession(this.sessionId);
  }
}

class ManagerToolGate implements DesktopToolGate {
  readonly #manager: DesktopManager;
  readonly #sessionId: string;

  constructor(manager: DesktopManager, sessionId: string) {
    this.#manager = manager;
    this.#sessionId = sessionId;
  }

  execute(tool: string, input: JsonObject, context: ToolExecutionContext,
    run: () => Promise<ToolResult>): Promise<ToolResult> {
    return this.#manager.executeTool(this.#sessionId, tool, input, context, run);
  }
}

export class DesktopManager {
  readonly #options: DesktopManagerOptions;
  readonly #sessions = new Map<string, ManagedSession>();
  readonly #leaseWaitMs: number;
  readonly #waiters: LeaseWaiter[] = [];
  #mode: DesktopManagerMode = 'agent';
  #revision = 0;
  #lease: Lease | null = null;
  #cleanup: Promise<void> | null = null;
  #lastTakeover: DesktopTakeoverReport | null = null;
  #closed = false;

  constructor(options: DesktopManagerOptions) {
    this.#options = options;
    this.#leaseWaitMs = options.leaseWaitMs ?? DEFAULT_LEASE_WAIT_MS;
    if (!Number.isFinite(this.#leaseWaitMs) || this.#leaseWaitMs <= 0) {
      throw new DesktopError('DESKTOP_INPUT_INVALID', 'Desktop leaseWaitMs must be a positive finite number.');
    }
    ensurePrivateDirectory(options.artifactsRoot);
  }

  /** Stable, lazy session handle. Creating it never starts or connects the helper. */
  session(record: DesktopSessionRecord): DesktopSessionHandle {
    this.#ensureOpen();
    if (record.sessionId === '') throw new DesktopError('DESKTOP_INPUT_INVALID', 'Desktop sessionId cannot be empty.');
    const existing = this.#sessions.get(record.sessionId);
    if (existing !== undefined) return existing;
    const artifactsDir = join(this.#options.artifactsRoot, artifactSegment(record.sessionId));
    // No native desktop is available on Windows. Only an explicitly configured
    // peer can produce screenshots there; protect its artifact directory up front.
    if (process.platform === 'win32' && this.#options.helper?.executablePath !== undefined) {
      windowsPrivateLeaf(artifactsDir, 'directory',
        lstatSync(artifactsDir, { throwIfNoEntry: false }) ? 'verify' : 'create');
    } else {
      ensurePrivateDirectory(artifactsDir);
    }
    const controller = new DesktopController({
      sessionId: record.sessionId,
      workspace: record.cwd ?? this.#options.defaultWorkspace,
      artifactsDir,
      ...(this.#options.helper === undefined ? {} : { helper: this.#options.helper }),
      ...(this.#options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: this.#options.drainTimeoutMs }),
      ...(this.#options.maxTreeChars === undefined ? {} : { maxTreeChars: this.#options.maxTreeChars }),
      ...(this.#options.permissionCacheMs === undefined ? {} : { permissionCacheMs: this.#options.permissionCacheMs }),
    });
    const tools = new DesktopToolRegistry(controller, new ManagerToolGate(this, record.sessionId));
    const session = new ManagedSession(this, record, controller, tools, artifactsDir);
    if (this.#mode === 'human') controller.adoptHumanMode();
    this.#sessions.set(record.sessionId, session);
    this.#revision += 1;
    return session;
  }

  sessionView(sessionId: string): DesktopSessionSummary | null {
    return this.#sessions.get(sessionId)?.view() ?? null;
  }

  /** Explicit read-only probe; ordinary state reads stay disconnected. */
  async permissions(sessionId: string): Promise<DesktopPermissionState> {
    this.#ensureOpen();
    return await this.#requireSession(sessionId).controller.permissions();
  }

  state(): DesktopManagerState {
    return {
      mode: this.#mode,
      revision: this.#revision,
      lease: this.#lease === null ? null : { ...this.#lease },
      sessions: [...this.#sessions.values()].map(session => session.view()),
      lastTakeover: this.#lastTakeover,
      updatedAt: Date.now(),
    };
  }

  /** Application-wide human takeover. It drains every known session first. */
  async takeover(sessionId: string, reason: string): Promise<DesktopTakeoverReport> {
    this.#ensureOpen();
    this.#requireSession(sessionId);
    if (this.#mode === 'draining' || this.#mode === 'releasing') throw transitionError(this.#mode);
    if (this.#mode === 'human') {
      throw new DesktopError('DESKTOP_HUMAN_CONTROL', 'Human control is already active across the desktop.');
    }
    const startedAt = Date.now();
    this.#mode = 'draining';
    this.#revision += 1;
    this.#rejectWaiters(transitionError('draining'));
    // Draining each session releases its held input, so this lease cannot be
    // used for input after the gate changes. A later terminal event is a no-op.
    this.#lease = null;
    const outcomes: DesktopTakeoverSessionReport[] = [];
    let failed = false;
    for (const session of [...this.#sessions.values()]) {
      if (session.controller.closed) {
        outcomes.push({ sessionId: session.sessionId, aborted: 0, drained: true, quarantined: true,
          remainingActions: [], releasedInputs: [], tookMs: 0 });
        continue;
      }
      try {
        const report = await session.controller.drainForTakeover(reason);
        outcomes.push({
          sessionId: session.sessionId,
          aborted: report.aborted,
          drained: report.drained,
          quarantined: report.quarantined,
          remainingActions: report.remainingActions,
          releasedInputs: report.releasedInputs,
          tookMs: report.tookMs,
        });
        if (!report.drained) failed = true;
      } catch (error) {
        failed = true;
        outcomes.push({ sessionId: session.sessionId, aborted: 0, drained: false, quarantined: true,
          remainingActions: [], releasedInputs: [], tookMs: 0 });
        try { await session.controller.close(); } catch { /* already closed */ }
        void error;
      }
    }
    if (failed) {
      for (const session of this.#sessions.values()) session.controller.returnToAgentAfterDrain();
      this.#mode = 'agent';
    } else {
      for (const session of this.#sessions.values()) {
        if (!session.controller.closed) session.controller.enterHumanMode();
      }
      this.#mode = 'human';
    }
    this.#revision += 1;
    const report: DesktopTakeoverReport = {
      reason,
      aborted: outcomes.reduce((sum, item) => sum + item.aborted, 0),
      drained: outcomes.every(item => item.drained),
      quarantined: outcomes.some(item => item.quarantined),
      remainingActions: outcomes.flatMap(item => item.remainingActions.map(action => item.sessionId + ':' + action)),
      releasedInputs: outcomes.flatMap(item => item.releasedInputs.map(input => item.sessionId + ':' + input)),
      tookMs: Date.now() - startedAt,
      sessions: outcomes,
    };
    this.#lastTakeover = report;
    return report;
  }

  /** Return the shared desktop to agents after every session re-observes it. */
  async release(sessionId: string): Promise<{ permissions: DesktopPermissionState; apps: readonly DesktopApplication[] }> {
    this.#ensureOpen();
    const requesting = this.#requireSession(sessionId);
    if (this.#mode === 'draining' || this.#mode === 'releasing') throw transitionError(this.#mode);
    if (this.#mode !== 'human') {
      throw new DesktopError('DESKTOP_HUMAN_CONTROL', 'Returning desktop control requires a completed human takeover.');
    }
    if (requesting.controller.closed) {
      throw new DesktopError('DESKTOP_CLOSED', 'The requesting desktop session is closed; recover it before releasing control.');
    }
    this.#mode = 'releasing';
    this.#revision += 1;
    let released: { permissions: DesktopPermissionState; apps: readonly DesktopApplication[] } | null = null;
    try {
      for (const session of [...this.#sessions.values()]) {
        if (session.controller.closed) continue;
        if (session.controller.control !== 'human') continue;
        const result = await session.controller.release();
        if (session.sessionId === sessionId) released = result;
      }
    } catch (error) {
      // A partially completed retry must not open the gate. Keep every live
      // session behind human control so a retry re-observes all of them.
      for (const session of this.#sessions.values()) session.controller.adoptHumanMode();
      this.#mode = 'human';
      this.#revision += 1;
      throw error;
    }
    if (released === null) {
      for (const session of this.#sessions.values()) session.controller.adoptHumanMode();
      this.#mode = 'human';
      this.#revision += 1;
      throw new DesktopError('DESKTOP_HUMAN_CONTROL', 'No live session completed the control release; human control is still active.');
    }
    this.#mode = 'agent';
    this.#revision += 1;
    this.#pump();
    return released;
  }

  /** Route desktop_control through the global gate instead of one controller. */
  async control(sessionId: string, action: DesktopControlOperation, reason?: string): Promise<DesktopControlResult> {
    this.#ensureOpen();
    const session = this.#requireSession(sessionId);
    if (this.#mode === 'draining' || this.#mode === 'releasing') throw transitionError(this.#mode);
    if (action === 'take') {
      const takeover = await this.takeover(sessionId, reason ?? 'User requested takeover');
      return { action, mode: this.#mode, takeover };
    }
    if (action === 'release') {
      const released = await this.release(sessionId);
      return { action, mode: this.#mode, released };
    }
    if (action === 'release_inputs') {
      const releasedInputs = await session.controller.releaseHeldInputs();
      this.#revision += 1;
      return { action, mode: this.#mode, releasedInputs };
    }
    throw new DesktopError('DESKTOP_INPUT_INVALID', 'Desktop control action must be take, release or release_inputs.');
  }

  /**
   * Runs when a run reaches a terminal state. It confirms input release or
   * disconnects the quarantined connection before admitting a new run.
   */
  async finishRun(runId: string, sessionId?: string): Promise<DesktopFinishRunReport> {
    const lease = this.#lease;
    if (lease === null || lease.runId !== runId || (sessionId !== undefined && lease.sessionId !== sessionId)) {
      return { runId, ...(sessionId === undefined ? {} : { sessionId }), released: false, releasedInputs: [] };
    }
    this.#lease = null;
    this.#revision += 1;
    const session = this.#sessions.get(lease.sessionId);
    const cleanup = (async (): Promise<readonly string[] | null> => {
      if (session === undefined || session.controller.closed) return null;
      return await session.controller.releaseHeldInputs();
    })();
    const cleanupWait = cleanup.then(() => undefined, () => undefined);
    this.#cleanup = cleanupWait;
    try {
      const releasedInputs = await cleanup;
      return { runId, sessionId: lease.sessionId, released: releasedInputs !== null, releasedInputs: releasedInputs ?? [] };
    } catch {
      return { runId, sessionId: lease.sessionId, released: false, releasedInputs: [] };
    } finally {
      if (this.#cleanup === cleanupWait) this.#cleanup = null;
      this.#pump();
    }
  }

  /** Terminal-event alias used by the service's run subscription. */
  async onRunTerminal(runId: string, sessionId?: string): Promise<void> {
    await this.finishRun(runId, sessionId);
  }

  /** Close one session. A lease owned by it is dropped and its input released. */
  async closeSession(sessionId: string): Promise<void> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return;
    this.#sessions.delete(sessionId);
    if (this.#lease?.sessionId === sessionId) this.#lease = null;
    this.#revision += 1;
    const closing = session.controller.close();
    const wait = closing.then(() => undefined, () => undefined);
    this.#cleanup = wait;
    try { await closing; }
    finally {
      if (this.#cleanup === wait) this.#cleanup = null;
      this.#pump();
    }
  }

  /**
   * Explicit recovery entry after a quarantine or failed connection. It
   * closes and forgets the old handle; the next session(record) call creates a
   * fresh controller without restarting the whole service.
   */
  async recoverSession(sessionId: string): Promise<DesktopManagerState> {
    this.#ensureOpen();
    await this.closeSession(sessionId);
    return this.state();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#mode = 'draining';
    this.#revision += 1;
    this.#rejectWaiters(new DesktopError('DESKTOP_CLOSED', 'Desktop manager is closing.'));
    this.#lease = null;
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.allSettled(sessions.map(session => session.controller.close()));
    this.#revision += 1;
  }

  /** Gate used by DesktopToolRegistry. Not part of the public service surface. */
  async executeTool(sessionId: string, tool: string, input: JsonObject, context: ToolExecutionContext,
    run: () => Promise<ToolResult>): Promise<ToolResult> {
    this.#ensureOpen();
    const session = this.#requireSession(sessionId);
    if (tool === CONTROL_TOOL) return await this.#controlTool(session, input);
    if (READ_ONLY_TOOLS.has(tool)) {
      if (this.#mode === 'draining' || this.#mode === 'releasing') throw transitionError(this.#mode);
      return await run();
    }
    if (this.#mode === 'draining' || this.#mode === 'releasing') throw transitionError(this.#mode);
    if (this.#mode !== 'agent') throw humanError(this.#mode);
    await this.#acquireLease(context.runId, sessionId, context.signal);
    return await run();
  }

  async #controlTool(session: ManagedSession, input: JsonObject): Promise<ToolResult> {
    const action = typeof input.action === 'string' ? input.action : '';
    const reason = typeof input.reason === 'string' && input.reason !== '' ? input.reason : 'User requested takeover';
    if (action === 'take') {
      const takeover = await this.takeover(session.sessionId, reason);
      return toolSuccess({ takeover, control: this.#mode, manager: this.state() });
    }
    if (action === 'release') {
      const released = await this.release(session.sessionId);
      return toolSuccess({ released, control: this.#mode, manager: this.state() });
    }
    if (action === 'release_inputs') {
      if (this.#mode === 'draining' || this.#mode === 'releasing') throw transitionError(this.#mode);
      const releasedInputs = await session.controller.releaseHeldInputs();
      this.#revision += 1;
      return toolSuccess({ releasedInputs, control: this.#mode, manager: this.state() });
    }
    throw new DesktopError('DESKTOP_INPUT_INVALID', 'Desktop control action must be take, release or release_inputs.');
  }

  async #acquireLease(runId: string, sessionId: string, signal: AbortSignal): Promise<void> {
    if (runId === '') throw new DesktopError('DESKTOP_INPUT_INVALID', 'Desktop input requires a runId.');
    if (this.#mode !== 'agent') throw humanError(this.#mode);
    if (this.#lease !== null) {
      if (this.#lease.runId === runId && this.#lease.sessionId === sessionId) return;
      return await this.#waitForLease(runId, sessionId, signal);
    }
    if (this.#cleanup === null && this.#waiters.length === 0) {
      this.#lease = { runId, sessionId, acquiredAt: Date.now() };
      this.#revision += 1;
      return;
    }
    return await this.#waitForLease(runId, sessionId, signal);
  }

  #waitForLease(runId: string, sessionId: string, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: LeaseWaiter = {
        runId, sessionId, resolve, reject,
        timer: null, onAbort: null, settled: false,
        settle: () => {},
      };
      waiter.settle = (error?: DesktopError): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        if (waiter.timer !== null) clearTimeout(waiter.timer);
        if (waiter.onAbort !== null) signal.removeEventListener('abort', waiter.onAbort);
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        if (error === undefined) resolve();
        else reject(error);
      };
      waiter.timer = setTimeout(() => {
        const owner = this.#lease;
        const ownerText = owner === null ? '' : ' (held by run ' + owner.runId + ' in session ' + owner.sessionId + ')';
        waiter.settle(new DesktopError('DESKTOP_RUN_BUSY',
          'Desktop input is owned by another Agent run' + ownerText + '. Wait for its terminal cleanup or take human control.',
          { waitingRunId: runId, waitingSessionId: sessionId, ...(owner === null ? {} : { ownerRunId: owner.runId, ownerSessionId: owner.sessionId }) }));
      }, this.#leaseWaitMs);
      waiter.timer.unref();
      waiter.onAbort = () => waiter.settle(new DesktopError('DESKTOP_CANCELLED',
        'Desktop input wait was cancelled before dispatch.', { runId, sessionId, outcome: 'not-dispatched' }));
      if (signal.aborted) {
        waiter.onAbort();
        return;
      }
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.#waiters.push(waiter);
      this.#pump();
    });
  }

  #pump(): void {
    while (this.#mode === 'agent' && this.#lease === null && this.#cleanup === null && this.#waiters.length > 0) {
      const waiter = this.#waiters.shift();
      if (waiter === undefined) return;
      if (waiter.settled) continue;
      waiter.settled = true;
      if (waiter.timer !== null) clearTimeout(waiter.timer);
      this.#lease = { runId: waiter.runId, sessionId: waiter.sessionId, acquiredAt: Date.now() };
      this.#revision += 1;
      waiter.resolve();
    }
  }

  #rejectWaiters(error: DesktopError): void {
    for (const waiter of this.#waiters.splice(0)) waiter.settle(error);
  }

  #requireSession(sessionId: string): ManagedSession {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new DesktopError('DESKTOP_SESSION_MISMATCH',
        'Desktop session ' + sessionId + ' is not open in this desktop manager. Call session(record) first.');
    }
    return session;
  }

  #ensureOpen(): void {
    if (this.#closed) throw new DesktopError('DESKTOP_CLOSED', 'Desktop manager has been closed.');
  }
}

function sessionSummary(session: ManagedSession): DesktopSessionSummary {
  const state = session.controller.state();
  const status: DesktopSessionStatus = session.controller.closed
    ? session.controller.quarantined ? 'quarantined' : 'closed'
    : state.connected ? 'connected' : 'idle';
  return {
    sessionId: session.sessionId,
    status,
    control: state.control,
    revision: state.revision,
    connected: state.connected,
    inflight: state.inflight,
    artifactsDir: session.artifactsDir,
    lastTakeover: state.lastTakeover,
  };
}

function toolSuccess(value: unknown): ToolResult {
  return { content: JSON.stringify(value), isError: false };
}

function transitionError(mode: DesktopManagerMode): DesktopError {
  return new DesktopError('DESKTOP_TRANSITION',
    'Desktop control is transitioning (' + mode + '). No input was dispatched; wait for the transition to finish.');
}

function humanError(mode: DesktopManagerMode): DesktopError {
  return new DesktopError('DESKTOP_HUMAN_CONTROL',
    'Human control holds the shared macOS desktop (' + mode + '). Agent input was rejected and not dispatched.');
}

function artifactSegment(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
}

function ensurePrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory()) {
    throw new DesktopError('DESKTOP_HELPER_START_FAILED', 'Desktop artifact path is not a real directory: ' + directory);
  }
  if ((info.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
}
