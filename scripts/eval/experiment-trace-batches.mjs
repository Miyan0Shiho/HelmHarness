#!/usr/bin/env node
/** Offline SQL replay of already encoded metadata. Only the built-in
 * synthetic workload is accepted. Keep generated databases out of version control. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { checkFailures, checkRunScope } from './trace-batch-checks.mjs';
import { collect, openTrial, verify } from './trace-batch-store.mjs';

const args = process.argv.slice(2);
assert.ok(args.every(s => /^--(?:out=.+|pairs=\d+)$/.test(s)), 'Only --out and --pairs are supported');
assert.equal(new Set(args.map(s => s.split('=')[0])).size, args.length);
const pairs = Number(args.find(s => s.startsWith('--pairs='))?.slice(8) ?? 4);
assert.ok(Number.isSafeInteger(pairs) && pairs >= 2 && pairs <= 12 && pairs % 2 === 0);
const root = resolve(args.find(s => s.startsWith('--out='))?.slice(6) ?? join('output', 'trace-batches-' + randomUUID()));
mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
mkdirSync(root, { mode: 0o700 });
const save = (file, value) => writeFileSync(join(root, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
globalThis.fetch = async () => { throw new Error('Network disabled'); };

const { run } = await import('./audit-long-session.ts');
const started = new Date().toISOString();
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
assert.equal(timing.rows, batches.flat().length);
assert.equal(workload.steps, 64);
const boundaries = {};
for (const group of groups) {
  const { kind } = group.at(-1);
  boundaries[kind] = (boundaries[kind] ?? 0) + 1;
}

// NOOP counts frames without initiating a checkpoint. The single writer
// restarts its WAL after a full checkpoint. Probe only the untimed warm-up.
function countFrames(db, commit) {
  const status = () => {
    const [{ busy, log, checkpointed }] = db.pragma('wal_checkpoint(NOOP)');
    assert.ok(!busy && log > 0 && (checkpointed === 0 || checkpointed === log));
    return { log, checkpointed };
  };
  let previous = status(), frames = 0, checkpoints = 0;
  assert.equal(previous.checkpointed, 0, 'Expected SQLite NOOP checkpoint support');
  for (const group of groups) {
    commit(group);
    const current = status();
    const added = current.log - (previous.checkpointed ? 0 : previous.log);
    assert.ok(added > 0);
    frames += added;
    if (current.checkpointed) checkpoints++;
    previous = current;
  }
  return { frames, checkpoints };
}

function measure(layout, round) {
  const dir = join(root, round + '-' + layout);
  const { db, commit } = openTrial(dir, layout);
  let measurement;
  try {
    commit(opening);
    if (!round) {
      const config = Object.fromEntries(['journal_mode', 'synchronous', 'page_size', 'wal_autocheckpoint',
        'journal_size_limit', 'secure_delete'].map(key => [key, db.pragma(key, { simple: true })]));
      measurement = { config, sqlite: db.prepare('SELECT sqlite_version()').pluck().get(), ...countFrames(db, commit) };
    } else {
      const start = performance.now();
      for (const group of groups) commit(group);
      const end = performance.now();
      db.close();
      const closed = performance.now();
      measurement = { writeMs: end - start, closeMs: closed - end, includingCloseMs: closed - start };
    }
  } finally { if (db.open) db.close(); }
  const checked = verify(dir, layout, batches, true);
  assert.equal(checked.steps, workload.steps);
  return { ...measurement, ...checked };
}

const warmup = { batch: measure('batch', 0), indexed: measure('indexed', 0), v1: measure('v1', 0) };
assert.deepEqual(warmup.v1.config, warmup.batch.config);
assert.deepEqual(warmup.v1.config, warmup.indexed.config);
const results = [];
for (let round = 1; round <= pairs; round++) {
  const order = round % 2 ? ['v1', 'batch'] : ['batch', 'v1'];
  const result = { order };
  for (const layout of order) result[layout] = measure(layout, round);
  results.push(result);
}
function summarize(key) {
  function median(values) {
    const a = [...values].sort((x, y) => x - y);
    return (a[pairs / 2 - 1] + a[pairs / 2]) / 2;
  }
  const changes = results.map(r => 100 * (r.batch[key] / r.v1[key] - 1));
  return {
    v1Ms: median(results.map(r => r.v1[key])), batchMs: median(results.map(r => r.batch[key])),
    deltaMs: median(results.map(r => r.batch[key] - r.v1[key])), pairedPct: median(changes),
    minPct: Math.min(...changes), maxPct: Math.max(...changes), faster: changes.filter(v => v < 0).length,
  };
}
const summary = { write: summarize('writeMs'), includingClose: summarize('includingCloseMs'), steps: summarize('stepMs') };
save('replay.json', { source: 'offline-sql-replay', started, node: process.version, platform: process.platform,
  workload, fingerprint: timing.fingerprint, transactions: groups.length, boundaries, warmup, pairs, results, summary });
console.log(JSON.stringify({ root, pairs, transactions: groups.length, summary }));
const failures = await checkFailures(root, batches);
const scale = await checkRunScope(root);
save('checks.json', { ...failures, scale });
console.log('Process boundaries, rollback and SQL run scope verified.');
