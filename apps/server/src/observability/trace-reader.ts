import { createHash } from 'node:crypto';
import type {
  TraceBundle, TraceEvidence, TraceGap, TraceKind, TraceMode, TraceOverview, TracePage, TracePurpose, TraceRow,
} from '@helmharness/contracts';
import { checkFields } from './trace-policy.ts';
import { tally } from './trace-meter.ts';
import type { TraceDatabase, TraceRetention, TraceSession } from './trace-database.ts';

interface Bounds {
  readonly db: TraceDatabase | undefined;
  readonly mode: TraceMode;
  readonly trace: string;
  readonly run: string | null;
  readonly owner: string;
  readonly journalThrough: number;
  readonly retention: TraceRetention;
  readonly now: number;
  readonly lost: number;
  readonly through?: number;
  readonly fault?: TraceGap;
}

interface Anchored {
  through: number;
  state: TraceSession | undefined;
  gaps: Set<TraceGap>;
}

function anchor(b: Bounds): Anchored {
  const state = b.db?.prepare<[string], TraceSession>('SELECT * FROM sessions WHERE trace=?').get(b.trace);
  const gaps = new Set<TraceGap>();
  if (b.mode === 'off') gaps.add('disabled');
  if (b.fault) gaps.add(b.fault);
  if ((state?.dropped ?? 0) + b.lost) gaps.add('dropped');
  if (!state && !gaps.size && b.journalThrough > 0) gaps.add('legacy');
  if (state?.legacy) gaps.add('legacy');
  if (state?.inherited) gaps.add('inherited');
  if (state?.expired || (state?.removed && !state.capped)) gaps.add('expired');
  if (state?.capped) gaps.add('capped');
  if (state?.interrupted || (state?.owner && state.owner !== b.owner)) gaps.add('interrupted');
  if (state && b.journalThrough > state.journal) gaps.add('journal_ahead');
  const high = state?.last_seq ?? 0;
  return { state, gaps, through: Math.max(0, Math.min(high, b.through ?? high)) };
}

interface CountRow { first: number | null; count: number; details: number }
interface MeterEntry { kind: TraceKind; purpose: TracePurpose | null; attempt: string | null; meter: string }

function filter(b: Bounds, through: number) {
  return {
    where: 'trace=?' + (b.run === null ? '' : ' AND run=?') + ' AND seq<=?',
    args: b.run === null ? [b.trace, through] : [b.trace, b.run, through],
  };
}

export function overview(b: Bounds): TraceOverview {
  const { db, trace } = b;
  const { state, gaps, through } = anchor(b);
  const { where, args } = filter(b, through);
  const counts = db?.prepare<unknown[], CountRow>(`
    SELECT MIN(seq) AS first, COUNT(*) AS count, COUNT(refs) AS details
      FROM observations WHERE ${where}
  `).get(...args);
  const events = db?.prepare<unknown[], MeterEntry>(`
    SELECT kind,purpose,attempt,meter FROM observations
      WHERE ${where} AND meter IS NOT NULL ORDER BY seq
  `).iterate(...args);
  function* meter() {
    if (!events) return;
    for (const entry of events) {
      try {
        const fields = JSON.parse(entry.meter);
        checkFields(fields, new Set());
        yield { kind: entry.kind, purpose: entry.purpose, attemptId: entry.attempt, fields };
      } catch { gaps.add('corrupt'); }
    }
  }
  const meters = tally(meter());
  if (meters.overall.pending) gaps.add('pending');
  const rows = counts?.count ?? 0;
  return {
    schemaVersion: 1, traceId: trace, runId: b.run, mode: b.mode,
    through, firstSeq: counts?.first ?? null, rows, journalThrough: b.journalThrough, gaps: [...gaps],
    dropped: (state?.dropped ?? 0) + b.lost, removed: state?.removed ?? 0, inherited: !!state?.inherited,
    coverage: !rows ? 'none' : gaps.size ? 'partial' : 'recorded',
    disclosure: {
      metadataDays: b.retention.metadataDays, detailDays: b.retention.detailDays,
      grantActive: b.mode === 'review', reviewedItems: counts?.details ?? 0, protectedReasoning: true,
    },
    ...meters,
  };
}

interface PageEntry { seq: number; payload: string; bytes: number }
interface BodyEntry { body: string }
const pageLimit = 2 * 1024 * 1024;

export function page(b: Bounds, after: number, limit: number): TracePage {
  const { through, gaps } = anchor(b);
  const { db, trace } = b;
  const { where, args } = filter(b, through);
  const size = Math.max(1, Math.min(limit, 200));
  const entries = db?.prepare<unknown[], PageEntry>(`
    SELECT seq, payload, bytes FROM observations
      WHERE ${where} AND seq>? ORDER BY seq LIMIT ?
  `).iterate(...args, after, size + 1);
  const events: TraceRow[] = [];
  const versions = new Set<string>();
  let next: number | null = null;
  let last = after;
  let bytes = 0;
  let consumed = 0;
  if (entries) for (const entry of entries) {
    if (consumed >= size || (consumed > 0 && bytes + entry.bytes > pageLimit)) {
      next = last;
      break;
    }
    try {
      const value = JSON.parse(entry.payload) as TraceRow;
      if (value.schemaVersion !== 1) gaps.add('unsupported');
      else if (value.traceId !== trace || (b.run !== null && b.run !== value.runId)) gaps.add('corrupt');
      else {
        checkFields(value.fields, versions);
        events.push({ ...value, traceSeq: entry.seq });
      }
    } catch { gaps.add('corrupt'); }
    consumed++;
    last = entry.seq;
    bytes += entry.bytes;
  }

  const evidence: TraceEvidence[] = [];
  if (versions.size && db) {
    const find = db.prepare<[string, string, number], BodyEntry>(
      'SELECT body FROM evidence WHERE trace=? AND version=? AND expires>?');
    for (const version of versions) {
      const item = find.get(trace, version, b.now);
      if (!item) { gaps.add('expired'); continue; }
      try {
        const record = JSON.parse(item.body) as TraceEvidence;
        if (record.version === version && record.expiresAt > b.now) evidence.push(record);
        else gaps.add('corrupt');
      } catch { gaps.add('corrupt'); }
    }
  }
  return { schemaVersion: 1, traceId: trace, through, next, gaps: [...gaps], events, evidence };
}

export function bundle(
  b: Bounds, scope: TraceBundle['manifest']['scope'], maxBytes: number,
): TraceBundle {
  const summary = overview(b);
  const events: TraceRow[] = [];
  const evidence = new Map<string, TraceEvidence>();
  const gaps = new Set(summary.gaps);
  let after: number | null = 0;
  let bytes = 0;
  do {
    const chunk: TracePage = page({ ...b, through: summary.through }, after, 200);
    for (const reason of chunk.gaps) gaps.add(reason);
    for (const item of chunk.evidence) {
      if (!evidence.has(item.version)) bytes += Buffer.byteLength(JSON.stringify(item));
      evidence.set(item.version, item);
    }
    bytes += Buffer.byteLength(JSON.stringify(chunk.events));
    if (bytes > maxBytes) throw new RangeError('Trace exceeds export limit. Select a run.');
    events.push(...chunk.events);
    after = chunk.next;
  } while (after !== null);
  if (events.length !== summary.rows) gaps.add('corrupt');
  const content: Omit<TraceBundle, 'manifest'> = {
    overview: { ...summary, gaps: [...gaps], coverage: gaps.size && summary.rows ? 'partial' : summary.coverage },
    events, evidence: [...evidence.values()],
  };
  const serialized = JSON.stringify(content);
  return {
    manifest: {
      schemaVersion: 1, format: 'helmharness-trace', exportedAt: b.now, through: summary.through, scope,
      sha256: createHash('sha256').update(serialized).digest('hex'), size: Buffer.byteLength(serialized),
      completeness: evidence.size ? 'selected_evidence' : 'facts_only', includesRawProtocol: false,
      untrustedData: true,
      limitations: ['no_private_reasoning', 'no_billing_confirmation', 'no_remote_effect_assumed', 'no_execution'],
    },
    ...content,
  };
}
