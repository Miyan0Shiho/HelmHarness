import type { GlobalDomainEvent, StoredRuntimeEvent } from './types.ts';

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
  readonly onReconnected?: () => void;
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
      const wasReconnect = attempt > 0;
      attempt = 0;
      options.onStatus?.('connected');
      if (wasReconnect) options.onReconnected?.();
    };

    const reconnect = () => {
      if (closed || source !== es) return;
      es.close();
      source = null;
      attempt += 1;
      const delay = Math.min(4000, 350 * Math.pow(1.6, Math.min(attempt, 5)));
      options.onStatus?.('reconnecting');
      timer = setTimeout(connect, delay);
    };

    es.onerror = reconnect;
    es.addEventListener('record', evt => {
      if (closed || source !== es) return;
      try {
        const record = JSON.parse((evt as MessageEvent<string>).data) as StoredRuntimeEvent;
        if (!Number.isSafeInteger(record.seq) || record.seq < 1
          || record.event?.sessionId !== options.sessionId || typeof record.event.type !== 'string') {
          reconnect();
          return;
        }
        if (record.seq <= cursor) return;
        // The server assigns contiguous, per-session sequence numbers. A bad
        // frame or a gap must not move the reconnect cursor past a lost record.
        if (record.seq !== cursor + 1) {
          reconnect();
          return;
        }
        options.onRecord(record);
        cursor = record.seq;
      } catch {
        reconnect();
      }
    });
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

/**
 * Subscribes to the global domain event channel `/api/stream` so multi-tab
 * session lists, questions, goals, files, checkpoints, and permissions sync in real time.
 */
export function openGlobalStream(options: {
  readonly onEvent: (event: GlobalDomainEvent) => void;
  readonly onReconnected?: () => void;
}): SessionStreamHandle {
  let closed = false;
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const connect = () => {
    if (closed) return;
    const es = new EventSource('/api/stream');
    source = es;

    es.onopen = () => {
      if (closed || source !== es) return;
      const wasReconnect = attempt > 0;
      attempt = 0;
      if (wasReconnect) options.onReconnected?.();
    };

    es.addEventListener('domain', evt => {
      if (closed || source !== es) return;
      try {
        const parsed = JSON.parse((evt as MessageEvent<string>).data) as GlobalDomainEvent;
        options.onEvent(parsed);
      } catch {
        // Ignore malformed frame.
      }
    });

    es.onerror = () => {
      if (closed || source !== es) return;
      es.close();
      source = null;
      attempt += 1;
      const delay = Math.min(5000, 500 * Math.pow(1.6, Math.min(attempt, 5)));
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
