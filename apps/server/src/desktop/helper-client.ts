/**
 * One JSONL connection to the standalone HelmHarness macOS desktop helper.
 *
 * The helper application is launched through LaunchServices (its own TCC
 * identity) and serves a per-user Unix socket. This module owns process/socket
 * startup, the protocol-1 hello, framing, bounded replies, cancellation and
 * connection cleanup. It never retries an input operation.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JsonObject, JsonValue } from '@helmharness/runtime';
import { windowsPrivateLeaf } from '../private-path.ts';
import { DesktopError } from './types.ts';

const MAX_HANDSHAKE_BYTES = 16 * 1024;
const MAX_DIAGNOSTIC_BYTES = 32 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;

export interface DesktopHelperLimits {
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
  readonly axTimeoutMs: number;
  readonly textEventIntervalMs: number;
  readonly maxClickHoldMs: number;
  readonly screenshotTimeoutMs: number;
  readonly timeoutMs: number;
  readonly graceMs: number;
}

export const DEFAULT_DESKTOP_HELPER_LIMITS: DesktopHelperLimits = {
  maxRequestBytes: 1024 * 1024,
  maxResponseBytes: 32 * 1024 * 1024,
  axTimeoutMs: 30_000,
  textEventIntervalMs: 0.25,
  maxClickHoldMs: 5000,
  screenshotTimeoutMs: 20_000,
  timeoutMs: 30_000,
  graceMs: 3000,
};

export interface DesktopHelperConnectOptions {
  /** Explicit executable override; tests point this at a fixture server. */
  readonly executablePath?: string;
  /** Extra argv used by fixture servers. */
  readonly executableArgs?: readonly string[];
  /** Explicit runtime directory override; tests use an isolated temp directory. */
  readonly runtimeDirectory?: string;
  readonly limits?: Partial<DesktopHelperLimits>;
  readonly connectTimeoutMs?: number;
}

export interface DesktopHelperInfo {
  readonly executablePath: string;
  readonly runtimeKey: string;
  readonly runtimeDirectory: string;
  readonly serverPid: number;
  readonly serverInstanceId: string;
}

interface PendingRequest {
  readonly id: string;
  readonly method: string;
  readonly resolve: (value: JsonValue) => void;
  readonly reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
  readonly signal: AbortSignal | undefined;
  onAbort: (() => void) | null;
  cancelled: boolean;
  settled: boolean;
}

export function defaultDesktopHelperPath(): string {
  const configured = process.env.HELMHARNESS_DESKTOP_HELPER;
  if (configured !== undefined && configured !== '') return configured;
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(here, '..', '..', '..', '..');
  const arch = process.arch === 'x64' ? 'x64' : 'arm64';
  return join(repoRoot, 'vendor', 'macos-desktop', 'bin', 'darwin-' + arch,
    'HelmHarness Desktop Helper.app', 'Contents', 'MacOS', 'helmharness-desktop-native');
}

function nativeFailure(code: string, message: string, details: Readonly<Record<string, unknown>> = {}): DesktopError {
  return new DesktopError('DESKTOP_NATIVE', message, { nativeCode: code, ...details });
}

function asObject(value: JsonValue): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DesktopError('DESKTOP_PROTOCOL', 'Desktop helper returned a non-object result.');
  }
  return value as JsonObject;
}

export class DesktopHelperConnection {
  readonly #socket: Socket;
  readonly #limits: DesktopHelperLimits;
  readonly #info: DesktopHelperInfo;
  readonly #pending = new Map<string, PendingRequest>();
  #frameParts: Buffer[] = [];
  #frameBytes = 0;
  #nextId = 0;
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;
  #closing: Promise<void> | null = null;
  #diagnostics = '';
  #launcherStderr = '';

  private constructor(socket: Socket, limits: DesktopHelperLimits, info: DesktopHelperInfo) {
    this.#socket = socket;
    this.#limits = limits;
    this.#info = info;
    socket.on('error', error => this.#failAll(new DesktopError('DESKTOP_HELPER_START_FAILED',
      'Desktop helper connection failed: ' + error.message)));
    socket.on('close', () => {
      this.#closed = true;
      this.#failAll(new DesktopError('DESKTOP_HELPER_START_FAILED',
        'Desktop helper connection closed.' + this.diagnosticsSuffix()));
    });
  }

  get info(): DesktopHelperInfo {
    return this.#info;
  }

  get closed(): boolean {
    return this.#closed || this.#closing !== null;
  }

  diagnostics(): string {
    return this.#launcherStderr + this.#diagnostics;
  }

  diagnosticsSuffix(): string {
    const text = this.diagnostics().trim();
    return text === '' ? '' : ' Helper diagnostics: ' + text.slice(-MAX_DIAGNOSTIC_BYTES);
  }

  static async connect(options: DesktopHelperConnectOptions = {}): Promise<DesktopHelperConnection> {
    const limits: DesktopHelperLimits = { ...DEFAULT_DESKTOP_HELPER_LIMITS, ...options.limits };
    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const executablePath = options.executablePath ?? defaultDesktopHelperPath();
    if (!existsSync(executablePath)) {
      throw new DesktopError('DESKTOP_HELPER_UNAVAILABLE',
        'macOS desktop helper is not built at ' + executablePath + '. Run node scripts/desktop/build-helper.mjs.',
        { executablePath });
    }
    if (!lstatSync(executablePath).isFile()) {
      throw new DesktopError('DESKTOP_HELPER_UNAVAILABLE', 'Desktop helper path is not a regular file: ' + executablePath,
        { executablePath });
    }
    const runtimeKey = createHash('sha256').update(readFileSync(executablePath)).digest('hex');
    const uid = userInfo().uid;
    const runtimeDirectory = options.runtimeDirectory ?? '/tmp/helmharness-desktop-' + String(uid);
    // The default helper is macOS-only. A trusted host may explicitly supply
    // a separate protocol peer on Windows (the test suite uses a fake helper).
    // Unix 0700 and owner checks stay mandatory for all Unix socket launches.
    if (process.platform === 'win32') {
      if (options.executablePath === undefined || options.runtimeDirectory === undefined) {
        throw new DesktopError('DESKTOP_HELPER_UNAVAILABLE', 'The native desktop helper requires macOS.');
      }
      try {
        windowsPrivateLeaf(runtimeDirectory, 'directory', existsSync(runtimeDirectory) ? 'verify' : 'create');
      } catch {
        throw new DesktopError('DESKTOP_HELPER_START_FAILED', 'Desktop helper runtime directory is not private.');
      }
    } else {
      ensureRuntimeDirectory(runtimeDirectory, uid);
    }
    const launch = {
      executablePath, executableArgs: options.executableArgs ?? [], runtimeKey, runtimeDirectory, connectTimeoutMs,
    };
    const ready = await ensureSharedService(launch);
    const socket = await connectWithRetry({ ...launch, stderr: ready.stderr });
    const info = { executablePath, runtimeKey, runtimeDirectory, serverPid: ready.pid, serverInstanceId: ready.instanceId };
    const connection = new DesktopHelperConnection(socket, limits, info);
    connection.#launcherStderr = ready.stderr;
    try {
      await connection.#handshake(connectTimeoutMs, runtimeKey, limits);
    } catch (error) {
      socket.destroy();
      throw error;
    }
    return connection;
  }

  async request(method: string, params: JsonObject, options: {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly kind?: 'operation' | 'screenshot';
  } = {}): Promise<JsonValue> {
    if (this.closed) throw new DesktopError('DESKTOP_CLOSED', 'Desktop helper connection is closed.');
    // A queued request must reject promptly when cancelled instead of waiting
    // behind the current operation and then dispatching after a takeover.
    const gate = { aborted: false, dispatched: false };
    const run = this.#tail.then(() => {
      if (gate.aborted) {
        throw new DesktopError('DESKTOP_CANCELLED', 'Desktop operation was cancelled before dispatch.',
          { method, outcome: 'not-dispatched' });
      }
      gate.dispatched = true;
      return this.#dispatch(method, params, options);
    });
    this.#tail = run.then(() => undefined, () => undefined);
    const signal = options.signal;
    if (signal === undefined) return await run;
    return await new Promise<JsonValue>((resolve, reject) => {
      const onAbort = () => {
        gate.aborted = true;
        if (!gate.dispatched) {
          reject(new DesktopError('DESKTOP_CANCELLED', 'Desktop operation was cancelled before dispatch.',
            { method, outcome: 'not-dispatched' }));
        }
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      run.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value); },
        error => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }

  /** Only a valid helper reply confirms release; failure fences and disconnects this connection. */
  async releaseHeldInputs(): Promise<readonly string[]> {
    if (this.closed) {
      throw new DesktopError('DESKTOP_CLOSED', 'A closed desktop helper connection cannot confirm held-input release.',
        { method: 'releaseHeldInputs', outcome: 'unknown', releaseConfirmed: false });
    }
    // Keep validation and the failure fence inside the serialization queue:
    // a later operation must not dispatch between an RPC rejection and cleanup.
    const run = this.#tail.then(async () => {
      try {
        return parseHeldInputs(await this.#dispatch('releaseHeldInputs', {}, { timeoutMs: 5000 }));
      } catch (error) {
        const failure = new DesktopError('DESKTOP_OUTCOME_UNKNOWN',
          'Desktop helper did not confirm held-input release. Its connection was closed; ' +
          'explicitly recover this desktop session before using it again.',
          {
            ...(error instanceof DesktopError ? error.details : {}),
            method: 'releaseHeldInputs', outcome: 'unknown', releaseConfirmed: false,
            causeCode: error instanceof DesktopError ? error.code : 'Error',
            causeMessage: error instanceof Error ? error.message : String(error),
          });
        this.#closed = true;
        this.#failAll(failure);
        if (!this.#socket.closed) {
          await new Promise<void>(resolve => {
            this.#socket.once('close', () => resolve());
            this.#socket.destroy();
          });
        }
        throw failure;
      }
    });
    this.#tail = run.then(() => undefined, () => undefined);
    return await run;
  }

  /** Release through a direct frame that does not wait behind a wedged operation. */
  async #releaseDirect(): Promise<readonly string[]> {
    if (this.#closed || this.#socket.destroyed) return [];
    const id = 'release-' + String(++this.#nextId);
    try {
      const result = await new Promise<JsonValue>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new Error('release timed out'));
        }, 3000);
        this.#pending.set(id, {
          id, method: 'releaseHeldInputs', resolve: value => { clearTimeout(timer); resolve(value); },
          reject: error => { clearTimeout(timer); reject(error); }, timer: null, signal: undefined,
          onAbort: null, cancelled: false, settled: false,
        });
        if (!this.#writeFrame({ id, method: 'releaseHeldInputs', params: {} })) {
          clearTimeout(timer);
          this.#pending.delete(id);
          reject(new Error('helper connection is closed'));
        }
      });
      return parseHeldInputs(result);
    } catch {
      return [];
    }
  }

  async close(): Promise<void> {
    if (this.#closing !== null) return await this.#closing;
    if (this.#closed) return;
    this.#closing = this.#close();
    return await this.#closing;
  }

  async #close(): Promise<void> {
    try {
      await this.#releaseDirect();
    } finally {
      this.#closed = true;
      if (this.#socket.closed) return;
      const closed = new Promise<void>(resolve => {
        this.#socket.once('close', () => resolve());
      });
      this.#socket.end();
      const timer = setTimeout(() => this.#socket.destroy(), this.#limits.graceMs);
      try {
        await closed;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  async #handshake(timeoutMs: number, runtimeKey: string, limits: DesktopHelperLimits): Promise<void> {
    const config: JsonObject = {
      maxRequestBytes: limits.maxRequestBytes,
      maxResponseBytes: limits.maxResponseBytes,
      axTimeoutMs: limits.axTimeoutMs,
      textEventIntervalMs: limits.textEventIntervalMs,
      maxClickHoldMs: limits.maxClickHoldMs,
      screenshotTimeoutMs: limits.screenshotTimeoutMs,
      timeoutMs: limits.timeoutMs,
      graceMs: limits.graceMs,
      recentActivityWindowMs: 'off',
    };
    this.#socket.write(JSON.stringify({ type: 'hello', protocol: 1, runtimeKey, config }) + '\n');
    const line = await this.#readHandshakeLine(timeoutMs);
    let value: JsonValue;
    try {
      value = JSON.parse(line) as JsonValue;
    } catch {
      throw new DesktopError('DESKTOP_PROTOCOL', 'Desktop helper handshake was not valid JSON.');
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new DesktopError('DESKTOP_PROTOCOL', 'Desktop helper handshake was not an object.');
    }
    const ready = value as JsonObject;
    if (ready.type === 'error' && typeof ready.code === 'string' && typeof ready.message === 'string') {
      throw nativeFailure(ready.code, ready.message);
    }
    if (ready.type !== 'ready' || ready.protocol !== 1 || ready.runtimeKey !== runtimeKey) {
      throw new DesktopError('DESKTOP_PROTOCOL', 'Desktop helper handshake did not confirm this runtime identity.');
    }
    this.#socket.on('data', (chunk: Buffer) => this.#onData(chunk));
  }

  #readHandshakeLine(timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const parts: Buffer[] = [];
      let bytes = 0;
      const timer = setTimeout(() => finish(new DesktopError('DESKTOP_TIMEOUT',
        'Desktop helper did not answer its handshake within ' + String(timeoutMs) + ' ms.')), timeoutMs);
      const onData = (chunk: Buffer) => {
        const newline = chunk.indexOf(10);
        const part = newline === -1 ? chunk : chunk.subarray(0, newline);
        bytes += part.length;
        if (bytes > MAX_HANDSHAKE_BYTES) {
          finish(new DesktopError('DESKTOP_PROTOCOL', 'Desktop helper handshake exceeded its byte limit.'));
          return;
        }
        parts.push(part);
        if (newline !== -1) finish(null, Buffer.concat(parts, bytes).toString('utf8'));
      };
      const onClose = () => finish(new DesktopError('DESKTOP_HELPER_START_FAILED',
        'Desktop helper closed during its handshake.' + this.diagnosticsSuffix()));
      const finish = (error: Error | null, line?: string) => {
        clearTimeout(timer);
        this.#socket.removeListener('data', onData);
        this.#socket.removeListener('close', onClose);
        if (error !== null) reject(error);
        else resolve(line ?? '');
      };
      this.#socket.on('data', onData);
      this.#socket.once('close', onClose);
    });
  }

  #dispatch(method: string, params: JsonObject, options: {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly kind?: 'operation' | 'screenshot';
  }): Promise<JsonValue> {
    if (this.closed) return Promise.reject(new DesktopError('DESKTOP_CLOSED', 'Desktop helper connection is closed.'));
    if (options.signal?.aborted === true) {
      return Promise.reject(new DesktopError('DESKTOP_CANCELLED', 'Desktop operation was cancelled before dispatch.',
        { method, outcome: 'not-dispatched' }));
    }
    const id = 'd' + String(++this.#nextId);
    const timeoutMs = options.timeoutMs ?? (options.kind === 'screenshot'
      ? this.#limits.screenshotTimeoutMs + this.#limits.graceMs
      : this.#limits.timeoutMs + this.#limits.graceMs);
    const frame = JSON.stringify({ id, method, params }) + '\n';
    if (Buffer.byteLength(frame) > this.#limits.maxRequestBytes) {
      return Promise.reject(new DesktopError('DESKTOP_INPUT_INVALID', 'Desktop helper request exceeds its byte limit.',
        { method, limit: this.#limits.maxRequestBytes }));
    }
    return new Promise<JsonValue>((resolve, reject) => {
      const pending: PendingRequest = {
        id, method, resolve, reject, timer: null, signal: options.signal, onAbort: null,
        cancelled: false, settled: false,
      };
      const settle = (error: Error | null, value?: JsonValue) => {
        if (pending.settled) return;
        pending.settled = true;
        if (pending.timer !== null) clearTimeout(pending.timer);
        if (pending.onAbort !== null && pending.signal !== undefined) {
          pending.signal.removeEventListener('abort', pending.onAbort);
        }
        this.#pending.delete(id);
        if (error !== null) reject(error);
        else resolve(value ?? null);
      };
      pending.timer = setTimeout(() => {
        this.#writeFrame({ type: 'cancel', id });
        settle(new DesktopError('DESKTOP_OUTCOME_UNKNOWN',
          'Desktop operation ' + method + ' exceeded ' + String(timeoutMs) +
          ' ms and was cancelled. Its side effects may be partial; observe before deciding what to do.',
          { method, timeoutMs, outcome: 'unknown' }));
      }, timeoutMs);
      pending.onAbort = () => {
        if (pending.settled || pending.cancelled) return;
        pending.cancelled = true;
        this.#writeFrame({ type: 'cancel', id });
        if (pending.timer !== null) clearTimeout(pending.timer);
        const graceTimer = setTimeout(() => {
          settle(new DesktopError('DESKTOP_OUTCOME_UNKNOWN',
            'Desktop operation ' + method + ' was cancelled; the helper did not confirm completion. ' +
            'Its side effects may be partial; observe before deciding what to do.',
            { method, outcome: 'unknown' }));
        }, this.#limits.graceMs);
        // Replace the pending timer so the grace timer can settle the request.
        pending.timer = graceTimer;
      };
      this.#pending.set(id, pending);
      if (options.signal !== undefined) {
        if (options.signal.aborted) {
          pending.onAbort();
          return;
        }
        options.signal.addEventListener('abort', pending.onAbort, { once: true });
      }
      if (!this.#writeFrame({ id, method, params })) {
        settle(new DesktopError('DESKTOP_HELPER_START_FAILED', 'Desktop helper is not accepting requests.', { method }));
      }
    });
  }

  #writeFrame(value: JsonObject): boolean {
    if (this.#closed || this.#socket.destroyed) return false;
    try {
      this.#socket.write(JSON.stringify(value) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  #onData(chunk: Buffer): void {
    // Bound each complete line *before* decoding it. Checking the remainder
    // after dispatch missed oversized frames whose LF arrived in this chunk.
    // Concatenate once per frame, not once per fragment of a large screenshot.
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const part = chunk.subarray(offset, newline < 0 ? chunk.length : newline);
      this.#frameBytes += part.length;
      if (this.#frameBytes > this.#limits.maxResponseBytes) {
        this.#frameParts = [];
        this.#closed = true;
        this.#failAll(new DesktopError('DESKTOP_PROTOCOL', 'Desktop helper reply exceeded the configured byte limit.'));
        this.#socket.destroy();
        return;
      }
      this.#frameParts.push(part);
      if (newline < 0) return;
      const line = Buffer.concat(this.#frameParts, this.#frameBytes).toString('utf8');
      this.#frameParts = [];
      this.#frameBytes = 0;
      offset = newline + 1;
      if (line === '') continue;
      let value: JsonValue;
      try {
        value = JSON.parse(line) as JsonValue;
      } catch {
        this.#diagnostics = (this.#diagnostics + '\n' + line).slice(-MAX_DIAGNOSTIC_BYTES);
        continue;
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
      const record = value as JsonObject;
      if (record.type === 'diagnostic') {
        this.#diagnostics = (this.#diagnostics + '\n' + JSON.stringify(record)).slice(-MAX_DIAGNOSTIC_BYTES);
        continue;
      }
      const id = record.id;
      if (typeof id !== 'string') continue;
      const pending = this.#pending.get(id);
      if (pending === undefined) continue;
      if (pending.timer !== null) clearTimeout(pending.timer);
      if (typeof record.error === 'object' && record.error !== null && !Array.isArray(record.error)) {
        const error = record.error as JsonObject;
        const code = typeof error.code === 'string' ? error.code : 'NATIVE_ERROR';
        const message = typeof error.message === 'string' ? error.message : 'Desktop helper operation failed.';
        this.#settleNative(pending, nativeFailure(code, message, { method: pending.method }));
      } else if (record.result !== undefined) {
        this.#settleNative(pending, null, record.result);
      } else {
        this.#settleNative(pending, new DesktopError('DESKTOP_PROTOCOL',
          'Desktop helper reply contained neither result nor error.', { method: pending.method }));
      }
    }
  }

  #settleNative(pending: PendingRequest, error: Error | null, value?: JsonValue): void {
    if (pending.settled) return;
    pending.settled = true;
    if (pending.timer !== null) clearTimeout(pending.timer);
    if (pending.onAbort !== null && pending.signal !== undefined) {
      pending.signal.removeEventListener('abort', pending.onAbort);
    }
    this.#pending.delete(pending.id);
    if (pending.cancelled) {
      const detail = error === null
        ? 'The helper reported a result after cancellation; the action may have partially or fully completed.'
        : 'The helper reported ' + (error instanceof DesktopError && typeof error.details.nativeCode === 'string'
          ? String(error.details.nativeCode) : 'an error') + ' after cancellation.';
      pending.reject(new DesktopError('DESKTOP_CANCELLED',
        'Desktop operation ' + pending.method + ' was cancelled. ' + detail + ' Observe before deciding what to do.',
        { method: pending.method, outcome: 'partial-or-unknown', helperResult: value ?? null }));
      return;
    }
    if (error !== null) pending.reject(error);
    else pending.resolve(value ?? null);
  }

  #failAll(error: DesktopError): void {
    for (const pending of [...this.#pending.values()]) {
      if (pending.settled) continue;
      pending.settled = true;
      if (pending.timer !== null) clearTimeout(pending.timer);
      if (pending.onAbort !== null && pending.signal !== undefined) {
        pending.signal.removeEventListener('abort', pending.onAbort);
      }
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

function parseHeldInputs(result: JsonValue): readonly string[] {
  if (!Array.isArray(result)) {
    throw new DesktopError('DESKTOP_PROTOCOL', 'Held-input release did not return an array.');
  }
  return result.map(value => {
    const record = asObject(value);
    if (record.kind === 'key' && typeof record.key === 'string' && record.key !== '') return 'key:' + record.key;
    if (record.kind === 'mouse' && typeof record.button === 'string' && record.button !== '') return 'mouse:' + record.button;
    throw new DesktopError('DESKTOP_PROTOCOL', 'Held-input release contained an invalid input record.');
  });
}

function ensureRuntimeDirectory(directory: string, uid: number): void {
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700) {
    throw new DesktopError('DESKTOP_HELPER_START_FAILED',
      'Desktop helper runtime directory must be a real 0700 directory owned by the current user: ' + directory);
  }
}

interface LaunchReady {
  readonly pid: number;
  readonly instanceId: string;
  readonly stderr: string;
}

function ipcAddress(options: { runtimeDirectory: string; runtimeKey: string }): string {
  if (process.platform !== 'win32') return join(options.runtimeDirectory, options.runtimeKey + '.sock');
  const id = createHash('sha256').update(options.runtimeDirectory).update('\0').update(options.runtimeKey).digest('hex');
  return '\\\\.\\pipe\\helmharness-desktop-' + id;
}

function ensureSharedService(options: {
  readonly executablePath: string;
  readonly executableArgs: readonly string[];
  readonly runtimeKey: string;
  readonly runtimeDirectory: string;
  readonly connectTimeoutMs: number;
}): Promise<LaunchReady> {
  return new Promise<LaunchReady>((resolve, reject) => {
    const args = [...options.executableArgs, '--ensure-shared', '--runtime-key', options.runtimeKey,
      '--runtime-directory', options.runtimeDirectory,
      '--startup-timeout-ms', String(options.connectTimeoutMs)];
    if (process.platform === 'win32') args.push('--pipe', ipcAddress(options));
    const child = spawn(options.executablePath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new DesktopError('DESKTOP_HELPER_START_FAILED',
        'Desktop helper launcher exceeded ' + String(options.connectTimeoutMs) + ' ms.' + (stderr === '' ? '' : ' ' + stderr)));
    }, options.connectTimeoutMs + 5000);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => { stdout = (stdout + chunk).slice(-MAX_HANDSHAKE_BYTES); });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-MAX_DIAGNOSTIC_BYTES); });
    child.on('error', error => {
      clearTimeout(timer);
      reject(new DesktopError('DESKTOP_HELPER_START_FAILED',
        'Cannot start the desktop helper launcher: ' + error.message, { executablePath: options.executablePath }));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const line = stdout.split('\n').map(value => value.trim()).filter(value => value !== '').at(-1);
      if (line === undefined) {
        reject(new DesktopError('DESKTOP_HELPER_START_FAILED',
          'Desktop helper launcher exited without a readiness record (exit ' + String(code) + ', signal ' + String(signal) + ').' +
          (stderr === '' ? '' : ' ' + stderr)));
        return;
      }
      let value: JsonValue;
      try { value = JSON.parse(line) as JsonValue; }
      catch {
        reject(new DesktopError('DESKTOP_PROTOCOL', 'Desktop helper launcher returned an invalid readiness record.' + (stderr === '' ? '' : ' ' + stderr)));
        return;
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        reject(new DesktopError('DESKTOP_PROTOCOL', 'Desktop helper launcher returned a non-object readiness record.'));
        return;
      }
      const record = value as JsonObject;
      if (record.type === 'error' && typeof record.code === 'string' && typeof record.message === 'string') {
        reject(nativeFailure(record.code, record.message));
        return;
      }
      if (record.type !== 'ready' || record.protocol !== 1 || record.runtimeKey !== options.runtimeKey ||
          typeof record.pid !== 'number' || typeof record.instanceId !== 'string') {
        reject(new DesktopError('DESKTOP_PROTOCOL', 'Desktop helper launcher did not confirm this runtime identity.'));
        return;
      }
      resolve({ pid: record.pid, instanceId: record.instanceId, stderr });
    });
  });
}

async function connectWithRetry(options: {
  readonly executablePath: string;
  readonly executableArgs: readonly string[];
  readonly runtimeKey: string;
  readonly runtimeDirectory: string;
  readonly connectTimeoutMs: number;
  readonly stderr: string;
}): Promise<Socket> {
  const socketPath = ipcAddress(options);
  const deadline = Date.now() + options.connectTimeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    const socket = await new Promise<Socket | null>(resolve => {
      const candidate = new Socket();
      candidate.once('connect', () => resolve(candidate));
      candidate.once('error', error => {
        candidate.destroy();
        lastError = error;
        resolve(null);
      });
      candidate.connect(socketPath);
    });
    if (socket !== null) return socket;
    // A server may have exited with its previous client; relaunch and retry.
    try {
      await ensureSharedService(options);
    } catch (error) {
      if (error instanceof DesktopError) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new DesktopError('DESKTOP_HELPER_START_FAILED',
    'Desktop helper did not accept a connection at ' + socketPath +
    (lastError === null ? '' : ': ' + (lastError instanceof Error ? lastError.message : String(lastError))) +
    (options.stderr === '' ? '' : ' ' + options.stderr));
}
