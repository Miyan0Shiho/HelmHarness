import { closeSync, constants, openSync, readSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const { O_RDWR, O_CREAT, O_EXCL, O_NOFOLLOW } = constants;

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

/**
 * Append-only, file-backed task log. New output is stored up to a per-task cap
 * and a shared session budget; after either cap the task keeps running but
 * later bytes are only counted, never stored. The beginning of the log stays
 * readable, unlike the previous in-memory ring.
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

  constructor(directory: string, taskId: string, maxBytes: number, budget: TaskLogBudget) {
    this.#path = join(directory, taskId + '.log');
    this.#maxBytes = maxBytes;
    this.#budget = budget;
    this.#descriptor = openSync(this.#path, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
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
    try {
      let written = 0;
      while (written < take) {
        const count = writeSync(this.#descriptor, chunk, written, take - written);
        if (count <= 0) throw new Error('write returned no progress');
        written += count;
      }
      this.#stored += written;
      this.#budget.used += written;
      this.#discarded += chunk.length - written;
    } catch (error) {
      this.#error = 'Task log write failed: ' + (error instanceof Error ? error.message : String(error));
      this.#discarded += chunk.length;
      this.close();
    }
  }

  read(offset: number, limit: number): TaskLogPage {
    const requested = Math.max(0, offset);
    const stored = this.#stored;
    const start = Math.min(requested, stored);
    const beyondStored = requested > stored;
    if (this.#descriptor === null || start >= stored) {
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
    const available = stored - start;
    const buffer = Buffer.alloc(Math.min(limit + 8, available));
    let filled = 0;
    while (filled < buffer.length) {
      const count = readSync(this.#descriptor, buffer, filled, buffer.length - filled, start + filled);
      if (count <= 0) break;
      filled += count;
    }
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
      nextOffset: start + to,
      totalBytes: this.#total,
      storedBytes: stored,
      discardedBytes: this.#discarded,
      beyondStored,
      error: this.#error,
    };
  }

  close(): void {
    if (this.#descriptor === null) return;
    try {
      closeSync(this.#descriptor);
    } catch {
      // Preserve the log error or shutdown path.
    }
    this.#descriptor = null;
  }

  remove(): void {
    this.close();
    try {
      unlinkSync(this.#path);
    } catch {
      // The file may already be gone.
    }
  }
}
