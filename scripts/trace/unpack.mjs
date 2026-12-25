#!/usr/bin/env node
/** Built-in modules only. Treat every archive member as data, never as a path.
 * The final folder is published only after the ordered archive seal verifies. */
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createGunzip } from 'node:zlib';
import { readExport, sha, verify } from './format.mjs';

function check(value, code) {
  if (!value) throw new Error(code);
}
async function* records(path, hash) {
  const source = createReadStream(path), inflated = createGunzip();
  source.on('data', bytes => hash.update(bytes));
  source.on('error', error => inflated.destroy(error));
  source.pipe(inflated);
  let chunks = [], bytes = 0, total = 0;
  try {
    for await (const data of inflated) {
      total += data.length;
      check(total <= 1024 ** 3, 'ARCHIVE_TOO_LARGE');
      for (let offset = 0; offset < data.length;) {
        const lf = data.indexOf(10, offset);
        const part = data.subarray(offset, lf < 0 ? data.length : lf);
        bytes += part.length;
        check(bytes <= 84 * 1024 ** 2, 'MEMBER_TOO_LARGE');
        chunks.push(part);
        if (lf < 0) break;
        check(bytes > 0, 'EMPTY_MEMBER');
        yield Buffer.concat(chunks, bytes);
        bytes = 0;
        chunks = [];
        offset = lf + 1;
      }
    }
    check(bytes === 0, 'MISSING_DELIMITER');
  } finally {
    source.destroy();
    inflated.destroy();
  }
}

export async function readArchive(path, onPart) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.size > 0 && stat.size <= 1024 ** 3, 'BAD_ARCHIVE');
  const hashes = [], entries = [], ids = new Set();
  const decoder = new TextDecoder('utf8', { fatal: true });
  const totals = { modelCalls: 0, attempts: 0, dispatches: 0, terminals: 0, settled: 0, totalTokens: 0 };
  const observed = { ...totals };
  const hash = createHash('sha256');
  let expected, seal, last = 0, rows = 0, done = false;
  for await (const bytes of records(path, hash)) {
    check(!seal, 'DATA_AFTER_SEAL');
    const value = JSON.parse(decoder.decode(bytes));
    if (!expected) {
      check(value.format === 'helmharness-ranges' && value.version === 1, 'BAD_HEADER');
      expected = value.overview;
      check(expected?.schemaVersion === 1 && Number.isSafeInteger(expected.rows) && expected.rows > 0
        && Number.isSafeInteger(expected.through) && expected.through > 0, 'BAD_OVERVIEW');
    } else if (!done) {
      check(entries.length < 4096, 'TOO_MANY_PARTS');
      verify(value);
      const { manifest: m, overview: o, events } = value;
      const r = m.range;
      check(r?.after === last && r.target === expected.through && m.through > last && m.through <= r.target
        && r.next === (m.through < r.target ? m.through : null)
        && m.scope === (expected.runId ? 'run' : 'session')
        && o.runId === expected.runId && o.traceId === expected.traceId, 'RANGE_MISMATCH');
      check(events.length > 0 && events.length === o.rows && o.firstSeq === events[0].traceSeq
        && (last || o.firstSeq === expected.firstSeq), 'COUNT_MISMATCH');
      check((last === 0 && !r.next) || o.gaps.includes('window'), 'UNDECLARED_WINDOW');
      const runs = new Set(), first = totals.modelCalls + 1;
      let changes = 0;
      for (const e of events) {
        check(!ids.has(e.eventId) && e.traceSeq > last, 'DUPLICATE_EVENT');
        ids.add(e.eventId);
        last = e.traceSeq;
        if (e.runId) runs.add(e.runId);
        const kind = e.kind === 'capture.gap' ? e.fields.lostKind : e.kind;
        if (kind === 'model.requested') observed.modelCalls++;
        if (kind === 'provider.attempted') observed.attempts++;
        if (kind === 'transport.dispatched') observed.dispatches++;
        if (e.kind === 'tool.effect') changes++;
        if (e.kind === 'provider.finished') {
          if (e.fields.validTerminal) observed.terminals++;
          if (e.fields.usageState === 'settled') {
            observed.settled++;
            observed.totalTokens += e.fields.usage?.totalTokens ?? 0;
          }
        }
      }
      check(!r.next || r.next === last, 'CURSOR_MISMATCH');
      for (const key of Object.keys(totals)) {
        totals[key] += o.overall[key];
        check(Number.isSafeInteger(totals[key]), 'BAD_METER');
      }
      done = r.next === null;
      rows += events.length;
      const entry = {
        file: 'part-' + String(entries.length + 1).padStart(4, '0') + '.json',
        from: o.firstSeq, last, rows: events.length, runs: [...runs], gaps: o.gaps,
        requests: first <= totals.modelCalls ? [first, totals.modelCalls] : null, effectRecords: changes, sha256: sha(bytes),
      };
      entries.push(entry);
      if (onPart) await onPart(entry, bytes, value);
    } else {
      check(value.rows === expected.rows && rows === value.rows && value.parts === entries.length, 'INCOMPLETE_ARCHIVE');
      check(value.sha256 === sha(hashes.join('\n')), 'BAD_SEAL');
      seal = value.sha256;
      continue;
    }
    hashes.push(sha(bytes));
  }
  check(done && seal, 'MISSING_SEAL');
  // Pending operations can cross volumes. Never add per-volume pending or
  // provisional counts. Preserve the original session ledger for these.
  const mismatches = Object.keys(totals).filter(k => totals[k] !== expected.overall[k] || observed[k] !== totals[k]);
  return { version: 1, seal, sourceHash: hash.digest('hex'), overview: expected, observed, totals, mismatches, parts: entries };
}

/** Restore the whole timeline before resolving journal positions, tool receipts
 * and attempt lifetimes. Deduplicate repeated descriptors, never occurrences.
 * This in-memory object is NOT a signed or re-exportable single-file manifest. */
export async function readTimeline(path) {
  if (!/\.jsonl\.gz$/i.test(path)) return readExport(path);
  const events = [], evidence = new Map(), pool = new Map(), gaps = new Set();
  let size = 0, positions = 0;
  const archive = await readArchive(path, (_, bytes, part) => {
    size += bytes.byteLength;
    check(size <= 512 * 1024 ** 2, 'ANALYSE_VOLUMES_SEPARATELY');
    for (const gap of part.overview.gaps) if (gap !== 'window' && gap !== 'pending') gaps.add(gap);
    for (const item of part.evidence) {
      const prior = evidence.get(item.version);
      if (prior) check(JSON.stringify(prior) === JSON.stringify(item), 'CHANGED_DETAIL');
      else evidence.set(item.version, item);
    }
    for (const e of part.events) {
      const messages = e.fields.messages;
      if (Array.isArray(messages)) {
        positions += messages.length;
        check(positions <= 2_500_000, 'ANALYSE_VOLUMES_SEPARATELY');
        for (let i = 0; i < messages.length; i++) {
          const key = JSON.stringify(messages[i]);
          if (pool.has(key)) messages[i] = pool.get(key);
          else if (pool.size < 50000) pool.set(key, messages[i]);
        }
      }
      events.push(e);
    }
  });
  const top = archive.overview;
  if (archive.mismatches.length) gaps.add('corrupt');
  const overview = { ...top, gaps: [...new Set([...top.gaps, ...gaps])] };
  if (overview.gaps.length) overview.coverage = 'partial';
  const manifest = { format: 'helmharness-ranges', through: overview.through, scope: top.runId ? 'run' : 'session' };
  return { sourceHash: archive.sourceHash, bundle: { manifest, overview, events, evidence: [...evidence.values()] } };
}

export async function unpack(path, out) {
  if (!out) return readArchive(path);
  const target = resolve(out);
  check(!existsSync(target), 'DESTINATION_EXISTS');
  const temp = mkdtempSync(join(dirname(target), '.hhtrace-'));
  const dir = join(temp, 'evidence'), written = [];
  function write(file, value) {
    writeFileSync(file, value, { mode: 0o600, flag: 'wx' });
    written.push(file);
  }
  try {
    mkdirSync(dir, { mode: 0o700 });
    const result = await readArchive(path, (info, bytes) => write(join(dir, info.file), bytes));
    write(join(temp, 'index.json'), JSON.stringify(result, null, 2));
    check(!existsSync(target), 'DESTINATION_EXISTS');
    renameSync(temp, target);
    return result;
  } catch (e) {
    for (const file of written) try { unlinkSync(file); } catch { /* Local partial write. */ }
    try { rmdirSync(dir); rmdirSync(temp); } catch { /* Never recurse. */ }
    throw e;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [file, folder] = process.argv.slice(2);
    check(file && process.argv.length <= 4, 'USE_UNPACK_FILE_OPTIONAL_NEW_FOLDER');
    const { seal, overview, mismatches, parts, observed } = await unpack(file, folder);
    console.log(JSON.stringify({ seal, rows: overview.rows, parts: parts.length, observed, gaps: overview.gaps, mismatches }));
    if (mismatches.length) process.exitCode = 2;
  } catch (e) {
    console.error(/^[A-Z_]{3,48}$/.test(e.message) ? e.message : 'INVALID_ARCHIVE_OR_IO');
    process.exitCode = 1;
  }
}
