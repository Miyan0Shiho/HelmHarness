#!/usr/bin/env node
/** Rebuild every synthetic inventory manifest with reuse disabled, then check
 * the original and optimized JSON bytes. This instrumented run is not a paired
 * benchmark. No provider, user database or historical captures are accepted. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { maxRowBytes } from '../../apps/server/src/observability/trace-compression.ts';
import { MessageMemo } from '../../apps/server/src/observability/trace-messages.ts';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';

const args = process.argv.slice(2);
assert.ok(args.every(s => /^(?:--out=.+|--sheets=\d+)$/.test(s)));
assert.equal(new Set(args.map(s => s.split('=')[0])).size, args.length);
const sheets = Number(args.find(s => s.startsWith('--sheets='))?.slice(9) ?? 26);
assert.ok(Number.isSafeInteger(sheets) && sheets > 0 && sheets <= 26);
const selected = args.find(s => s.startsWith('--out='))?.slice(6);
const out = resolve(selected ?? join('output', 'encoding-' + randomUUID()));
mkdirSync(dirname(out), { recursive: true, mode: 0o700 });

const kinds = ['model.requested', 'transport.dispatched', 'transport.forwarded'];
const phases = Object.fromEntries(kinds.map(k => [k, { calls: 0, fieldsMs: 0, directMs: 0, hits: 0 }]));
const forward = { viaWireMs: 0, viaChunksMs: 0 };
const json = { reused: 0, bytes: 0, reuseMs: 0, fullMs: 0 };
const compression = { 1: { rows: 0, bytes: 0, ms: 0 }, 3: { rows: 0, bytes: 0, ms: 0 } };
let mismatches = 0;
const originalRecord = TraceStore.prototype.record;
const originalSerialize = MessageMemo.prototype.serialize;

TraceStore.prototype.record = function (scope, kind, factory) {
  if (!kinds.includes(kind)) return originalRecord.call(this, scope, kind, factory);
  const phase = phases[kind];
  return originalRecord.call(this, scope, kind, encoder => {
    const { metadataWire, ...chunks } = encoder;
    const { metadataChunk: _, ...plain } = chunks;
    let hit = false;
    const instrumented = !metadataWire ? encoder : { ...encoder, metadataWire(tag, render) {
      let rendered = false;
      const result = metadataWire(tag, () => { rendered = true; return render(); });
      if (!rendered) { phase.hits++; hit = true; }
      return result;
    } };
    const t0 = performance.now();
    const actual = factory(instrumented);
    const t1 = performance.now();
    const direct = factory(plain);
    phase.directMs += performance.now() - t1;
    phase.fieldsMs += t1 - t0;
    phase.calls++;
    // Transport elapsed time advances each time a projection is built.
    const expected = JSON.stringify({ ...direct, elapsedMs: 0 });
    if (JSON.stringify({ ...actual, elapsedMs: 0 }) !== expected) mismatches++;
    // The previous writer already reused chunks. Isolate exact-body reuse
    // from that earlier optimization on the very same forwarded messages.
    if (hit) {
      const start = performance.now();
      const viaChunks = factory(chunks);
      forward.viaChunksMs += performance.now() - start;
      forward.viaWireMs += t1 - t0;
      if (JSON.stringify({ ...viaChunks, elapsedMs: 0 }) !== expected) mismatches++;
    }
    return actual;
  });
};

MessageMemo.prototype.serialize = function (row) {
  const t0 = performance.now();
  const reused = originalSerialize.call(this, row);
  const t1 = performance.now();
  const full = JSON.stringify(row);
  const t2 = performance.now();
  const expected = Buffer.from(full);
  if (reused) {
    json.reused++;
    json.bytes += reused.byteLength;
    json.reuseMs += t1 - t0;
    json.fullMs += t2 - t1;
    if (!reused.equals(expected)) mismatches++;
  }
  if (expected.length >= 8192 && expected.length <= maxRowBytes) {
    for (const quality of compression[1].rows % 2 ? [1, 3] : [3, 1]) {
      const totals = compression[quality];
      const start = performance.now();
      const body = brotliCompressSync(expected, {
        params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_LGWIN]: 19 },
      });
      totals.ms += performance.now() - start;
      totals.bytes += body.byteLength;
      totals.rows++;
      if (!brotliDecompressSync(body, { maxOutputLength: expected.length }).equals(expected)) mismatches++;
    }
  }
  return reused;
};

const argv = process.argv;
try {
  process.argv = [...argv.slice(0, 2), '--out=' + out, '--measure=metadata', '--sheets=' + sheets];
  await import('./audit-endurance.ts');
} finally {
  process.argv = argv;
  TraceStore.prototype.record = originalRecord;
  MessageMemo.prototype.serialize = originalSerialize;
}
const result = JSON.parse(readFileSync(join(out, 'result.json')));
const last = result.slices.at(-1);
assert.equal(result.calls, 24 * sheets);
assert.equal(last.retainedCalls, result.calls);
assert.equal(last.retainedTokens, result.fixtureUnits);
assert.deepEqual(last.gaps, []);
for (const phase of Object.values(phases)) assert.equal(phase.calls, result.calls);
assert.equal(mismatches, 0);
assert.ok(json.reused && compression[1].rows && phases['transport.forwarded'].hits);
const shapes = createHash('sha256').update(readFileSync(join(out, 'traffic.json'))).digest('hex');
const report = { source: 'offline', node: process.version, platform: process.platform, sheets,
  calls: result.calls, rows: last.rows, shapes, phases, forward, json, compression, mismatches };
writeFileSync(join(out, 'encoding.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify(report));
