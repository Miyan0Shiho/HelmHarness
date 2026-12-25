#!/usr/bin/env node
/** Measure the same connected inventory with capture off/on in alternating
 * process order. Only timing between submit and observing completion is paired.
 * Approval polling, tool I/O and SDK encoding are real. No provider traffic. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const args = process.argv.slice(2);
const get = k => args.find(s => s.startsWith('--' + k + '='))?.slice(k.length + 3);
assert.ok(args.every(s => /^--(?:out=.+|sheets=\d+|pairs=\d+)$/.test(s)));
assert.equal(new Set(args.map(s => s.split('=')[0])).size, args.length);
const pairs = Number(get('pairs') ?? 10), sheets = Number(get('sheets') ?? 26);
assert.ok(Number.isSafeInteger(pairs) && pairs > 0 && pairs <= 50);
assert.ok(Number.isSafeInteger(sheets) && sheets > 0 && sheets <= 26);
const dir = resolve(get('out') ?? join(repo, 'output', 'paired-' + randomUUID()));
mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
mkdirSync(dir, { mode: 0o700 });
const command = join(repo, 'scripts/eval/audit-endurance.ts');
const sha = s => createHash('sha256').update(s).digest('hex');
const started = new Date().toISOString();
let stimulus = null;
function measure(label, mode) {
  const base = join(dir, label + '-' + mode);
  const run = spawnSync(process.execPath, [command, '--out=' + base, '--measure=' + mode, '--sheets=' + sheets], {
    cwd: repo, stdio: ['ignore', 'ignore', 'inherit'],
  });
  assert.equal(run.status, 0, 'Inventory failed');
  const info = JSON.parse(readFileSync(join(base, 'result.json')));
  const traffic = readFileSync(join(base, 'traffic.json'));
  assert.equal(info.measure, mode);
  assert.equal(info.calls, 24 * sheets);
  assert.equal(info.slices.length, sheets);
  assert.equal(info.snapshots.length, 0);
  const observed = { lock: info.lockDigest, shapes: sha(traffic), calls: info.calls, bytes: info.bytes,
    units: info.fixtureUnits, reports: info.slices.map(s => s.report) };
  if (!stimulus) stimulus = observed;
  else assert.deepEqual(observed, stimulus, 'Different requests or reports invalidate this comparison');
  const execution = info.slices.map(s => s.runMs), reads = info.slices.map(s => s.queryMs);
  return { ms: execution.reduce((a, b) => a + b), execution, reads,
    retained: info.slices.at(-1).retainedCalls, rows: info.slices.at(-1).rows };
}
function median(input) {
  const a = [...input].sort((a,b) => a-b), mid = Math.floor(a.length / 2);
  return (a[mid] + a[a.length - 1 - mid]) / 2;
}
function compare(off, on) {
  const change = on.map((v, i) => 100 * (v / off[i] - 1));
  return { offMs: median(off), onMs: median(on), pairedMedianPct: median(change),
    minPct: Math.min(...change), maxPct: Math.max(...change) };
}
const samples = [];
for (let i = 0; i <= pairs; i++) {
  const order = i % 2 ? ['off', 'metadata'] : ['metadata', 'off'];
  const entry = { order };
  for (const mode of order) entry[mode] = measure(i ? String(i) : 'warm', mode);
  console.log(JSON.stringify({ sample: i, offMs: entry.off.ms, onMs: entry.metadata.ms }));
  samples.push(entry);
}
const [warmup, ...timed] = samples;
const by = fn => compare(timed.map(p => fn(p.off)), timed.map(p => fn(p.metadata)));
const results = {
  started, node: process.version, platform: process.platform, source: 'offline', sheets, pairs, stimulus,
  window: 'Sum of submit-to-completion intervals. Includes approval polling. Excludes setup, queries, reopening and exports.',
  total: by(t => t.ms),
  perSheet: Array.from({ length: sheets }, (_, k) => ({
    sheet: k + 1, ...by(t => t.execution[k]),
    pairedQueriesOffMs: median(timed.map(p => p.off.reads[k])),
    pairedQueriesOnMs: median(timed.map(p => p.metadata.reads[k])),
  })),
  warmup, samples: timed,
};
writeFileSync(join(dir, 'comparison.json'), JSON.stringify(results, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ pairs, sheets, ...results.total }));
