import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, unlinkSync, writeSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';

const { O_RDWR, O_CREAT, O_EXCL, O_NOFOLLOW } = constants;
const TAIL_RING_MAX_BYTES = 128 * 1024;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

export interface TaskLogTail {
  readonly text: string;
  readonly tailStartOffset: number;
  readonly totalBytes: number;
  readonly storedBytes: number;
  readonly discardedBytes: number;
  readonly error: string | null;
}

export interface TaskLogBudget {
  used: number;
  limit: number;
}

export interface TaskLogPage {
  readonly text: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly totalBytes: number;
  readonly storedBytes: number;
  readonly discardedBytes: number;
  readonly beyondStored: boolean;
  readonly error: string | null;
}

function continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** An active reader must not consume half a UTF-8 character at the end of
 * a pipe chunk. The next page can then return that character intact. */
function completeEnd(buffer: Buffer): number {
  let start = buffer.length - 1;
  while (start >= 0 && buffer.length - start <= 3 && continuation(buffer[start]!)) start--;
  if (start < 0) return buffer.length;
  const lead = buffer[start]!;
  const length = lead >= 0xf0 && lead <= 0xf4 ? 4
    : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xc2 && lead <= 0xdf ? 2 : 1;
  return start + length > buffer.length ? start : buffer.length;
}

/** Grow on demand and wrap at the cap. A one-byte-at-a-time producer must
 * not retain 131072 separate Buffer objects or shift the entire list. */
class RollingTail {
  #bytes: Buffer = Buffer.alloc(0);
  #end = 0;
  #length = 0;

  push(chunk: Buffer): void {
    if (chunk.length >= TAIL_RING_MAX_BYTES) {
      this.#bytes = Buffer.from(chunk.subarray(-TAIL_RING_MAX_BYTES));
      this.#end = 0;
      this.#length = TAIL_RING_MAX_BYTES;
      return;
    }
    const needed = Math.min(TAIL_RING_MAX_BYTES, this.#length + chunk.length);
    if (needed > this.#bytes.length) {
      const size = Math.min(TAIL_RING_MAX_BYTES, Math.max(256, needed, this.#bytes.length * 2));
      const next = Buffer.allocUnsafe(size);
      this.#bytes.copy(next, 0, 0, this.#length);
      this.#bytes = next;
      this.#end = this.#length;
    }
    const copied = chunk.copy(this.#bytes, this.#end);
    if (copied < chunk.length) chunk.copy(this.#bytes, 0, copied);
    this.#end = (this.#end + chunk.length) % this.#bytes.length;
    this.#length = needed;
  }

  read(limit: number): Buffer {
    const size = Math.min(limit, this.#length);
    if (!size) return Buffer.alloc(0);
    const start = (this.#end + this.#bytes.length - size) % this.#bytes.length;
    if (start + size <= this.#bytes.length) return this.#bytes.subarray(start, start + size);
    return Buffer.concat([this.#bytes.subarray(start), this.#bytes.subarray(0, this.#end)]);
  }
}

/**
 * Append-only, file-backed task log. New output is stored up to a per-task cap
 * and a shared session budget; after either cap the task keeps running but
 * later bytes are counted and kept only in a bounded in-memory tail. The
 * beginning of the log remains readable from disk.
 */
export class TaskLog {
  readonly #path: string;
  readonly #maxBytes: number;
  readonly #budget: TaskLogBudget;
  #descriptor: number | null;
  #stored = 0;
  #total = 0;
  #discarded = 0;
  #error: string | null = null;
  #identity: BigIntStats;
  #sealed = false;
  #tail: RollingTail | undefined = new RollingTail();

  constructor(directory: string, taskId: string, maxBytes: number, budget: TaskLogBudget) {
    this.#path = join(directory, taskId + '.log');
    this.#maxBytes = maxBytes;
    this.#budget = budget;
    const fd = openSync(this.#path, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try {
      this.#identity = fstatSync(fd, { bigint: true });
      this.#descriptor = fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  get path(): string {
    return this.#path;
  }

  get storedBytes(): number {
    return this.#stored;
  }

  get totalBytes(): number {
    return this.#total;
  }

  get discardedBytes(): number {
    return this.#discarded;
  }

  get error(): string | null {
    return this.#error;
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.#total += chunk.length;
    this.#tail?.push(chunk);
    if (this.#descriptor === null || this.#error !== null) {
      this.#discarded += chunk.length;
      return;
    }
    const taskRoom = this.#maxBytes - this.#stored;
    const sessionRoom = this.#budget.limit - this.#budget.used;
    const room = Math.max(0, Math.min(taskRoom, sessionRoom));
    if (room === 0) {
      this.#discarded += chunk.length;
      return;
    }
    const take = Math.min(room, chunk.length);
    let written = 0;
    try {
      while (written < take) {
        const count = writeSync(this.#descriptor, chunk, written, take - written);
        if (count <= 0) throw new Error('write returned no progress');
        written += count;
        this.#stored += count;
        this.#budget.used += count;
      }
    } catch {
      this.#error = 'Task log write failed.';
      this.#release();
    } finally {
      this.#discarded += chunk.length - written;
    }
  }

  #owns(file: BigIntStats): boolean {
    return file.isFile() && file.nlink === 1n && file.ino === this.#identity.ino && file.dev === this.#identity.dev;
  }

  #unchanged(file: BigIntStats): boolean {
    return this.#owns(file) && file.size === BigInt(this.#stored) &&
      file.mtimeNs === this.#identity.mtimeNs && file.ctimeNs === this.#identity.ctimeNs;
  }

  #range(start: number, length: number): Buffer {
    if (length <= 0 || this.#error !== null) return Buffer.alloc(0);
    let temporary: number | undefined;
    try {
      let fd = this.#descriptor;
      if (fd === null) {
        if (!this.#sealed) return Buffer.alloc(0);
        if (!this.#unchanged(lstatSync(this.#path, { bigint: true }))) throw new Error();
        temporary = openSync(this.#path, constants.O_RDONLY | O_NOFOLLOW | constants.O_NONBLOCK);
        fd = temporary;
        if (!this.#unchanged(fstatSync(fd, { bigint: true }))) throw new Error();
      }
      const bytes = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < bytes.length) {
        const count = readSync(fd, bytes, filled, bytes.length - filled, start + filled);
        if (count <= 0) throw new Error();
        filled += count;
      }
      if (temporary !== undefined && !this.#unchanged(fstatSync(fd, { bigint: true }))) throw new Error();
      return bytes;
    } catch {
      this.#error = 'Task log changed or could not be read.';
      return Buffer.alloc(0);
    } finally {
      if (temporary !== undefined) closeSync(temporary);
    }
  }

  read(offset: number, limit: number): TaskLogPage {
    const requested = Math.max(0, offset);
    const stored = this.#stored;
    const start = Math.min(requested, stored);
    const beyondStored = requested > stored;
    if (start >= stored) {
      return {
        text: '',
        offset: start,
        nextOffset: start,
        totalBytes: this.#total,
        storedBytes: stored,
        discardedBytes: this.#discarded,
        beyondStored,
        error: this.#error,
      };
    }
    const buffer = this.#range(start, Math.min(limit + 8, stored - start));
    const atEnd = start + buffer.length === stored;
    const filled = atEnd && (!this.#sealed || this.#discarded > 0) ? completeEnd(buffer) : buffer.length;
    let from = 0;
    while (from < filled && continuation(buffer[from] ?? 0)) from += 1;
    let to = Math.min(filled, from + limit);
    while (to > from && to < filled && continuation(buffer[to] ?? 0)) to -= 1;
    // A byte budget smaller than one character must not produce an empty
    // page with the same cursor forever. Return one complete UTF-8 character.
    if (to === from && from < filled) {
      to = from + 1;
      while (to < Math.min(filled, from + 4) && continuation(buffer[to] ?? 0)) to += 1;
    }
    return {
      text: buffer.subarray(from, to).toString('utf8'),
      offset: start,
      nextOffset: start + (this.#discarded > 0 && to === filled ? buffer.length : to),
      totalBytes: this.#total,
      storedBytes: stored,
      discardedBytes: this.#discarded,
      beyondStored,
      error: this.#error,
    };
  }

  readTail(limit = TAIL_RING_MAX_BYTES): TaskLogTail {
    const cap = Math.max(1, Math.min(limit, TAIL_RING_MAX_BYTES));
    const size = Math.min(cap, this.#stored);
    const bytes = this.#tail?.read(cap) ?? this.#range(this.#stored - size, size);
    let from = 0;
    while (from < bytes.length && continuation(bytes[from]!)) from++;
    const slice = bytes.subarray(from, this.#sealed ? bytes.length : completeEnd(bytes));
    return {
      text: slice.toString('utf8'),
      tailStartOffset: this.#total - bytes.length + from,
      totalBytes: this.#total,
      storedBytes: this.#stored,
      discardedBytes: this.#discarded,
      error: this.#error,
    };
  }

  /** Finished tasks keep their history without holding one descriptor per
   * task. A complete disk log can also release its in-memory tail. Reopen
   * only the recorded file, rejecting a stale name or changed contents. */
  seal(): void {
    if (this.#descriptor === null) return;
    this.#release();
    try {
      const actual = lstatSync(this.#path, { bigint: true });
      if (!this.#owns(actual) || actual.size !== BigInt(this.#stored)) throw new Error();
      this.#identity = actual;
      this.#sealed = true;
      if (this.#discarded === 0) this.#tail = undefined;
    } catch {
      this.#error = 'Task log changed or could not be sealed.';
    }
  }

  close(): void {
    this.#release();
    this.#sealed = false;
    this.#tail = undefined;
  }

  #release(): void {
    if (this.#descriptor === null) return;
    try {
      closeSync(this.#descriptor);
    } catch {
      // Preserve the log error or shutdown path.
    }
    this.#descriptor = null;
  }

  remove(): void {
    this.seal();
    try {
      if (this.#sealed && this.#unchanged(lstatSync(this.#path, { bigint: true }))) unlinkSync(this.#path);
    } catch {
      // The file may already be gone.
    } finally {
      this.close();
    }
  }
}
