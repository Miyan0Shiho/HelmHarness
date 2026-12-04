import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TaskLog, type TaskLogPage } from './task-log.ts';

export type ProcessTaskStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'timed-out';

export interface ProcessTaskOptions {
  readonly shellPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly maxTasks: number;
  readonly graceMs: number;
  readonly maxInputBytes: number;
  /** Explicit root for task logs; null creates a per-registry temp directory. */
  readonly logRoot: string | null;
  readonly maxLogBytes: number;
  readonly maxLogTotalBytes: number;
}

export interface TaskStartRequest {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number | null;
  readonly name: string | null;
}

export interface ProcessTaskView {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly pid: number | null;
  readonly status: ProcessTaskStatus;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly stdinClosed: boolean;
  readonly totalOutputBytes: number;
  readonly storedOutputBytes: number;
  readonly discardedOutputBytes: number;
  readonly error: string | null;
}

export type TaskOutputPage = TaskLogPage;

export class TaskCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskCancelledError';
  }
}

interface TaskWaiter {
  (): void;
}

interface Task {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly child: ChildProcess;
  readonly pid: number | null;
  readonly startedAt: number;
  readonly log: TaskLog;
  readonly waiters: Set<TaskWaiter>;
  status: ProcessTaskStatus;
  exitCode: number | null;
  signal: string | null;
  endedAt: number | null;
  stdinClosed: boolean;
  error: string | null;
  stopReason: 'stop' | 'timeout' | 'close' | null;
  timeoutTimer: NodeJS.Timeout | null;
  killTimer: NodeJS.Timeout | null;
}

function commandName(command: string): string {
  const single = command.replace(/\s+/gu, ' ').trim();
  return single.length > 80 ? single.slice(0, 77) + '...' : single;
}

/**
 * Background command tasks owned by one tool registry (therefore one
 * session). Tasks intentionally outlive a model turn. Output is spooled to a
 * per-registry log directory with per-task and session byte caps; after a cap
 * the task keeps running but later bytes are counted and discarded. The only
 * release path is stop(taskId) or the explicit close() interface the service
 * calls on shutdown; no task is killed by an output cap or by a turn ending.
 */
export class ProcessTaskManager {
  readonly #shellPath: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #maxTasks: number;
  readonly #graceMs: number;
  readonly #maxInputBytes: number;
  readonly #maxLogBytes: number;
  readonly #logRoot: string | null;
  readonly #logBudget: { used: number; limit: number };
  readonly #tasks = new Map<string, Task>();
  #logDirectory: string | null = null;
  #closed = false;

  constructor(options: ProcessTaskOptions) {
    this.#shellPath = options.shellPath;
    this.#environment = options.environment;
    this.#maxTasks = options.maxTasks;
    this.#graceMs = options.graceMs;
    this.#maxInputBytes = options.maxInputBytes;
    this.#maxLogBytes = options.maxLogBytes;
    this.#logBudget = { used: 0, limit: options.maxLogTotalBytes };
    this.#logRoot = options.logRoot === null ? null : resolve(options.logRoot);
  }

  get closed(): boolean {
    return this.#closed;
  }

  get logDirectory(): string | null {
    return this.#logDirectory;
  }

  has(taskId: string): boolean {
    return this.#tasks.has(taskId);
  }

  start(request: TaskStartRequest): ProcessTaskView {
    if (this.#closed) throw new Error('Task manager is closed.');
    if ([...this.#tasks.values()].filter(task => task.status === 'running').length >= this.#maxTasks) {
      throw new Error('Too many running tasks (limit ' + this.#maxTasks + '). Stop one first.');
    }
    const id = 'task_' + randomUUID();
    let log: TaskLog;
    try {
      log = new TaskLog(this.#ensureLogDirectory(), id, this.#maxLogBytes, this.#logBudget);
    } catch (error) {
      throw new Error('Cannot create the task log: ' + (error instanceof Error ? error.message : String(error)));
    }
    let child: ChildProcess;
    try {
      child = spawn(this.#shellPath, ['-c', request.command], {
        cwd: request.cwd,
        env: { ...this.#environment },
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      log.remove();
      throw new Error('Failed to start task: ' + (error instanceof Error ? error.message : String(error)));
    }
    const task: Task = {
      id,
      name: request.name ?? commandName(request.command),
      command: request.command,
      cwd: request.cwd,
      child,
      pid: child.pid ?? null,
      startedAt: Date.now(),
      log,
      waiters: new Set(),
      status: 'running',
      exitCode: null,
      signal: null,
      endedAt: null,
      stdinClosed: false,
      error: null,
      stopReason: null,
      timeoutTimer: null,
      killTimer: null,
    };
    this.#tasks.set(task.id, task);

    child.stdout?.on('data', (chunk: Buffer) => task.log.append(chunk));
    child.stderr?.on('data', (chunk: Buffer) => task.log.append(chunk));
    child.stdin?.on('error', () => {
      // EPIPE after the command stopped reading is normal; it must not turn a
      // successful exit into a failed task.
      task.stdinClosed = true;
    });
    child.on('error', error => {
      task.error = 'Spawn failed: ' + error.message;
      task.log.append(Buffer.from('[spawn error] ' + error.message + '\n', 'utf8'));
      this.#finish(task, null, null);
    });
    child.on('close', (code, signal) => {
      this.#finish(task, code, signal);
    });
    if (request.timeoutMs !== null) {
      task.timeoutTimer = setTimeout(() => {
        if (task.status !== 'running' || task.stopReason !== null) return;
        task.stopReason = 'timeout';
        this.#killGroup(task, 'SIGTERM');
        task.killTimer = setTimeout(() => this.#killGroup(task, 'SIGKILL'), this.#graceMs);
        task.killTimer.unref();
      }, request.timeoutMs);
      task.timeoutTimer.unref();
    }
    return this.#view(task);
  }

  read(taskId: string, offset: number, limit: number): TaskOutputPage & { task: ProcessTaskView } {
    const task = this.#require(taskId);
    return { ...task.log.read(offset, limit), task: this.#view(task) };
  }

  async input(taskId: string, text: string, eof: boolean, signal?: AbortSignal): Promise<ProcessTaskView> {
    const task = this.#require(taskId);
    if (task.status !== 'running') throw new Error('Task ' + taskId + ' has already ended (' + task.status + ').');
    if (task.stdinClosed) throw new Error('stdin for task ' + taskId + ' is already closed.');
    if (Buffer.byteLength(text, 'utf8') > this.#maxInputBytes) {
      throw new Error('Input exceeds the ' + this.#maxInputBytes + '-byte limit.');
    }
    if (signal?.aborted) throw new TaskCancelledError('Cancelled before any input was written.');
    const stdin = task.child.stdin;
    if (stdin === null || stdin.destroyed || !stdin.writable) {
      throw new Error('stdin for task ' + taskId + ' is not writable.');
    }
    if (text.length > 0) {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        let settled = false;
        let timer: NodeJS.Timeout | null = null;
        const cleanup = () => {
          if (timer !== null) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (error === undefined) resolvePromise();
          else rejectPromise(error);
        };
        const onAbort = () => {
          finish(new TaskCancelledError('Cancelled while writing to stdin; input may have been partially written.'));
        };
        timer = setTimeout(() => finish(new Error('Timed out writing to task stdin.')), 5000);
        timer.unref();
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        stdin.write(text, error => {
          finish(error === undefined || error === null ? undefined : new Error('Failed to write to task stdin: ' + error.message));
        });
      });
    }
    if (eof) {
      if (signal?.aborted) {
        throw new TaskCancelledError('Cancelled before stdin was closed; stdin remains open.');
      }
      task.stdinClosed = true;
      stdin.end();
    }
    return this.#view(task);
  }

  async wait(taskId: string, timeoutMs: number, signal?: AbortSignal): Promise<ProcessTaskView> {
    const task = this.#require(taskId);
    if (task.status !== 'running') return this.#view(task);
    if (signal?.aborted) return this.#view(task);
    await new Promise<void>(resolvePromise => {
      let done = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer !== null) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        task.waiters.delete(finish);
        resolvePromise();
      };
      const onAbort = () => finish();
      timer = setTimeout(finish, timeoutMs);
      timer.unref();
      task.waiters.add(finish);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    return this.#view(task);
  }

  async stop(taskId: string, signal: 'SIGTERM' | 'SIGINT' | 'SIGKILL' = 'SIGTERM'): Promise<ProcessTaskView> {
    const task = this.#require(taskId);
    if (task.status !== 'running') return this.#view(task);
    if (task.stopReason === null) task.stopReason = 'stop';
    this.#killGroup(task, signal);
    if (signal !== 'SIGKILL') {
      await this.wait(taskId, this.#graceMs);
      if (task.status === 'running') {
        this.#killGroup(task, 'SIGKILL');
        await this.wait(taskId, 2000);
      }
    } else {
      await this.wait(taskId, 2000);
    }
    return this.#view(task);
  }

  list(): ProcessTaskView[] {
    return [...this.#tasks.values()]
      .sort((left, right) => left.startedAt - right.startedAt)
      .map(task => this.#view(task));
  }

  /** Service shutdown interface: terminate every task and remove this session's logs. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const tasks = [...this.#tasks.values()];
    for (const task of tasks) {
      if (task.status !== 'running') continue;
      task.stopReason = 'close';
      this.#killGroup(task, 'SIGTERM');
    }
    await Promise.all(tasks.map(task => (task.status === 'running' ? this.wait(task.id, this.#graceMs) : Promise.resolve())));
    for (const task of tasks) {
      if (task.status !== 'running') continue;
      this.#killGroup(task, 'SIGKILL');
    }
    await Promise.all(tasks.map(task => (task.status === 'running' ? this.wait(task.id, 2000) : Promise.resolve())));
    for (const task of tasks) {
      if (task.timeoutTimer !== null) clearTimeout(task.timeoutTimer);
      if (task.killTimer !== null) clearTimeout(task.killTimer);
      task.log.close();
    }
    this.#tasks.clear();
    if (this.#logDirectory !== null) {
      try {
        rmSync(this.#logDirectory, { recursive: true, force: true });
      } catch {
        // A leftover log directory must not mask shutdown.
      }
      this.#logDirectory = null;
    }
  }

  #ensureLogDirectory(): string {
    if (this.#logDirectory !== null) return this.#logDirectory;
    if (this.#logRoot === null) {
      this.#logDirectory = mkdtempSync(join(tmpdir(), 'helmharness-tasklogs-'));
      return this.#logDirectory;
    }
    mkdirSync(this.#logRoot, { recursive: true, mode: 0o700 });
    const info = lstatSync(this.#logRoot);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error('Task log root must be a real directory: ' + this.#logRoot);
    }
    this.#logDirectory = mkdtempSync(join(this.#logRoot, 'session-'));
    return this.#logDirectory;
  }

  #require(taskId: string): Task {
    const task = this.#tasks.get(taskId);
    if (task === undefined) throw new Error('Unknown task: ' + taskId + '.');
    return task;
  }

  #killGroup(task: Task, signal: NodeJS.Signals): void {
    const pid = task.pid;
    if (pid === null) return;
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        task.child.kill(signal);
      } catch {
        // The process group is already gone.
      }
    }
  }

  #finish(task: Task, code: number | null, signal: string | null): void {
    if (task.status !== 'running') return;
    task.exitCode = code;
    task.signal = signal;
    task.endedAt = Date.now();
    if (task.timeoutTimer !== null) {
      clearTimeout(task.timeoutTimer);
      task.timeoutTimer = null;
    }
    if (task.killTimer !== null) {
      clearTimeout(task.killTimer);
      task.killTimer = null;
    }
    if (task.stopReason === 'timeout') task.status = 'timed-out';
    else if (task.stopReason !== null) task.status = 'stopped';
    else if (task.error !== null) task.status = 'failed';
    else if (code === 0) task.status = 'completed';
    else task.status = 'failed';
    const waiters = [...task.waiters];
    task.waiters.clear();
    for (const waiter of waiters) waiter();
  }

  #view(task: Task): ProcessTaskView {
    const logError = task.log.error;
    return {
      id: task.id,
      name: task.name,
      command: task.command,
      cwd: task.cwd,
      pid: task.pid,
      status: task.status,
      exitCode: task.exitCode,
      signal: task.signal,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      stdinClosed: task.stdinClosed,
      totalOutputBytes: task.log.totalBytes,
      storedOutputBytes: task.log.storedBytes,
      discardedOutputBytes: task.log.discardedBytes,
      error: task.error ?? logError,
    };
  }
}
