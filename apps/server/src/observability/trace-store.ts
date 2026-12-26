import { randomBytes, randomUUID } from 'node:crypto';
import type {
  TraceBundle, TraceEvidence, TraceFields, TraceGap, TraceKind, TraceMode, TraceOverview, TracePage, TraceQuery, TraceRow,
} from '@helmharness/contracts';
import type { DiagnosticPort, TraceFieldsFactory, TraceScope } from '@helmharness/runtime';
import { cleanGrant, checkFields, encoderFor, fingerprint, publicId, scopeKey, type TraceReviewGrant } from './trace-policy.ts';
import { day, enforceCapacity, expire, openTraceDatabase, prepareWrites, type TraceDatabase, type TraceRetention } from './trace-database.ts';
import { MessageMemo } from './trace-messages.ts';
import { maxRowBytes, packRow } from './trace-compression.ts';
import { priceSnapshot } from './trace-price.ts';
import { meterPayload } from './trace-meter.ts';
import { attribution, bundle, overview, page } from './trace-reader.ts';

export interface TraceOptions {
  readonly enabled?: boolean;
  readonly review?: TraceReviewGrant;
  readonly retention?: Partial<TraceRetention>;
  readonly now?: () => number;
}

interface Change {
  readonly row: Omit<TraceRow, 'traceSeq'>;
  readonly payload: string;
  readonly packed: Buffer | null;
  readonly expanded: number;
  readonly bytes: number;
  readonly meter: string | null;
  readonly refs: string | null;
  readonly evidence: Map<string, TraceEvidence>;
  readonly capped: boolean;
}

const MiB = 1024 * 1024;
const defaultRetention = { perSession: 64 * MiB, total: 1024 * MiB, metadataDays: 30, detailDays: 7 } as const;
const maxExportBytes = 72 * MiB;
const boundaries = new Set<TraceKind>([
  'model.requested', 'transport.dispatched', 'transport.forwarded', 'transport.blocked', 'transport.headers', 'transport.failure',
  'provider.progress', 'usage.observed', 'provider.finished', 'tool.executing', 'tool.returned',
  'tool.effect', 'hook.started', 'session.opened', 'session.forked', 'memory.updated', 'capture.gap',
]);

function limits(input: Partial<TraceRetention> | undefined): TraceRetention {
  const limit = (n: number | undefined, otherwise: number) => n !== undefined && Number.isSafeInteger(n) && n > 0 ? n : otherwise;
  const metadataDays = limit(input?.metadataDays, defaultRetention.metadataDays);
  return {
    perSession: limit(input?.perSession, defaultRetention.perSession),
    total: limit(input?.total, defaultRetention.total),
    metadataDays, detailDays: Math.min(metadataDays, limit(input?.detailDays, defaultRetention.detailDays)),
  };
}

function shrink(kind: TraceKind, fields: TraceFields): TraceFields {
  // Keep metering when a manifest is too large. Never slice JSON or a raw tool argument.
  const kept: Record<string, TraceFields[string]> = { manifestOmitted: true };
  for (const name of ['model', 'segment', 'reserve', 'bytes', 'retryOf', 'retryOfIndex', 'dispatchIndex',
    'dispatches', 'blocks', 'lastBlocked', 'status', 'issue', 'usageState', 'usage', 'finish', 'errorCode', 'validTerminal', 'elapsedMs',
    'price', 'route', 'dispatchedAt', 'type', 'tool', 'call', 'error', 'outcome', 'stage', 'decision', 'replaced', 'terminal']) {
    if (fields[name] !== undefined) kept[name] = fields[name];
  }
  if (kind === 'model.requested' && Array.isArray(fields['messages'])) kept.messageCount = fields['messages'].length;
  return kept;
}

/** One short transaction per boundary or small batch. No IO in the primary
 * Store transaction, no retries of application work, no per-token writes. */
export class TraceStore implements DiagnosticPort {
  readonly #owner = randomUUID();
  readonly #enabled: boolean;
  readonly #now: () => number;
  readonly #retention: TraceRetention;
  readonly #review: TraceReviewGrant | undefined;
  readonly #pending: Change[] = [];
  readonly #lost = new Map<string, number>();
  readonly #touched = new Set<string>();
  readonly #deleted = new Set<string>();
  readonly #steps = new Map<string, Map<string, number | null>>();
  #db: TraceDatabase | undefined;
  #commit: ((batch: readonly Change[]) => Set<string>) | undefined;
  #key = Buffer.from(randomBytes(32));
  // Cache one scope derivation, never message text.
  #scope: { sessionId: string; id: string; key: Buffer; memo: MessageMemo } | undefined;
  #closed = false;
  #fault: TraceGap | undefined;
  #nextExpiry = 0;
  #bytes = 0;

  constructor(dataDir: string, options: TraceOptions = {}) {
    this.#enabled = options.enabled !== false;
    this.#now = options.now ?? Date.now;
    this.#retention = limits(options.retention);
    try {
      this.#review = cleanGrant(options.review, this.#now(), this.#retention.detailDays * day);
      this.#db = openTraceDatabase(dataDir, !this.#enabled);
      if (this.#db) {
        const identity = this.#db.prepare<[], { secret: Buffer }>('SELECT secret FROM identity WHERE id=1').get();
        if (!identity || identity.secret.length !== 32) throw new Error('Invalid diagnostic identity');
        this.#key = Buffer.from(identity.secret);
        this.#expire(true);
        if (this.#enabled) this.#commit = this.#prepareCommit(this.#db);
      }
    } catch (error) {
      this.#fault = error instanceof Error && error.message === 'Unsupported diagnostic schema' ? 'unsupported' : 'unavailable';
      try { this.#db?.close(); } catch { /* optional database */ }
      this.#db = undefined;
    }
  }

  get port(): DiagnosticPort | undefined { return this.#enabled && this.#db && !this.#closed ? this : undefined; }
  #identity(sessionId: string) {
    if (this.#scope?.sessionId !== sessionId) this.#scope = {
      sessionId, id: fingerprint(this.#key, 'trace-id\0' + sessionId), key: scopeKey(this.#key, sessionId), memo: new MessageMemo(),
    };
    return this.#scope;
  }
  traceId(sessionId: string): string { return this.#identity(sessionId).id; }
  #grant(sessionId: string, at: number) {
    return this.#review?.sessionId === sessionId && at < this.#review.expiresAt ? this.#review : undefined;
  }
  #drop(trace: string) {
    this.#lost.set(trace, (this.#lost.get(trace) ?? 0) + 1);
  }
  #expire(force = false): void {
    const now = this.#now();
    if (!this.#db || (!force && now < this.#nextExpiry)) return;
    this.#db.transaction(() => expire(this.#db!, now, this.#retention))();
    this.#nextExpiry = now + 60_000;
  }

  // Host callbacks (permissions, checkpoints, async hooks) carry a call
  // identity, not the loop counter. Never attribute by clock or "last step".
  #linkedStep(trace: string, runId: string | null, supplied: number | null, data: TraceFields) {
    if (!runId || (typeof data['call'] !== 'string' && typeof data['approval'] !== 'string')) return { step: supplied };
    const key = trace + '/' + runId;
    const refs = [data['call'], data['approval']].map((v, i) =>
      typeof v === 'string' && /^h_[a-f0-9]{32}$/.test(v) ? i + '/' + v : '');
    const known = this.#steps.get(key);
    if (supplied !== null && refs.some(Boolean)) {
      const map = known ?? new Map<string, number | null>();
      for (const ref of refs) {
        if (!ref) continue;
        if (map.has(ref) && map.get(ref) !== supplied) map.set(ref, null);
        else if (map.size < 4096) map.set(ref, supplied);
      }
      this.#steps.set(key, map);
      if (this.#steps.size > 128) this.#steps.delete(this.#steps.keys().next().value!);
    }
    if (supplied === null && known) {
      const steps = refs.map(ref => known.get(ref));
      const index = steps.findIndex(s => s != null);
      if (index >= 0 && steps.every(s => s == null || s === steps[index])) {
        return { step: steps[index]!, stepSource: index ? 'approval_link' as const : 'call_link' as const };
      }
    }
    return { step: supplied };
  }

  record(scope: TraceScope, kind: TraceKind, fields: TraceFieldsFactory): void {
    if (!this.port) return;
    const { id: traceId, key, memo } = this.#identity(scope.sessionId);
    if (this.#deleted.has(traceId)) {
      if (kind !== 'session.opened') return;
      this.#deleted.delete(traceId);
    }
    let stage = 'encode';
    try {
      const recordedAt = this.#now();
      const grant = this.#grant(scope.sessionId, recordedAt);
      const evidence = new Map<string, TraceEvidence>();
      const versions = new Set<string>();
      const encoder = encoderFor(key, grant, evidence);
      const reuse = !grant && (kind === 'model.requested' || kind === 'transport.dispatched' || kind === 'transport.forwarded');
      const input = fields(reuse ? memo.attach(encoder, key, kind, scope.dispatchId) : encoder);
      const data = kind === 'provider.finished' ? { ...input, price: priceSnapshot(input) } : input;
      stage = 'policy';
      checkFields(data, versions, 0, reuse ? memo.checked : undefined);
      stage = 'serialize';
      const runId = publicId(key, scope.runId);
      const row = {
        schemaVersion: 1 as const, traceId, eventId: randomUUID(), processInstanceId: this.#owner, recordedAt,
        captureMode: grant ? 'review' as const : 'metadata' as const, kind,
        runId, ...this.#linkedStep(traceId, runId, scope.step ?? null, data), purpose: scope.purpose ?? null,
        compactionId: publicId(key, scope.compactionId), modelCallId: publicId(key, scope.modelCallId),
        attemptId: publicId(key, scope.attemptId), dispatchId: publicId(key, scope.dispatchId),
        journalSeq: scope.journalSeq ?? null, fields: data,
      };
      let payload = (reuse ? memo.serialize(row) : undefined) ?? JSON.stringify(row);
      let bytes = Buffer.byteLength(payload);
      const capped = bytes > maxRowBytes;
      if (capped) {
        row.fields = shrink(kind, data);
        payload = JSON.stringify(row);
        bytes = Buffer.byteLength(payload);
        versions.clear();
        evidence.clear();
      }
      if (bytes > maxRowBytes) throw new Error('Diagnostic row too large');
      const meter = meterPayload(kind, row.fields);
      this.#pending.push({
        row, expanded: bytes, ...packRow(kind, row.step, payload, bytes), evidence, capped, meter: meter ? JSON.stringify(meter) : null,
        refs: versions.size ? JSON.stringify([...versions]) : null,
      });
      this.#bytes += bytes;
      if (!this.#touched.has(traceId) || this.#pending.length >= 16 || this.#bytes >= 128 * 1024 ||
        boundaries.has(kind) || kind === 'control.changed' && (
          data['control'] === 'question' || data['control'] === 'goal' ||
          data['control'] === 'goal_driver' || data['control'] === 'goal_tool'
        ) || kind === 'journal.link' && (data['type'] === 'run.status' ||
          /^(?:approval|steering|compaction)\./u.test(String(data['type'])))) this.#flush();
    } catch {
      // Preserve the failed boundary and its identity. Never serialize the
      // rejected payload, the key that failed policy or error text.
      if (kind === 'capture.gap') this.#drop(traceId);
      else this.record(scope, 'capture.gap', () => ({ lostKind: kind, stage }));
    }
  }

  // The prepared statements and the transaction wrapper belong to this
  // connection. Only clear losses after this batch commits successfully.
  #prepareCommit(db: TraceDatabase) {
    const writes = prepareWrites(db);
    return db.transaction((batch: readonly Change[]) => {
      const touched = new Set<string>();
      for (const item of batch) {
        const { row } = item;
        const trace = row.traceId;
        if (!touched.has(trace)) {
          const dropped = this.#lost.get(trace) ?? 0;
          writes.touch.run(
            trace, this.#owner, Number(row.kind === 'session.forked'),
            Number(!['session.opened', 'session.forked'].includes(row.kind) && row.purpose !== 'memory'), dropped,
          );
          touched.add(trace);
        }
        const result = writes.append.run(trace, row.eventId, row.runId, row.attemptId, row.purpose, row.kind, row.recordedAt,
          row.journalSeq, item.payload, item.meter, item.refs, item.bytes);
        if (!result.changes) continue;
        if (item.packed) writes.packed.run(result.lastInsertRowid, item.expanded, item.packed);
        if (item.capped) db.prepare('UPDATE sessions SET capped=1 WHERE trace=?').run(trace);
        if (row.kind === 'session.resume') db.prepare('UPDATE sessions SET interrupted=1 WHERE trace=?').run(trace);
        if (row.kind === 'capture.gap') db.prepare('UPDATE sessions SET dropped=dropped+1 WHERE trace=?').run(trace);
        for (const detail of item.evidence.values()) {
          const body = JSON.stringify(detail);
          writes.detail.run(trace, detail.version, detail.expiresAt, body, result.lastInsertRowid, Buffer.byteLength(body));
        }
      }
      for (const trace of touched) enforceCapacity(db, writes, trace, this.#retention);
      return touched;
    });
  }

  #flush(): void {
    const commit = this.#commit;
    if (!commit || !this.#pending.length) return;
    const batch = this.#pending.splice(0);
    this.#bytes = 0;
    try {
      this.#expire();
      const touched = commit(batch);
      for (const trace of touched) { this.#lost.delete(trace); this.#touched.add(trace); }
    } catch {
      for (const item of batch) this.#drop(item.row.traceId);
    }
  }

  #bounds(query: TraceQuery, journalThrough: number, fault?: TraceGap) {
    const now = this.#now();
    const trace = this.traceId(query.sessionId);
    const mode: TraceMode = !this.#enabled ? 'off' : this.#grant(query.sessionId, now) ? 'review' : 'metadata';
    const gap = fault ?? this.#fault;
    return {
      db: fault ? undefined : this.#db, trace, owner: this.#owner, mode, journalThrough, now, retention: this.#retention,
      run: publicId(this.#identity(query.sessionId).key, query.runId),
      lost: this.#lost.get(trace) ?? 0, ...(gap ? { fault: gap } : {}),
      ...(query.through === undefined ? {} : { through: query.through }),
    };
  }

  #read<T>(query: TraceQuery, journal: number, input: (b: Parameters<typeof overview>[0]) => T): T {
    this.#flush();
    try {
      this.#expire();
      const bounds = this.#bounds(query, journal);
      return this.#db ? this.#db.transaction(() => input(bounds)).deferred() : input(bounds);
    } catch (error) {
      if (error instanceof RangeError) throw error;
      return input(this.#bounds(query, journal, 'unavailable'));
    }
  }

  attribution(query: TraceQuery) {
    return this.#read(query, 0, attribution);
  }

  overview(query: TraceQuery, journal: number): TraceOverview {
    return this.#read(query, journal, overview);
  }
  page(query: TraceQuery, journal: number): TracePage {
    return this.#read(query, journal, (bounds) => page(bounds, query.after ?? 0, query.limit ?? 100, query));
  }
  export(query: TraceQuery, journal: number, memory = false): TraceBundle {
    return this.#read(query, journal, (bounds) =>
      bundle(bounds, memory ? 'memory' : query.runId ? 'run' : 'session', maxExportBytes, query.after));
  }

  deleteSession(sessionId: string): boolean {
    this.#flush();
    const trace = this.traceId(sessionId);
    this.#deleted.add(trace);
    if (this.#scope?.id === trace) this.#scope = undefined;
    for (const key of this.#steps.keys()) if (key.startsWith(trace + '/')) this.#steps.delete(key);
    this.#lost.delete(trace);
    this.#touched.delete(trace);
    try {
      this.#db?.prepare('DELETE FROM sessions WHERE trace=?').run(trace);
      return this.#fault === undefined;
    } catch { this.#fault = 'unavailable'; return false; }
  }

  close(): void {
    if (this.#closed) return;
    this.#flush();
    this.#closed = true;
    this.#steps.clear();
    this.#scope = undefined;
    const db = this.#db;
    this.#db = undefined;
    this.#commit = undefined;
    if (!db) return;
    try {
      db.transaction(() => {
        for (const [trace, lost] of this.#lost) {
          db.prepare('UPDATE sessions SET dropped=dropped+? WHERE trace=?').run(lost, trace);
        }
        db.prepare('UPDATE sessions SET owner=NULL WHERE owner=?').run(this.#owner);
      })();
    } catch { /* An unclean owner is visible on the next read. */ }
    finally { try { db.close(); } catch { /* diagnostics cannot veto shutdown */ } }
  }
}
