/** Bounded local volumes. A corrupt private attempt is a gap, never a substitute for another one. */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { bindLocalInputs } from './local-input.mjs';
import { readLocalOutput, readLocalPrefix } from './local-read.mjs';
import { frameWindow, page } from './view.mjs';

const MiB = 1024 ** 2;
const size = obj => Buffer.byteLength(JSON.stringify(obj));
const boundaries = new Set(['provider.attempted', 'transport.dispatched', 'provider.progress', 'usage.observed', 'provider.finished']);
const failures = new Map([['ENOENT', 'missing'], ['LOCAL_EXPIRED', 'expired'], ['LOCAL_UNSEALED', 'unsealed'],
  ['LOCAL_SIZE', 'size'], ['LOCAL_QUOTA', 'quota'], ['LOCAL_CLOSED', 'closed'],
  ['INVALID_LOCAL_INPUT', 'dispatch'], ['MISMATCHED_LOCAL_INPUT', 'dispatch'], ['WRONG_LOCAL_DISPATCH', 'dispatch'],
  ['MISSING_LOCAL_BOUNDARY', 'dispatch']]);

// Keep only the fields used to corroborate a capture across an export boundary.
// Never retain a long request manifest per dispatch or use an archive-provided path.
function compact(row) {
  const f = row.fields;
  let fields;
  if (row.kind === 'transport.dispatched') {
    const { dispatchIndex, format, bytes, maxOutputTokens, model, thinking, effort } = f;
    fields = { dispatchIndex, format, bytes, maxOutputTokens, model, thinking, effort };
  } else if (row.kind === 'provider.attempted') fields = { provider: f.provider };
  else if (row.kind === 'usage.observed') fields = { snapshot: f.snapshot };
  else {
    const { contentChars, opaqueChars, slots, slotsTruncated, dispatches, validTerminal } = f;
    fields = { contentChars, opaqueChars, slots, slotsTruncated, dispatches, validTerminal };
  }
  const { traceId, runId, modelCallId, compactionId, processInstanceId, purpose, kind, attemptId, dispatchId,
    traceSeq, recordedAt } = row;
  return { traceId, runId, modelCallId, compactionId, processInstanceId, purpose, kind, attemptId, dispatchId,
    traceSeq, recordedAt, fields };
}

export function attemptIndex(grant, includePartial = false) {
  const index = new Map();
  let high = 0, bytes = 0;
  return {
    observe(bundle) {
      if (grant.traceId !== bundle.overview.traceId || !['session', 'run'].includes(bundle.manifest.scope)) {
        throw Error('RECORDING_SCOPE_MISMATCH');
      }
      for (const event of bundle.events) {
        if (event.traceSeq <= high || !boundaries.has(event.kind)) continue;
        const known = grant.attempts.get(event.attemptId);
        if (!known) continue;
        const row = compact(event);
        const item = index.get(row.attemptId) ?? { dispatches: [], progress: [], purpose: known.purpose };
        index.set(row.attemptId, item);
        item.seq = row.traceSeq;
        item.eventId = event.eventId;
        if (item.invalid) continue;
        const progress = row.kind === 'provider.progress' || row.kind === 'usage.observed';
        const n = progress && !includePartial ? 0 : size(row);
        if (n > 64 * 1024 || bytes + n > 64 * MiB) { item.invalid = 'limit'; continue; }
        bytes += n;
        if (item.end || row.purpose !== known.purpose || !Number.isSafeInteger(row.recordedAt)
          || row.recordedAt < grant.startedAt || row.traceId !== grant.traceId) {
          item.invalid = 'ambiguous';
        } else if (row.kind === 'provider.attempted') {
          if (item.start || row.fields.provider !== 'deepseek-chat-completions' || row.recordedAt > known.start) {
            item.invalid = 'ambiguous';
          } else item.start = row;
        } else if (!item.start) item.invalid = 'origin';
        else if (['processInstanceId', 'modelCallId', 'runId', 'compactionId'].some(key => item.start[key] !== row[key])
          || row.recordedAt < known.start) item.invalid = 'ambiguous';
        else if (row.kind === 'transport.dispatched') {
          if (!row.dispatchId || row.fields.dispatchIndex !== item.dispatches.length
            || item.dispatches.some(d => d.dispatchId === row.dispatchId) || item.dispatches.length >= 256) {
            item.invalid = 'dispatch';
          } else item.dispatches.push(row);
        } else if (row.kind === 'provider.finished') {
          item.end = row;
          if (grant.inputs && (row.fields.dispatches !== item.dispatches.length
            || (row.dispatchId ?? null) !== (item.dispatches.at(-1)?.dispatchId ?? null))) item.invalid = 'dispatch';
        } else if (includePartial && (row.kind === 'provider.progress' || row.fields.snapshot)) {
          if (item.progress.length >= 39) item.invalid = 'limit';
          else item.progress.push(row);
        }
      }
      high = Math.max(high, bundle.manifest.through);
    },
    between(after, through) {
      return [...index.values()].filter(v => v.seq > after && v.seq <= through).sort((a, b) => a.seq - b.seq);
    },
  };
}

function inspect(item, directory, grant, includePartial) {
  const { seq, purpose, end, invalid, progress } = item;
  const record = { seq, purpose, status: invalid ?? 'pending' };
  if (invalid) return { record };
  if (end) {
    try {
      const local = readLocalOutput(directory, end, grant);
      if (local.inputs) local.inputs = bindLocalInputs(item.dispatches, local.inputs, 'transport.dispatched', end);
      record.status = 'attached';
      record.skipped = local.inputs?.filter(i => i.skipped).length ?? 0;
      return { record, local };
    } catch (err) {
      record.status = failures.get(err.code) ?? failures.get(err.message) ?? 'invalid';
    }
  }
  if (includePartial && ['pending', 'unsealed', 'expired', 'closed', 'size', 'quota'].includes(record.status)) {
    try {
      const prefix = readLocalPrefix(directory, grant, end ? [...progress, end] : progress);
      record.checkpoint = prefix.seq;
      return { record, prefix };
    } catch { /* unverifiable, including a missing progress frame, stays a gap */ }
  }
  return { record };
}

function writeNew(path, html) {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, html);
    fsyncSync(fd);
    closeSync(fd);
  } catch (error) {
    try { closeSync(fd); } catch {}
    try { unlinkSync(path); } catch {}
    throw error;
  }
}

async function replaceLatest(directory, html) {
  const path = join(directory, randomUUID() + '.tmp');
  writeNew(path, html);
  try {
    for (let i = 0;; i++) {
      try { renameSync(path, join(directory, 'private.html')); break; }
      catch (e) {
        if (i >= 3 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
        await delay(25 * (i + 1));
      }
    }
  } finally { try { unlinkSync(path); } catch { /* already renamed */ } }
}

// Numbered pages are immutable. Only the short, open tail is rebuilt during a live run.
export function privateBook({ grant, index, directory, target = directory, includePartial = false }) {
  const sealed = [];
  let cursor = 0, last, omitted = 0;
  return {
    get after() { return cursor; },
    get summary() {
      const parts = last ? [...sealed, last] : sealed;
      const sum = key => parts.reduce((n, part) => n + part[key], 0);
      return { volumes: parts.length, matched: sum('matched'), attached: sum('attached'),
        prefixes: sum('prefixes'), gaps: sum('matched') - sum('attached'), skippedInputs: sum('skippedInputs') };
    },
    async publish(base, more, bytes, live = false) {
      grant.checkDirectory?.();
      const items = index.between(Math.max(cursor, (base.data.events[0]?.traceSeq ?? 1) - 1), base.through)
        .filter(v => !live || v.invalid || v.end);
      if (!items.length && more) {
        cursor = base.through;
        omitted += base.data.events.length;
        return;
      }
      if (!items.length && last) return;
      if (!items.length && !sealed.length) throw Error('NO_RECORDED_ATTEMPTS');
      let entries = [], used = 0, after = 0;
      const emit = async (through, closed) => {
        grant.checkDirectory?.();
        const frame = after || through < base.through ? frameWindow(base.data, through, after) : { ...base };
        const records = [];
        frame.local = Object.create(null);
        frame.prefixes = Object.create(null);
        for (const { record, local, prefix } of entries) {
          records.push(record);
          if (local) frame.local[record.seq] = local;
          if (prefix) frame.prefixes[record.seq] = prefix;
        }
        const part = { number: sealed.length + 1, first: frame.data.events[0]?.traceSeq, through,
          matched: records.length, attached: Object.keys(frame.local).length, prefixes: Object.keys(frame.prefixes).length,
          skippedInputs: records.reduce((n, r) => n + (r.skipped ?? 0), 0) };
        frame.recording = { ...part, records, closed, omitted, inputs: grant.inputs, truncated: !!grant.truncated,
          prior: closed ? [] : [...sealed] };
        const html = page(frame);
        if (closed) {
          writeNew(join(target, 'private-' + part.number + '.html'), html);
          sealed.push(part);
          last = undefined;
          cursor = through;
        } else {
          await replaceLatest(target, html);
          last = part;
        }
        after = through;
        entries = [];
        used = 0;
      };
      // Target 12 MiB of local text per page. A single 16 MiB companion stays intact.
      // Also split long metadata windows without duplicating any event or its final ledger.
      let metadata = 0, i = 0;
      const events = base.data.events;
      for (const item of items) {
        const before = i;
        while (i < events.length && events[i].traceSeq < item.seq) i++;
        if (events[i]?.eventId !== item.eventId || events[i].traceSeq !== item.seq) throw Error('CHANGED_RECORDING_BOUNDARY');
        const entry = inspect(item, directory, grant, includePartial);
        const n = size(entry);
        if (entries.length && (used + n > 12 * MiB || metadata >= 8 * MiB || entries.length >= 128)) {
          await emit(entries.at(-1).record.seq, true);
          metadata = 0;
        }
        if (bytes >= 8 * MiB) for (let k = before; k <= i; k++) metadata += size(events[k]);
        i++;
        entries.push(entry);
        used += n;
      }
      await emit(base.through, more);
    },
  };
}
