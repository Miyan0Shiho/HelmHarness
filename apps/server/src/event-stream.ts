export interface SessionEventRecord {
  readonly seq: number;
  readonly event: { readonly sessionId: string };
}

export class SlowEventConsumerError extends Error {
  constructor() { super('Event consumer is too slow; reconnect using the last event cursor.'); }
}

/** Live delivery is bounded; persisted events remain the recovery source. */
export class EventStreams<T extends SessionEventRecord> {
  readonly #subscribers = new Map<string, Set<(event: T) => void>>();
  readonly #bufferBytes: number;

  constructor({ bufferBytes = 2 * 1024 * 1024 }: { bufferBytes?: number } = {}) {
    if (!Number.isSafeInteger(bufferBytes) || bufferBytes <= 0) throw new Error('Invalid event buffer size.');
    this.#bufferBytes = bufferBytes;
  }

  publish(record: T): void {
    for (const subscriber of this.#subscribers.get(record.event.sessionId) ?? []) subscriber(record);
  }

  async *follow({ sessionId, after, load, signal }: {
    sessionId: string;
    after: number;
    load: (after: number) => Promise<readonly T[]>;
    signal: AbortSignal;
  }): AsyncGenerator<T> {
    if (signal.aborted) return;
    let cursor = after;
    const subscribers = this.#subscribers.get(sessionId) ?? new Set<(event: T) => void>();
    this.#subscribers.set(sessionId, subscribers);
    let cleanup = () => {};
    const queue = new ReadableStream<T>({
      start: controller => {
        let disposed = false;
        const onAbort = () => {
          try { controller.close(); } catch { /* The stream may already have failed. */ }
          cleanup();
        };
        const onEvent = (record: T) => {
          if (record.seq <= cursor) return;
          try {
            const bytes = Buffer.byteLength(JSON.stringify(record));
            if ((controller.desiredSize ?? 0) < bytes) {
              controller.error(new SlowEventConsumerError());
              cleanup();
              return;
            }
            controller.enqueue(record);
          } catch {
            controller.error(new Error('Event delivery failed. Reconnect from the last event cursor.'));
            cleanup();
          }
        };
        cleanup = () => {
          if (disposed) return;
          disposed = true;
          signal.removeEventListener('abort', onAbort);
          subscribers.delete(onEvent);
          if (subscribers.size === 0 && this.#subscribers.get(sessionId) === subscribers) {
            this.#subscribers.delete(sessionId);
          }
        };
        subscribers.add(onEvent);
        signal.addEventListener('abort', onAbort, { once: true });
      },
      cancel: () => { cleanup(); },
    }, {
      highWaterMark: this.#bufferBytes,
      size: record => Buffer.byteLength(JSON.stringify(record)),
    });
    const reader = queue.getReader();
    try {
      // Subscribe before reading storage so appends during replay cannot fall into a gap.
      while (!signal.aborted) {
        const batch = await load(cursor);
        if (batch.length === 0) break;
        for (const record of batch) {
          if (signal.aborted) return;
          if (record.event.sessionId !== sessionId || record.seq <= cursor) {
            throw new Error('Event replay must return ordered events for the requested session.');
          }
          cursor = record.seq;
          yield record;
        }
      }
      while (!signal.aborted) {
        const item = await reader.read();
        if (item.done) return;
        if (item.value.seq <= cursor) continue;
        cursor = item.value.seq;
        yield item.value;
      }
    } finally {
      cleanup();
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
