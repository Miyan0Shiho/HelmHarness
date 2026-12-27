import { createHash } from 'node:crypto';
import type {
  TraceBundle, TraceEvidence, TraceGap, TraceKind, TraceMode, TraceOverview, TracePage, TracePurpose, TraceQuery, TraceRow,
} from '@helmharness/contracts';
import { checkFields } from './trace-policy.ts';
import { decodeRow } from './trace-compression.ts';
import { tally } from './trace-meter.ts';
import { attributionFilter, stepExpression, type TraceDatabase, type TraceRetention, type TraceSession } from './trace-database.ts';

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

interface CountRow { total: number | null; first: number | null; count: number; details: number; hooks: number | null }
interface MeterEntry { kind: TraceKind; purpose: TracePurpose | null; attempt: string | null; meter: string }

function filter(b: Bounds, through: number, after?: number) {
  const args = b.run === null ? [b.trace, through] : [b.trace, b.run, through];
  if (after !== undefined) args.push(after);
  return {
    // With both sequence bounds, an unhinted run filter may read every run
    // in the session. Leave the choice of run, step or partial index to SQLite.
    where: 'trace=?' + (b.run === null ? '' : ' AND unlikely(run=?)') + ' AND seq<=?' + (after === undefined ? '' : ' AND seq>?'),
    args,
  };
}

export function overview(b: Bounds, after?: number): TraceOverview {
  const { db, trace } = b;
  const { state, gaps, through } = anchor(b);
  const { where, args } = filter(b, through, after);
  const counts = db?.prepare<unknown[], CountRow>(`
    SELECT MIN(seq) AS first, COUNT(*) AS count, COALESCE(SUM(refs IS NOT NULL),0) AS details,
           SUM(kind='hook.finished') AS hooks,
           SUM(COALESCE(expanded,bytes)) AS total
      FROM observations LEFT JOIN packed_observations USING(seq) WHERE ${where}
  `).get(...args);
  // The equality reads the indexed flag before fetching the row. Keep the
  // plain predicate too so legacy v1 partial indexes still match this query.
  const events = db?.prepare<unknown[], MeterEntry>(`
    SELECT kind,purpose,attempt,meter FROM observations
      WHERE ${where} AND (meter IS NOT NULL)=1 AND meter IS NOT NULL ORDER BY seq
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
    through, firstSeq: counts?.first ?? null, rows, eventBytes: counts?.total ?? 0, journalThrough: b.journalThrough, gaps: [...gaps],
    hookRecords: counts?.hooks ?? 0,
    dropped: (state?.dropped ?? 0) + b.lost, removed: state?.removed ?? 0, inherited: !!state?.inherited,
    coverage: !rows ? 'none' : gaps.size ? 'partial' : 'recorded',
    disclosure: {
      metadataDays: b.retention.metadataDays, detailDays: b.retention.detailDays,
      grantActive: b.mode === 'review', reviewedItems: counts?.details ?? 0, protectedReasoning: true,
    },
    ...meters,
  };
}

/** Only contemporaneous measurements may be attributed to a particular answer. */
export interface TraceAttribution {
  readonly steps: Map<string, Map<number, { memoryTokens: number; tailTokens: number }>>;
  readonly compactions: Map<string, string>;
  readonly related: Map<number, string>;
  readonly delivery: Map<number, {
    runId: string; started: boolean | null; executionMs: number | null; returnToJournalMs: number | null;
  } | null>;
}

function measuredDuration(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function attribution(b: Bounds): TraceAttribution {
  const result: TraceAttribution = { steps: new Map(), compactions: new Map(), related: new Map(), delivery: new Map() };
  const { where, args } = filter(b, anchor(b).through);
  const entries = b.db?.prepare<unknown[], { payload: string }>(
    `SELECT payload FROM observations WHERE ${where} AND (${attributionFilter})=1 ORDER BY seq`
  ).iterate(...args);
  if (!entries) return result;
  for (const { payload } of entries) {
    const { kind, fields, runId, step, compactionId, journalSeq } = JSON.parse(payload) as TraceRow;
    if (!runId) continue;
    if (kind === 'context.budget' && step !== null && typeof fields['memoryTokens'] === 'number') {
      const map = result.steps.get(runId) ?? new Map<number, { memoryTokens: number; tailTokens: number }>();
      map.set(step, {
        memoryTokens: fields['memoryTokens'], tailTokens: typeof fields['tailTokens'] === 'number' ? fields['tailTokens'] : 0,
      });
      result.steps.set(runId, map);
    } else if (kind === 'tool.decision' && journalSeq !== null && fields['stage'] === 'delivery') {
      // Never choose one of multiple observations for the same receipt.
      const started = typeof fields['started'] === 'boolean' ? fields['started'] : null;
      result.delivery.set(journalSeq, result.delivery.has(journalSeq) ? null : {
        runId, started,
        executionMs: started === false ? null : measuredDuration(fields['elapsedMs']),
        returnToJournalMs: started === false ? null : measuredDuration(fields['returnToJournalMs']),
      });
    } else if (compactionId) {
      result.compactions.set(compactionId, runId);
      if (journalSeq !== null && kind === 'journal.link') result.related.set(journalSeq, compactionId);
    }
  }
  return result;
}

interface PageEntry { seq: number; payload: string; bytes: number }
interface BodyEntry { body: string }
const pageLimit = 2 * 1024 * 1024;

const sections: Record<NonNullable<TraceQuery['section']>, readonly TraceKind[]> = {
  model: ['model.requested', 'provider.attempted', 'transport.dispatched', 'transport.forwarded', 'transport.blocked', 'transport.headers', 'transport.failure',
    'provider.progress', 'usage.observed', 'provider.finished'],
  context: ['context.sources', 'context.budget', 'context.compaction', 'context.segment', 'memory.updated'],
  action: ['tool.decision', 'tool.executing', 'tool.returned', 'tool.effect', 'hook.routed', 'hook.started', 'hook.finished'],
  control: ['control.changed', 'session.opened', 'session.resume', 'session.forked', 'request.duplicate', 'capture.gap'],
  journal: ['journal.link'],
};

export function page(b: Bounds, after: number, limit: number, query: Pick<TraceQuery, 'step' | 'section'> = {}): TracePage {
  const { through, gaps } = anchor(b);
  const { db, trace } = b;
  const { where, args } = filter(b, through);
  const size = Math.max(1, Math.min(limit, 200));
  const kinds = query.section && sections[query.section];
  const byStep = query.step === undefined ? '' : ' AND ' + stepExpression + '=?';
  const byKind = kinds ? ' AND kind IN (' + kinds.map(() => '?').join(',') + ')' : '';
  const values = [...args, ...(query.step !== undefined ? [query.step] : []), ...(kinds ?? [])];
  const entries = db?.prepare<unknown[], PageEntry>(`
    SELECT seq, payload, bytes FROM observations
      WHERE ${where}${byStep}${byKind} AND seq>? ORDER BY seq LIMIT ?
  `).iterate(...values, after, size + 1);
  const getBody = db?.prepare<[number], { body: Buffer }>('SELECT body FROM packed_observations WHERE seq=?');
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
    let cost = entry.bytes;
    try {
      const { row: value, expanded } = decodeRow(entry.payload, entry.bytes, () => getBody?.get(entry.seq)?.body);
      // Bound the response by logical size, never by compressed size.
      if (consumed > 0 && bytes + expanded > pageLimit) {
        next = last;
        break;
      }
      cost = expanded;
      if (value.schemaVersion !== 1) gaps.add('unsupported');
      else if (value.traceId !== trace || (b.run !== null && b.run !== value.runId)) gaps.add('corrupt');
      else {
        checkFields(value.fields, versions);
        events.push({ ...value, traceSeq: entry.seq });
      }
    } catch { gaps.add('corrupt'); }
    consumed++;
    last = entry.seq;
    bytes += cost;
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

// Keep runs intact when possible. A long single run may cross a volume
// boundary. Each part declares that gap and meters only its own interval.
function chooseRange(b: Bounds, after: number, target: number, maxBytes: number) {
  const { where, args } = filter(b, target, after);
  const entries = b.db?.prepare<unknown[], { seq: number; run: string | null; weight: number }>(
    `SELECT seq, run, COALESCE(expanded,bytes) AS weight FROM observations
      LEFT JOIN packed_observations USING(seq) WHERE ${where} ORDER BY seq`
  ).iterate(...args);
  let bytes = 0, last = after, boundary = after;
  let run: string | null = null;
  if (entries) for (const row of entries) {
    if (row.run && run && row.run !== run) boundary = last;
    if (row.run) run = row.run;
    if (last > after && bytes + row.weight > maxBytes) return boundary > after ? boundary : last;
    last = row.seq;
    bytes += row.weight;
  }
  return target;
}

export function bundle(
  b: Bounds, scope: TraceBundle['manifest']['scope'], maxBytes: number, from?: number,
): TraceBundle {
  if (from === undefined) return exportInterval(b, scope, maxBytes);
  const target = anchor(b).through;
  let limit = 24 * 1024 * 1024;
  for (;;) {
    const through = chooseRange(b, from, target, limit);
    try {
      return exportInterval({ ...b, through }, scope, maxBytes, { after: from, target, next: through < target ? through : null });
    } catch (e) {
      // Reviewed evidence is shared by reference and not in the row estimate.
      if (!(e instanceof RangeError) || limit <= 1) throw e;
      limit = Math.floor(limit / 2);
    }
  }
}

function exportInterval(
  b: Bounds, scope: TraceBundle['manifest']['scope'], maxBytes: number, range?: TraceBundle['manifest']['range'],
): TraceBundle {
  const summary = overview(b, range?.after);
  if (summary.eventBytes !== undefined && summary.eventBytes > maxBytes) {
    throw new RangeError('Trace exceeds export limit. Select a run or request parts.');
  }
  const events: TraceRow[] = [];
  const evidence = new Map<string, TraceEvidence>();
  const gaps = new Set(summary.gaps);
  if (range && (range.after > 0 || range.next !== null)) gaps.add('window');
  let after: number | null = range?.after ?? 0;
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
      schemaVersion: 1, format: 'helmharness-trace', exportedAt: b.now, through: summary.through, scope, ...(range ? { range } : {}),
      sha256: createHash('sha256').update(serialized).digest('hex'), size: Buffer.byteLength(serialized),
      completeness: evidence.size ? 'selected_evidence' : 'facts_only', includesRawProtocol: false,
      untrustedData: true,
      limitations: ['no_private_reasoning', 'no_billing_confirmation', 'no_remote_effect_assumed', 'no_execution'],
    },
    ...content,
  };
}
