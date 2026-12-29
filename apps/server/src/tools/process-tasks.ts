import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, rmdirSync, type BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stripAnsi, TaskLog, type TaskLogPage, type TaskLogTail } from './task-log.ts';
import { assertExecutionBackend, killExecutionGroup, launchExecution, validateTerminalSize, type ExecutionHandle } from '../execution/launcher.ts';
import { windowsPrivateLeaf } from '../private-path.ts';
import { executionEnvironment, snapshotExecutionPolicy, type ExecutionPolicySnapshot } from '../execution/policy.ts';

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
  readonly executionPolicy?: ExecutionPolicySnapshot;
}

export interface TaskStartRequest {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number | null;
  readonly name: string | null;
  readonly pty?: boolean;
  readonly cols?: number;
  readonly rows?: number;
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
  readonly pty: boolean;
  readonly cols: number | null;
  readonly rows: number | null;
}

export type TaskOutputPage = TaskLogPage;
export type TaskOutputTail = TaskLogTail;
export { stripAnsi };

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
  execution: ExecutionHandle | null;
  readonly pty: boolean;
  stdinClosing: boolean;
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
  cols: number | null;
  rows: number | null;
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
  readonly #executionPolicy: ExecutionPolicySnapshot | undefined;
  readonly #tasks = new Map<string, Task>();
  #logDirectory: string | null = null;
  #logIdentity: BigIntStats | null = null;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(options: ProcessTaskOptions) {
    this.#shellPath = options.shellPath;
    this.#environment = executionEnvironment(options.environment, true);
    this.#executionPolicy = options.executionPolicy;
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
    const cols = request.pty === true ? request.cols ?? 80 : null;
    const rows = request.pty === true ? request.rows ?? 24 : null;
    if (cols !== null && rows !== null) validateTerminalSize(cols, rows);
    if (request.pty !== true && (request.cols !== undefined || request.rows !== undefined)) {
      throw new Error('cols and rows require pty: true.');
    }
    const policy = this.#executionPolicy ?? snapshotExecutionPolicy(request.cwd);
    assertExecutionBackend(policy);
    const id = 'task_' + randomUUID();
    let log: TaskLog;
    try {
      log = new TaskLog(this.#ensureLogDirectory(), id, this.#maxLogBytes, this.#logBudget);
    } catch (error) {
      throw new Error('Cannot create the task log: ' + (error instanceof Error ? error.message : String(error)));
    }
    let execution: ExecutionHandle;
    try {
      execution = launchExecution({
        shellPath: this.#shellPath, command: request.command, cwd: request.cwd,
        environment: this.#environment,
        policy,
        pty: request.pty === true,
        ...(cols === null ? {} : { cols }), ...(rows === null ? {} : { rows }),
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
      execution,
      pty: execution.kind === 'pty',
      stdinClosing: false,
      pid: execution.pid,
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
      cols, rows,
    };
    this.#tasks.set(task.id, task);

    if (execution.kind === 'pty') {
      execution.terminal.onData(chunk => task.log.append(Buffer.from(chunk, 'utf8')));
      execution.terminal.onExit(event => {
        this.#finish(task, event.exitCode, event.signal ? String(event.signal) : null);
      });
    } else {
      const child = execution.child;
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
      // A command that exits must not leave detached background children that
      // still hold stdout open (and thereby prevent close from firing).
      child.once('exit', () => this.#killGroup(task, 'SIGKILL'));
      child.on('close', (code, signal) => {
        this.#finish(task, code, signal);
      });
    }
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

  readTail(taskId: string, limit?: number, cleanAnsi = false): TaskOutputTail & { task: ProcessTaskView } {
    const task = this.#require(taskId);
    const tail = task.log.readTail(limit);
    return {
      ...tail,
      text: cleanAnsi ? stripAnsi(tail.text) : tail.text,
      task: this.#view(task),
    };
  }

  async input(taskId: string, text: string, eof: boolean, signal?: AbortSignal): Promise<ProcessTaskView> {
    const task = this.#require(taskId);
    if (this.#closed || task.stopReason !== null) throw new Error('Task is stopping.');
    if (task.status !== 'running' || !task.execution) throw new Error('Task ' + taskId + ' has already ended (' + task.status + ').');
    if (task.stdinClosed || task.stdinClosing) throw new Error('stdin for task ' + taskId + ' is already closed.');
    if (Buffer.byteLength(text, 'utf8') > this.#maxInputBytes) {
      throw new Error('Input exceeds the ' + this.#maxInputBytes + '-byte limit.');
    }
    if (signal?.aborted) throw new TaskCancelledError('Cancelled before any input was written.');
    if (task.execution.kind === 'pty') {
      if (text.length > 0) task.execution.terminal.write(text);
      // A PTY has no half-close. Send terminal EOT to request EOF without
      // closing its master, which would discard output and send SIGHUP.
      if (eof) task.execution.terminal.write('\x04');
      return this.#view(task);
    }
    const stdin = task.execution.child.stdin;
    if (stdin === null || stdin.destroyed || !stdin.writable) {
      throw new Error('stdin for task ' + taskId + ' is not writable.');
    }
    // Reserve EOF before yielding to the write callback. A concurrent input
    // must never be enqueued behind bytes whose caller requested half-close.
    if (eof) task.stdinClosing = true;
    try {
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
    } finally {
      if (eof) task.stdinClosing = false;
    }
    return this.#view(task);
  }

  resize(taskId: string, cols: number, rows: number): ProcessTaskView {
    const task = this.#require(taskId);
    if (task.status !== 'running') throw new Error('Task ' + taskId + ' has already ended (' + task.status + ').');
    if (task.execution?.kind !== 'pty') throw new Error('Task ' + taskId + ' does not have a PTY.');
    validateTerminalSize(cols, rows);
    task.execution.terminal.resize(cols, rows);
    task.cols = cols;
    task.rows = rows;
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
  close(): Promise<void> {
    this.#closing ??= this.#closeAll();
    return this.#closing;
  }

  async #closeAll(): Promise<void> {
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
      try {
        if (this.#logDirectory !== null && this.#ownsLogDirectory(this.#logDirectory)) task.log.remove();
        else task.log.close();
      } catch {
        task.log.close();
      }
    }
    this.#tasks.clear();
    if (this.#logDirectory !== null) {
      try {
        if (this.#ownsLogDirectory(this.#logDirectory)) {
          // Directory identity alone does not authorize deleting unknown
          // files, modified logs or replacements inside that directory.
          rmdirSync(this.#logDirectory);
        }
      } catch {
        // A leftover log directory must not mask shutdown.
      }
      this.#logDirectory = null;
      this.#logIdentity = null;
    }
  }

  #ownsLogDirectory(path: string): boolean {
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return current?.isDirectory() === true && current.dev === this.#logIdentity?.dev && current.ino === this.#logIdentity.ino;
  }

  #ensureLogDirectory(): string {
    if (this.#logDirectory !== null) {
      if (!this.#ownsLogDirectory(this.#logDirectory)) throw new Error('Task log directory changed.');
      return this.#logDirectory;
    }
    if (this.#logRoot !== null) {
      mkdirSync(this.#logRoot, { recursive: true, mode: 0o700 });
      if (!lstatSync(this.#logRoot).isDirectory()) {
        throw new Error('Task log root must be a real directory: ' + this.#logRoot);
      }
    }
    const prefix = this.#logRoot === null ? join(tmpdir(), 'helmharness-tasklogs-') : join(this.#logRoot, 'session-');
    const path = process.platform === 'win32' ? prefix + randomUUID() : mkdtempSync(prefix);
    this.#logIdentity = process.platform === 'win32'
      ? windowsPrivateLeaf(path, 'directory')
      : lstatSync(path, { bigint: true });
    this.#logDirectory = path;
    return path;
  }

  #require(taskId: string): Task {
    const task = this.#tasks.get(taskId);
    if (task === undefined) throw new Error('Unknown task: ' + taskId + '.');
    return task;
  }

  #killGroup(task: Task, signal: NodeJS.Signals): void {
    if (task.execution) killExecutionGroup(task.execution, signal);
  }

  #finish(task: Task, code: number | null, signal: string | null): void {
    if (task.status !== 'running') return;
    this.#killGroup(task, 'SIGKILL');
    task.execution = null;
    task.log.seal();
    task.stdinClosed = true;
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
      pty: task.pty, cols: task.cols, rows: task.rows,
    };
  }
}
