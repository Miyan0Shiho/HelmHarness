import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export type ProcessTaskStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'timed-out';

export interface ProcessTaskOptions {
  readonly shellPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly maxOutputBytes: number;
  readonly maxTasks: number;
  readonly graceMs: number;
  readonly maxInputBytes: number;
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
  readonly droppedOutputBytes: number;
  readonly error: string | null;
}

export interface TaskOutputPage {
  readonly text: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly totalBytes: number;
  readonly earliestOffset: number;
  readonly droppedBefore: boolean;
}

interface TaskWaiter {
  (): void;
}

class OutputBuffer {
  readonly #cap: number;
  #chunks: Buffer[] = [];
  #size = 0;
  #start = 0;
  #total = 0;

  constructor(cap: number) {
    this.#cap = cap;
  }

  get totalBytes(): number {
    return this.#total;
  }

  get earliestOffset(): number {
    return this.#start;
  }

  get droppedBytes(): number {
    return this.#total - this.#size;
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.#total += chunk.length;
    this.#chunks.push(chunk);
    this.#size += chunk.length;
    let excess = this.#size - this.#cap;
    while (excess > 0 && this.#chunks.length > 0) {
      const first = this.#chunks[0] as Buffer;
      if (first.length <= excess) {
        this.#chunks.shift();
        this.#size -= first.length;
        this.#start += first.length;
        excess -= first.length;
      } else {
        this.#chunks[0] = first.subarray(excess);
        this.#size -= excess;
        this.#start += excess;
        excess = 0;
      }
    }
  }

  read(offset: number, limit: number): TaskOutputPage {
    const all = Buffer.concat(this.#chunks, this.#size);
    const requested = offset < this.#start ? this.#start : offset;
    const clamped = requested > this.#total ? this.#total : requested;
    const relativeStart = clamped - this.#start;
    let start = relativeStart;
    while (start < all.length && ((all[start] ?? 0) & 0xc0) === 0x80) start += 1;
    let end = Math.min(all.length, start + limit);
    while (end > start && end < all.length && ((all[end] ?? 0) & 0xc0) === 0x80) end -= 1;
    return {
      text: all.subarray(start, end).toString('utf8'),
      offset: clamped,
      nextOffset: this.#start + end,
      totalBytes: this.#total,
      earliestOffset: this.#start,
      droppedBefore: offset < this.#start,
    };
  }
}

interface Task {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly child: ChildProcess;
  readonly pid: number | null;
  readonly startedAt: number;
  readonly output: OutputBuffer;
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
 * session). Tasks intentionally outlive a model turn. The only release path
 * is stop(taskId) or the explicit close() interface the service calls on
 * shutdown; no task is killed by an output cap or by a turn ending.
 */
export class ProcessTaskManager {
  readonly #shellPath: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #maxOutputBytes: number;
  readonly #maxTasks: number;
  readonly #graceMs: number;
  readonly #maxInputBytes: number;
  readonly #tasks = new Map<string, Task>();
  #closed = false;

  constructor(options: ProcessTaskOptions) {
    this.#shellPath = options.shellPath;
    this.#environment = options.environment;
    this.#maxOutputBytes = options.maxOutputBytes;
    this.#maxTasks = options.maxTasks;
    this.#graceMs = options.graceMs;
    this.#maxInputBytes = options.maxInputBytes;
  }

  get closed(): boolean {
    return this.#closed;
  }

  has(taskId: string): boolean {
    return this.#tasks.has(taskId);
  }

  start(request: TaskStartRequest): ProcessTaskView {
    if (this.#closed) throw new Error('Task manager is closed.');
    if ([...this.#tasks.values()].filter(task => task.status === 'running').length >= this.#maxTasks) {
      throw new Error('Too many running tasks (limit ' + this.#maxTasks + '). Stop one first.');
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
      throw new Error('Failed to start task: ' + (error instanceof Error ? error.message : String(error)));
    }
    const task: Task = {
      id: 'task_' + randomUUID(),
      name: request.name ?? commandName(request.command),
      command: request.command,
      cwd: request.cwd,
      child,
      pid: child.pid ?? null,
      startedAt: Date.now(),
      output: new OutputBuffer(this.#maxOutputBytes),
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

    child.stdout?.on('data', (chunk: Buffer) => task.output.append(chunk));
    child.stderr?.on('data', (chunk: Buffer) => task.output.append(chunk));
    child.stdin?.on('error', () => {
      // EPIPE after the command stopped reading is normal; it must not turn a
      // successful exit into a failed task.
      task.stdinClosed = true;
    });
    child.on('error', error => {
      task.error = 'Spawn failed: ' + error.message;
      task.output.append(Buffer.from('[spawn error] ' + error.message + '\n', 'utf8'));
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
    return { ...task.output.read(offset, limit), task: this.#view(task) };
  }

  async input(taskId: string, text: string, eof: boolean): Promise<ProcessTaskView> {
    const task = this.#require(taskId);
    if (task.status !== 'running') throw new Error('Task ' + taskId + ' has already ended (' + task.status + ').');
    if (task.stdinClosed) throw new Error('stdin for task ' + taskId + ' is already closed.');
    if (Buffer.byteLength(text, 'utf8') > this.#maxInputBytes) {
      throw new Error('Input exceeds the ' + this.#maxInputBytes + '-byte limit.');
    }
    const stdin = task.child.stdin;
    if (stdin === null || stdin.destroyed || !stdin.writable) {
      throw new Error('stdin for task ' + taskId + ' is not writable.');
    }
    if (text.length > 0) {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          rejectPromise(new Error('Timed out writing to task stdin.'));
        }, 5000);
        timer.unref();
        stdin.write(text, error => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) rejectPromise(new Error('Failed to write to task stdin: ' + error.message));
          else resolvePromise();
        });
      });
    }
    if (eof) {
      task.stdinClosed = true;
      stdin.end();
    }
    return this.#view(task);
  }

  async wait(taskId: string, timeoutMs: number): Promise<ProcessTaskView> {
    const task = this.#require(taskId);
    if (task.status !== 'running') return this.#view(task);
    await new Promise<void>(resolvePromise => {
      let done = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer !== null) clearTimeout(timer);
        task.waiters.delete(finish);
        resolvePromise();
      };
      timer = setTimeout(finish, timeoutMs);
      timer.unref();
      task.waiters.add(finish);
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

  /** Service shutdown interface: terminate every task and wait for process groups. */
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
    }
    this.#tasks.clear();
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
      totalOutputBytes: task.output.totalBytes,
      droppedOutputBytes: task.output.droppedBytes,
      error: task.error,
    };
  }
}
