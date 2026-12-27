#!/usr/bin/env node
/** Compare the same two-column size query on the 64-step fixture's real
 * transaction groups. Abort if this uncapped replay would require eviction.
 * This is a writer experiment, separate from the end-to-end benchmark. */
import assert from 'node:assert/strict';
import { openTraceDatabase, prepareWrites } from '../../apps/server/src/observability/trace-database.ts';
import { run } from './audit-long-session.ts';
import { fixture } from './run-case.ts';
import { collect, verify } from './trace-batch-store.mjs';

const args = process.argv.slice(2);
assert.ok(args.length <= 1 && args.every(s => /^--pairs=\d+$/.test(s)));
const pairs = Number(args[0]?.slice(8) ?? 20);
assert.ok(Number.isSafeInteger(pairs) && pairs >= 2 && pairs <= 50 && pairs % 2 === 0);
globalThis.fetch = async () => { throw new Error('Network disabled'); };
const timing = { mode: 'metadata' };
let workload;
const batches = await collect(async (stop, count) => {
  timing.observe = phase => {
    if (phase === 'submit') assert.equal(count(), 1);
    if (phase === 'idle') stop();
  };
  workload = await run('last', undefined, true, timing);
});
const [opening, ...groups] = batches;
assert.equal(workload.steps, 64);
assert.equal(timing.rows, batches.flat().length);
const perSession = 64 * 1024 ** 2, total = 1024 ** 3;

function measure(tuple) {
  const trial = fixture({ id: 'capacity', files: {}, prompt: '', answer: '', replay: [] });
  try {
    const db = openTraceDatabase(trial.dataDir, false);
    let readMs = 0, durationMs, includingCloseMs;
    try {
      const writes = prepareWrites(db);
      writes.size.raw(tuple);
      const capacity = tuple ? trace => {
        const size = writes.size.get(trace);
        if (!size || size[0] > perSession || size[1] > total) throw new Error('Unexpected tuple capacity');
      } : trace => {
        const size = writes.size.get(trace);
        if (!size || size.own > perSession || size.total > total) throw new Error('Unexpected named capacity');
      };
      const commit = db.transaction(rows => {
        const first = rows[0];
        writes.touch.run(first.trace, first.owner, 0, Number(first.kind !== 'session.opened'), 0);
        for (const r of rows) writes.append.run(r.trace, r.id, r.run, r.attempt, r.purpose,
          r.kind, r.at, r.journal, r.payload, r.meter, null, r.bytes);
        const start = performance.now();
        capacity(first.trace);
        readMs += performance.now() - start;
      });
      commit(opening);
      const [{ trace, bytes }] = opening;
      assert.deepEqual(writes.size.get(trace), tuple ? [bytes, bytes] : { own: bytes, total: bytes });
      readMs = 0;
      const start = performance.now();
      for (const group of groups) commit(group);
      durationMs = performance.now() - start;
      db.close();
      includingCloseMs = performance.now() - start;
    } finally { if (db.open) db.close(); }
    const checked = verify(trial.dataDir, 'v1', batches);
    assert.equal(checked.physicalRows, timing.rows);
    return { readMs, durationMs, includingCloseMs };
  } finally { trial.dispose(); }
}

const warm = { named: measure(false), tuple: measure(true) };
const results = [];
for (let i = 0; i < pairs; i++) {
  const order = i % 2 ? ['tuple', 'named'] : ['named', 'tuple'];
  const entry = { order };
  for (const name of order) entry[name] = measure(name === 'tuple');
  results.push(entry);
}
const median = values => {
  const a = [...values].sort((a, b) => a - b);
  return (a[pairs / 2 - 1] + a[pairs / 2]) / 2;
};
const summary = Object.fromEntries(Object.keys(warm.named).map(key => {
  const delta = results.map(row => row.tuple[key] - row.named[key]);
  return [key, { named: median(results.map(row => row.named[key])), tuple: median(results.map(row => row.tuple[key])),
    delta: median(delta), faster: delta.filter(v => v < 0).length }];
}));
console.log(JSON.stringify({ source: 'offline-writer', node: process.version, platform: process.platform, pairs,
  workload, fingerprint: timing.fingerprint, rows: timing.rows, transactions: groups.length, summary, warm, results }, null, 2));
