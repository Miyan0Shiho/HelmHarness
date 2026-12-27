/** SQL replay experiment for synthetic, uncapped metadata in a single session.
 * Never open an existing store for writing. Only v1 is an application layout. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  enforceCapacity, openTraceDatabase, prepareWrites, stepExpression,
} from '../../apps/server/src/observability/trace-database.ts';

const Database = createRequire(new URL('../../apps/server/package.json', import.meta.url))('better-sqlite3');
const limits = { perSession: 64 * 1024 ** 2, total: 1024 ** 3 };
const digest = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');

// Observe the actual groups sent to the synthetic fixture's SQLite writer.
// Only the fixture's committed prefix is eligible. Its normal export checks for gaps.
export async function collect(exercise) {
  const original = Database.prototype.transaction;
  const batches = [];
  let active = true;
  Database.prototype.transaction = function (fn) {
    if (!this.name.endsWith('diagnostics.sqlite')) return original.call(this, fn);
    return original.call(this, function (...args) {
      const value = fn.apply(this, args);
      if (active && Array.isArray(args[0])) batches.push(args[0]);
      return value;
    });
  };
  try {
    await exercise(() => { active = false; }, () => batches.length);
  } finally { Database.prototype.transaction = original; }

  assert.equal(batches[0]?.length, 1, 'Expected the opening event in its own transaction');
  const initial = batches[0][0].row;
  assert.equal(initial.kind, 'session.opened');
  return batches.map(batch => batch.map(({ row, payload, bytes, meter, packed, refs, evidence, capped }) => {
    assert.ok(!packed && !capped && !refs && !evidence.size && typeof payload === 'string',
      'Only plain metadata rows are supported');
    assert.equal(bytes, Buffer.byteLength(payload));
    assert.equal(row.captureMode, 'metadata');
    assert.equal(row.traceId, initial.traceId);
    assert.equal(row.processInstanceId, initial.processInstanceId);
    assert.ok(!['capture.gap', 'session.resume', 'session.forked'].includes(row.kind));
    return { trace: row.traceId, owner: row.processInstanceId, id: row.eventId, run: row.runId,
      step: row.step, kind: row.kind, at: row.recordedAt, journal: row.journalSeq, attempt: row.attemptId,
      purpose: row.purpose, payload, meter, bytes };
  }));
}

function perEvent(db) {
  const w = prepareWrites(db);
  return batch => {
    const first = batch[0];
    w.touch.run(first.trace, first.owner, 0, Number(first.kind !== 'session.opened'), 0);
    for (const r of batch) w.append.run(r.trace, r.id, r.run, r.attempt, r.purpose, r.kind, r.at, r.journal,
      r.payload, r.meter, null, r.bytes);
    enforceCapacity(db, w, first.trace, limits);
  };
}

// Only adjacent rows from one run can share a body. A change of run must
// never cause a query to hydrate another run, or introduce a new commit.
export function partition(batch) {
  const parts = [];
  for (const row of batch) {
    if (!parts.length || parts.at(-1)[0].run !== row.run) parts.push([]);
    parts.at(-1).push(row);
  }
  return parts;
}

// The experiment aborts on a duplicate ID or journal link. It does not
// implement the application's conflict recovery, erasure or expiration.
function perBatch(db, indexed) {
  db.exec(`
    CREATE TABLE totals(id INTEGER PRIMARY KEY, bytes INTEGER NOT NULL, through INTEGER NOT NULL);
    INSERT INTO totals VALUES(1,0,0);
    CREATE TABLE owners(trace TEXT PRIMARY KEY, owner TEXT NOT NULL, bytes INTEGER NOT NULL,
      journal INTEGER NOT NULL, through INTEGER NOT NULL, ended INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE parts(seq INTEGER PRIMARY KEY, trace TEXT NOT NULL REFERENCES owners(trace), run TEXT,
      lo INTEGER, hi INTEGER, oldest INTEGER NOT NULL, n INTEGER NOT NULL, bytes INTEGER NOT NULL,
      payload TEXT NOT NULL, meter TEXT);
    CREATE INDEX parts_run ON parts(trace,run);
    CREATE INDEX parts_age ON parts(oldest);
    CREATE TABLE ids(id TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE links(trace TEXT NOT NULL, journal INTEGER NOT NULL, seq INTEGER NOT NULL,
      PRIMARY KEY(trace,journal)) WITHOUT ROWID;
  `);
  // An extra untimed control retains four more index families. The range
  // index only narrows candidates; the step filter always checks the rows.
  if (indexed) db.exec(`
    CREATE INDEX parts_trace ON parts(trace);
    CREATE INDEX parts_step ON parts(trace,run,lo);
    CREATE INDEX parts_meter ON parts(trace) WHERE meter IS NOT NULL;
    CREATE INDEX parts_run_meter ON parts(trace,run) WHERE meter IS NOT NULL;
  `);
  const reserve = db.prepare('UPDATE totals SET bytes=bytes+?, through=through+? WHERE id=1 RETURNING bytes,through');
  const charge = db.prepare(`INSERT INTO owners VALUES(?,?,?,?,?,?) ON CONFLICT(trace) DO UPDATE SET
    bytes=bytes+excluded.bytes, journal=MAX(journal,excluded.journal), through=excluded.through, ended=excluded.ended
    WHERE owner=excluded.owner RETURNING bytes`);
  const append = db.prepare('INSERT INTO parts VALUES(?,?,?,?,?,?,?,?,?,?)');
  const id = db.prepare('INSERT INTO ids VALUES(?,?)');
  const link = db.prepare('INSERT INTO links VALUES(?,?,?)');
  return batch => {
    const total = reserve.get(batch.reduce((n, r) => n + r.bytes, 0), batch.length);
    assert.ok(total.bytes <= limits.total, 'Eviction is outside this experiment');
    let seq = total.through - batch.length;
    for (const rows of partition(batch)) {
      const { trace, owner, run } = rows[0];
      const payload = [], meter = [];
      let bytes = 0, journal = 0, oldest = Infinity, lo = null, hi = null;
      for (const r of rows) {
        id.run(r.id, ++seq);
        if (r.kind === 'journal.link') link.run(trace, r.journal, seq);
        if (r.step !== null) { lo = Math.min(lo ?? r.step, r.step); hi = Math.max(hi ?? r.step, r.step); }
        bytes += r.bytes;
        oldest = Math.min(oldest, r.at);
        journal = Math.max(journal, r.journal ?? 0);
        payload.push(r.payload);
        if (r.meter) meter.push([seq, r.kind, r.purpose, r.attempt, r.meter]);
      }
      const state = charge.get(trace, owner, bytes, journal, seq, rows.at(-1).at);
      assert.ok(state && state.bytes <= limits.perSession, 'Owner change or eviction outside this experiment');
      // Each unmodified JSON row occupies one line. The index stores the last logical sequence.
      append.run(seq, trace, run, lo, hi, oldest, rows.length, bytes, payload.join('\n'), meter.length ? JSON.stringify(meter) : null);
    }
  };
}

export function openTrial(dir, layout) {
  assert.ok(['v1', 'batch', 'indexed'].includes(layout));
  mkdirSync(dir, { mode: 0o700 });
  const db = openTraceDatabase(dir, false);
  try {
    const write = layout === 'v1' ? perEvent(db) : perBatch(db, layout === 'indexed');
    return { db, write, commit: db.transaction(write) };
  } catch (error) { db.close(); throw error; }
}

function expand({ seq, n, payload }) {
  const lines = payload.split('\n');
  assert.equal(n, lines.length);
  return lines.map((line, i) => [seq - n + i + 1, line]);
}

// Read back from a fresh connection, including WAL left behind by a killed child.
export function verify(dir, layout, batches, query = false) {
  const db = new Database(join(dir, 'diagnostics.sqlite'), { readonly: true, fileMustExist: true });
  try {
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    const v1 = layout === 'v1', rows = batches.flat(), trace = rows[0].trace;
    const table = v1 ? 'observations' : 'parts', n = v1 ? '1 AS n' : 'n';
    const stored = db.prepare(`SELECT seq,${n},payload FROM ${table} ORDER BY seq`).all();
    const contents = digest(stored.flatMap(expand));
    assert.equal(contents, digest(rows.map((r, i) => [i + 1, r.payload])));
    const meters = v1
      ? db.prepare('SELECT seq,kind,purpose,attempt,meter FROM observations WHERE meter IS NOT NULL ORDER BY seq').raw().all()
      : db.prepare('SELECT meter FROM parts WHERE meter IS NOT NULL ORDER BY seq').pluck().all().flatMap(s => JSON.parse(s));
    assert.equal(digest(meters), digest(rows.flatMap((r, i) => r.meter ? [[i + 1, r.kind, r.purpose, r.attempt, r.meter]] : [])));
    const state = db.prepare(v1 ? 'SELECT bytes,journal,last_seq AS through FROM sessions WHERE trace=?'
      : 'SELECT bytes,journal,through FROM owners WHERE trace=?').get(trace);
    assert.deepEqual(state, { bytes: rows.reduce((s, r) => s + r.bytes, 0), through: rows.length,
      journal: rows.reduce((s, r) => Math.max(s, r.journal ?? 0), 0) });
    if (v1) assert.equal(db.prepare('SELECT bytes FROM capacity').pluck().get(), state.bytes);
    else {
      const parts = db.prepare('SELECT seq,trace,run,lo,hi,oldest,n,bytes FROM parts ORDER BY seq').all();
      let seq = 0;
      assert.deepEqual(parts, batches.flatMap(partition).map(group => {
        const steps = group.map(r => r.step).filter(step => step !== null);
        seq += group.length;
        return { seq, trace, run: group[0].run, lo: steps.length ? Math.min(...steps) : null,
          hi: steps.length ? Math.max(...steps) : null, oldest: Math.min(...group.map(r => r.at)),
          n: group.length, bytes: group.reduce((s, r) => s + r.bytes, 0) };
      }));
      assert.deepEqual(db.prepare('SELECT bytes,through FROM totals').get(), { bytes: state.bytes, through: state.through });
      assert.equal(digest(db.prepare('SELECT id,seq FROM ids ORDER BY seq').raw().all()), digest(rows.map((r, i) => [r.id, i + 1])));
      assert.equal(digest(db.prepare('SELECT trace,journal,seq FROM links ORDER BY seq').raw().all()),
        digest(rows.flatMap((r, i) => r.kind === 'journal.link' ? [[trace, r.journal, i + 1]] : [])));
    }
    const result = { ...state, contents, meters: meters.length, physicalRows: stored.length };
    if (!query) return result;
    const run = rows.find(r => r.run !== null).run;
    const steps = [...new Set(rows.filter(r => r.run === run && r.step !== null).map(r => r.step))];
    const predicate = v1 ? stepExpression + '=?' : '? BETWEEN lo AND hi';
    const select = db.prepare(`SELECT seq,${n},payload FROM ${table} WHERE trace=? AND run=? AND ${predicate} ORDER BY seq`);
    let parsed = 0;
    const start = performance.now();
    const byStep = steps.map(step => select.all(trace, run, step).flatMap(expand).filter(([, body]) => {
      parsed++;
      return JSON.parse(body).step === step;
    }));
    const stepMs = performance.now() - start;
    assert.equal(digest(byStep), digest(steps.map(step =>
      rows.flatMap((r, i) => r.run === run && r.step === step ? [[i + 1, r.payload]] : []))));
    return { ...result, stepMs, steps: steps.length, parsed };
  } finally { db.close(); }
}
