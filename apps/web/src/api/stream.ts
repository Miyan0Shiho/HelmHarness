import type { StoredRuntimeEvent } from './types.ts';

export interface SessionStreamHandle {
  close(): void;
}

/**
 * Subscribes to /api/sessions/:id/stream using EventSource, advancing the
 * local seq cursor so reconnects resume cleanly without replaying old events.
 */
export function openSessionStream(options: {
  readonly sessionId: string;
  readonly afterSeq: number;
  readonly onRecord: (record: StoredRuntimeEvent) => void;
  readonly onStatus?: (status: 'connecting' | 'connected' | 'reconnecting') => void;
}): SessionStreamHandle {
  let closed = false;
  let cursor = options.afterSeq;
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const connect = () => {
    if (closed) return;
    options.onStatus?.(attempt === 0 ? 'connecting' : 'reconnecting');
    const url = `/api/sessions/${encodeURIComponent(options.sessionId)}/stream?after=${String(cursor)}`;
    const es = new EventSource(url);
    source = es;

    es.onopen = () => {
      if (closed || source !== es) return;
      attempt = 0;
      options.onStatus?.('connected');
    };

    es.addEventListener('record', evt => {
      if (closed || source !== es) return;
      try {
        const record = JSON.parse((evt as MessageEvent<string>).data) as StoredRuntimeEvent;
        if (typeof record.seq === 'number' && record.seq > cursor) {
          cursor = record.seq;
        }
        options.onRecord(record);
      } catch {
        // Ignore malformed frame; authoritative state is resynced on terminal transitions.
      }
    });

    es.onerror = () => {
      if (closed || source !== es) return;
      es.close();
      source = null;
      attempt += 1;
      const delay = Math.min(4000, 350 * Math.pow(1.6, Math.min(attempt, 5)));
      options.onStatus?.('reconnecting');
      timer = setTimeout(connect, delay);
    };
  };

  connect();

  return {
    close() {
      closed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (source !== null) {
        source.close();
        source = null;
      }
    },
  };
}
