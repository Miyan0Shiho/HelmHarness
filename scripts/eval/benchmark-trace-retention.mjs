#!/usr/bin/env node
/** A separate, deliberately capacity-limited replay of the 64-step fixture.
 * Compare only the diagnostic database module against a trusted local commit.
 * No existing database, API, trial rows or identity material are inputs. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import * as current from '../../apps/server/src/observability/trace-database.ts';
import { run } from './audit-long-session.ts';
import { fixture } from './run-case.ts';
import { collect } from './trace-batch-store.mjs';

const args = process.argv.slice(2);
assert.ok(args.every(a => /^--(?:base=[0-9a-f]{40}|pairs=\d+)$/.test(a)));
assert.equal(new Set(args.map(a => a.split('=')[0])).size, args.length);
const base = args.find(a => a.startsWith('--base='))?.slice(7);
assert.ok(base, 'Provide --base=<trusted local commit SHA>');
const pairs = Number(args.find(a => a.startsWith('--pairs='))?.slice(8) ?? 10);
assert.ok(Number.isInteger(pairs) && pairs >= 2 && pairs <= 50 && pairs % 2 === 0);
globalThis.fetch = async () => { throw new Error('Network disabled'); };

const root = new URL('../../', import.meta.url);
const path = 'apps/server/src/observability/trace-database.ts';
const control = new URL(path + '?retention=control', root);
const source = execFileSync('git', ['--no-lazy-fetch', 'show', base + ':' + path],
  { cwd: root, encoding: 'utf8', windowsHide: true });
const hook = registerHooks({ load(url, context, next) {
  return url === control.href ? { format: 'module-typescript', source, shortCircuit: true } : next(url, context);
} });
const before = await import(control.href).finally(() => hook.deregister());
const digest = value => createHash('sha256').update(value).digest('hex');
const versions = { base, before: digest(source), current: digest(readFileSync(new URL(path, root))) };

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
const rows = batches.flat();
assert.equal(timing.rows, rows.length);
assert.equal(workload.steps, 64);
const limits = { perSession: 256 * 1024, total: 1024 ** 3, metadataDays: 30, detailDays: 7 };
let bytes = rows.reduce((total, row) => total + row.bytes, 0), removed = 0;
while (bytes > limits.perSession) bytes -= rows[removed++].bytes;
assert.ok(removed > 0 && removed < rows.length);
const tail = rows.slice(removed).map((r, i) => [removed + i + 1, r.id, r.journal, r.payload, r.meter, r.bytes]);

function measure(api) {
  const trial = fixture({ id: 'retention', files: {}, prompt: '', answer: '', replay: [] });
  try {
    const db = api.openTraceDatabase(trial.dataDir, false);
    let checkMs = 0, writeMs;
    try {
      const writes = api.prepareWrites(db);
      const commit = db.transaction(batch => {
        const row = batch[0];
        writes.touch.run(row.trace, row.owner, 0, Number(row.kind !== 'session.opened'), 0);
        for (const r of batch) writes.append.run(r.trace, r.id, r.run, r.attempt, r.purpose,
          r.kind, r.at, r.journal, r.payload, r.meter, null, r.bytes);
        const start = performance.now();
        api.enforceCapacity(db, writes, row.trace, limits);
        checkMs += performance.now() - start;
      });
      commit(opening);
      checkMs = 0;
      const start = performance.now();
      for (const group of groups) commit(group);
      writeMs = performance.now() - start;
    } finally { db.close(); }
    const reopened = api.openTraceDatabase(trial.dataDir, true);
    try {
      assert.equal(reopened.pragma('integrity_check', { simple: true }), 'ok');
      assert.deepEqual(reopened.pragma('foreign_key_check'), []);
      const actual = reopened.prepare('SELECT seq,id,journal,payload,meter,bytes FROM observations ORDER BY seq').raw().all();
      assert.equal(actual.length, tail.length);
      for (let i = 0; i < tail.length; i++) assert.deepEqual(actual[i], tail[i]);
      assert.deepEqual(reopened.prepare('SELECT bytes,removed,capped,last_seq FROM sessions').get(),
        { bytes, removed, capped: 1, last_seq: rows.length });
      assert.equal(reopened.prepare('SELECT bytes FROM capacity').pluck().get(), bytes);
    } finally { reopened.close(); }
    return { checkMs, writeMs };
  } finally { trial.dispose(); }
}

const warm = { before: measure(before), current: measure(current) }, results = [];
for (let i = 0; i < pairs; i++) {
  const order = i % 2 ? ['current', 'before'] : ['before', 'current'];
  const row = { order };
  for (const variant of order) row[variant] = measure(variant === 'before' ? before : current);
  results.push(row);
}
function median(values) {
  values.sort((a, b) => a - b);
  return (values[pairs / 2 - 1] + values[pairs / 2]) / 2;
}
function compare(key) {
  const changes = results.map(r => r.current[key] / r.before[key] - 1);
  return {
    beforeMedian: median(results.map(r => r.before[key])), currentMedian: median(results.map(r => r.current[key])),
    pairedMedianPct: 100 * median(changes), faster: changes.filter(v => v < 0).length,
    minPct: 100 * Math.min(...changes), maxPct: 100 * Math.max(...changes),
  };
}
console.log(JSON.stringify({ source: 'offline-capped-replay', platform: process.platform, node: process.version, versions,
  workload, fingerprint: timing.fingerprint, transactions: groups.length, rows: rows.length, removed,
  retained: tail.length, retainedBytes: bytes, limits, pairs, checkMs: compare('checkMs'), writeMs: compare('writeMs'),
  warm, results }, null, 2));
