#!/usr/bin/env node
/** Isolate projection cost on identical synthetic inputs. Replay each manifest
 * into two independent metadata encoders, alternating order. Only the product
 * projection reaches storage. Do not use this instrumented run for latency. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { MessageMemo } from '../../apps/server/src/observability/trace-messages.ts';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';

const args = process.argv.slice(2);
assert.ok(args.every(s => /^(?:--out=.+|--sheets=\d+)$/.test(s)));
assert.equal(new Set(args.map(s => s.split('=')[0])).size, args.length);
const sheets = Number(args.find(s => s.startsWith('--sheets='))?.slice(9) ?? 26);
assert.ok(Number.isSafeInteger(sheets) && sheets > 0 && sheets <= 26);
const out = resolve(args.find(s => s.startsWith('--out='))?.slice(6) ?? join('output', 'prefix-' + randomUUID()));
mkdirSync(dirname(out), { recursive: true, mode: 0o700 });

const { attach } = MessageMemo.prototype;
const { record } = TraceStore.prototype;
const peers = new WeakMap(), encoders = new WeakMap();
const kinds = ['model.requested', 'transport.dispatched', 'transport.forwarded'];
const byKind = Object.fromEntries(kinds.map(kind => [kind, []]));
const prefix = { lookups: 0, hits: 0, rows: 0, offers: 0 };
const blocks = { chunks: 0, prefix: 0 };
function instrument(e, mode) {
  const { metadataChunk } = e;
  e.metadataChunk = (...args) => {
    blocks[mode]++;
    return metadataChunk(...args);
  };
}
MessageMemo.prototype.attach = function (...args) {
  const current = attach.apply(this, args);
  if (!peers.has(this)) peers.set(this, new MessageMemo());
  const { metadataPrefix: _, ...plain } = attach.apply(peers.get(this), args);
  encoders.set(current, plain);
  instrument(current, 'prefix');
  instrument(plain, 'chunks');
  if (current.metadataPrefix) {
    const { read, offer } = current.metadataPrefix;
    current.metadataPrefix.read = digest => {
      const rows = read(digest);
      prefix.lookups++;
      if (rows) { prefix.hits++; prefix.rows += rows.length; }
      return rows;
    };
    current.metadataPrefix.offer = (...xs) => { prefix.offers++; offer(...xs); };
  }
  return current;
};

TraceStore.prototype.record = function (scope, kind, factory) {
  if (!kinds.includes(kind)) return record.call(this, scope, kind, factory);
  return record.call(this, scope, kind, current => {
    const samples = byKind[kind];
    const first = samples.length % 2 ? 'prefix' : 'chunks';
    const times = { first }, fields = {};
    for (const name of first === 'prefix' ? ['prefix', 'chunks'] : ['chunks', 'prefix']) {
      const encoder = name === 'prefix' ? current : encoders.get(current);
      const t = performance.now();
      fields[name] = factory(encoder);
      times[name] = performance.now() - t;
    }
    // Timing advances between calls. All other fields, including order and
    // full-wire byte counts, must have exactly the same JSON representation.
    const normalized = row => JSON.stringify({ ...row, elapsedMs: 0 });
    assert.ok(normalized(fields.prefix) === normalized(fields.chunks), 'Manifest mismatch');
    samples.push(times);
    return fields.prefix;
  });
};

const argv = process.argv, fetch = globalThis.fetch;
try {
  globalThis.fetch = async () => { throw new Error('No network in this measurement'); };
  process.argv = [...argv.slice(0, 2), '--out=' + out, '--measure=metadata', '--sheets=' + sheets];
  await import('./audit-endurance.ts');
} finally {
  process.argv = argv;
  globalThis.fetch = fetch;
  MessageMemo.prototype.attach = attach;
  TraceStore.prototype.record = record;
}

function totals(samples) {
  const sum = side => samples.reduce((total, row) => total + row[side], 0);
  return { n: samples.length, chunksMs: sum('chunks'), prefixMs: sum('prefix'),
    faster: samples.filter(row => row.prefix < row.chunks).length };
}
const result = JSON.parse(readFileSync(join(out, 'result.json')));
const last = result.slices.at(-1);
assert.equal(result.calls, 24 * sheets);
assert.equal(last.retainedCalls, result.calls);
assert.equal(last.retainedTokens, result.fixtureUnits);
assert.deepEqual(last.gaps, []);
for (const samples of Object.values(byKind)) assert.equal(samples.length, result.calls);
if (sheets > 1) assert.ok(prefix.hits && blocks.prefix < blocks.chunks);
const shapes = createHash('sha256').update(readFileSync(join(out, 'traffic.json'))).digest('hex');
const report = { source: 'offline-instrumented', node: process.version, platform: process.platform, sheets,
  shapes, calls: result.calls, rows: last.rows, prefix, blocks, phases: Object.fromEntries(
    Object.entries(byKind).map(([kind, samples]) => [kind, { ...totals(samples),
      chunksFirst: totals(samples.filter(row => row.first === 'chunks')),
      prefixFirst: totals(samples.filter(row => row.first === 'prefix')) }])) };
writeFileSync(join(out, 'prefix.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify(report));
