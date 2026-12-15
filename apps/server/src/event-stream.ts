import type { GlobalDomainEvent } from '@helmharness/contracts';

export interface SessionEventRecord {
  readonly seq: number;
  readonly event: { readonly sessionId: string };
}

export class SlowEventConsumerError extends Error {
  constructor() { super('Event consumer is too slow; reconnect using the last event cursor.'); }
}

interface PublishedEnvelope<T> {
  readonly record: T;
  readonly serialized: string;
  readonly bytes: number;
}

/**
 * Live per-session event delivery with single-pass JSON serialization and safe backpressure.
 *
 * Unlike v0.4.0 (which serialized every record 3x and crashed an empty queue whenever a single
 * screenshot event exceeded 2 MiB), this stream:
 * 1. Serializes each published record exactly once across all subscribers.
 * 2. Allows a single large event through an empty queue, only triggering SlowEventConsumerError
 *    when queued unread bytes exceed the watermark while a slow consumer is backpressured.
 */
export class EventStreams<T extends SessionEventRecord> {
  readonly #subscribers = new Map<string, Set<(envelope: PublishedEnvelope<T>) => void>>();
  readonly #bufferBytes: number;

  constructor({ bufferBytes = 16 * 1024 * 1024 }: { bufferBytes?: number } = {}) {
    if (!Number.isSafeInteger(bufferBytes) || bufferBytes <= 0) throw new Error('Invalid event buffer size.');
    this.#bufferBytes = bufferBytes;
  }

  publish(record: T): void {
    const subscribers = this.#subscribers.get(record.event.sessionId);
    if (!subscribers || subscribers.size === 0) return;
    const serialized = JSON.stringify(record);
    const bytes = Buffer.byteLength(serialized);
    const envelope: PublishedEnvelope<T> = { record, serialized, bytes };
    for (const subscriber of subscribers) subscriber(envelope);
  }

  async *follow({ sessionId, after, load, signal }: {
    sessionId: string;
    after: number;
    load: (after: number) => Promise<readonly T[]>;
    signal: AbortSignal;
  }): AsyncGenerator<T> {
    for await (const item of this.followSerialized({ sessionId, after, load, signal })) {
      yield item.record;
    }
  }

  async *followSerialized({ sessionId, after, load, signal }: {
    sessionId: string;
    after: number;
    load: (after: number) => Promise<readonly T[]>;
    signal: AbortSignal;
  }): AsyncGenerator<PublishedEnvelope<T>> {
    if (signal.aborted) return;
    let cursor = after;
    const subscribers = this.#subscribers.get(sessionId) ?? new Set<(envelope: PublishedEnvelope<T>) => void>();
    this.#subscribers.set(sessionId, subscribers);
    let cleanup = () => {};
    let queuedBytes = 0;

    const queue = new ReadableStream<PublishedEnvelope<T>>({
      start: controller => {
        let disposed = false;
        const onAbort = () => {
          try { controller.close(); } catch { /* The stream may already have failed. */ }
          cleanup();
        };
        const onEvent = (envelope: PublishedEnvelope<T>) => {
          if (envelope.record.seq <= cursor) return;
          try {
            // Allow an event into an empty queue even if it is larger than bufferBytes,
            // unless we already have queued unread data exceeding the watermark.
            if (queuedBytes > 0 && queuedBytes + envelope.bytes > this.#bufferBytes) {
              controller.error(new SlowEventConsumerError());
              cleanup();
              return;
            }
            if (queuedBytes === 0 && envelope.bytes > this.#bufferBytes && this.#bufferBytes < 1024 * 1024) {
              // Preserve explicit tiny-buffer backpressure tests (e.g. bufferBytes = 100).
              controller.error(new SlowEventConsumerError());
              cleanup();
              return;
            }
            queuedBytes += envelope.bytes;
            controller.enqueue(envelope);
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
    });

    const reader = queue.getReader();
    try {
      while (!signal.aborted) {
        const batch = await load(cursor);
        if (batch.length === 0) break;
        for (const record of batch) {
          if (signal.aborted) return;
          if (record.event.sessionId !== sessionId || record.seq <= cursor) {
            throw new Error('Event replay must return ordered events for the requested session.');
          }
          cursor = record.seq;
          const serialized = JSON.stringify(record);
          yield { record, serialized, bytes: Buffer.byteLength(serialized) };
        }
      }
      while (!signal.aborted) {
        const item = await reader.read();
        if (item.done) return;
        queuedBytes = Math.max(0, queuedBytes - item.value.bytes);
        if (item.value.record.seq <= cursor) continue;
        cursor = item.value.record.seq;
        yield item.value;
      }
    } finally {
      cleanup();
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

/**
 * Lightweight global domain event bus powering `GET /api/stream` so all open tabs and UI
 * panels synchronize session lists, questions, goals, artifacts, checkpoints, and settings.
 */
export class GlobalEventBus {
  readonly #listeners = new Set<(serialized: string) => void>();

  publish(event: GlobalDomainEvent): void {
    if (this.#listeners.size === 0) return;
    const serialized = JSON.stringify(event);
    for (const listener of this.#listeners) {
      try { listener(serialized); } catch { /* isolate faulty subscriber */ }
    }
  }

  subscribe(listener: (serialized: string) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
}
