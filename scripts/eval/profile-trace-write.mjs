#!/usr/bin/env node
/** Time nested spans of the unmodified, synchronous writer. The fixture runs on
 * temporary data only. Keep these instrumented pairs separate from acceptance. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';
import { run } from './audit-long-session.ts';

const args = process.argv.slice(2);
assert.ok(args.length <= 1 && args.every(s => /^--pairs=\d+$/.test(s)));
const pairs = Number(args[0]?.slice(8) ?? 10);
assert.ok(Number.isSafeInteger(pairs) && pairs >= 1 && pairs <= 50);
const sqlite = createRequire(new URL('../../apps/server/package.json', import.meta.url))('better-sqlite3').prototype;
const { transaction, prepare } = sqlite;
const { record } = TraceStore.prototype;
const savedFetch = globalThis.fetch;
let active = false;
let writing = false;
let sample;

function install() {
  globalThis.fetch = async () => { throw new Error('No network in this measurement'); };
  TraceStore.prototype.record = function (scope, kind, fields) {
    if (!active || writing) return record.call(this, scope, kind, fields);
    const start = performance.now();
    sample.records++;
    writing = true;
    try {
      return record.call(this, scope, kind, encoder => {
        const t = performance.now();
        try { return fields(encoder); } finally { sample.fieldsMs += performance.now() - t; }
      });
    } finally {
      writing = false;
      sample.recordMs += performance.now() - start;
    }
  };
  sqlite.prepare = function (...args) {
    if (active && this.name.endsWith('diagnostics.sqlite')) sample.prepares++;
    return prepare.apply(this, args);
  };
  sqlite.transaction = function (fn) {
    if (!this.name.endsWith('diagnostics.sqlite')) return transaction.call(this, fn);
    const wrapped = transaction.call(this, function (...args) {
      if (!writing) return fn.apply(this, args);
      const t = performance.now();
      try { return fn.apply(this, args); } finally { sample.callbackMs += performance.now() - t; }
    });
    // TraceStore commits via the default entry point. Preserve the original
    // function's deferred/immediate/exclusive variants for other users.
    return new Proxy(wrapped, { apply(target, context, args) {
      if (!writing) return Reflect.apply(target, context, args);
      const t = performance.now();
      sample.transactions++;
      try { return Reflect.apply(target, context, args); }
      finally { sample.transactionMs += performance.now() - t; }
    } });
  };
}

let expected;
async function measure(mode) {
  sample = { records: 0, prepares: 0, transactions: 0, scans: 0, recordMs: 0, fieldsMs: 0,
    transactionMs: 0, callbackMs: 0, scanMs: 0, auditMs: 0 };
  let start = 0;
  const timing = { mode, observe(phase) {
    if (phase === 'submit') active = true;
    if (phase === 'idle') active = false;
    if (phase === 'scan' || phase === 'audit') start = performance.now();
    if (phase === 'scanned') { sample.scanMs += performance.now() - start; sample.scans++; }
    if (phase === 'audited') sample.auditMs = performance.now() - start;
  } };
  const workload = await run('last', undefined, true, timing);
  const identity = { workload, fingerprint: timing.fingerprint };
  expected ??= identity;
  assert.deepEqual(identity, expected);
  assert.equal(sample.scans, workload.requests);
  assert.equal(active, false);
  assert.ok(sample.auditMs > 0);
  if (mode === 'metadata') {
    assert.ok(sample.records > 0 && sample.transactions > 0 && timing.rows > 0);
    assert.ok(sample.recordMs >= sample.transactionMs + sample.fieldsMs);
    assert.ok(sample.transactionMs >= sample.callbackMs);
  } else assert.equal(sample.transactions, 0);
  return { ...sample, durationMs: timing.durationMs, exportMs: timing.exportMs, rows: timing.rows,
    encodeAndQueueMs: sample.recordMs - sample.transactionMs - sample.fieldsMs,
    boundaryMs: sample.transactionMs - sample.callbackMs,
    remainderMs: timing.durationMs - sample.recordMs - sample.scanMs };
}

// A separate pass counts repeated public reference IDs. Keep neither input
// strings nor the IDs in the report, and leave the timed callbacks untouched.
async function repetition() {
  const counts = { calls: 0, empty: 0, repeated: 0, withinEvent: 0, chunks: 0 };
  const seen = new Set();
  TraceStore.prototype.record = function (scope, kind, fields) {
    if (!active) return record.call(this, scope, kind, fields);
    const current = new Set();
    function count(version, empty) {
      counts.calls++;
      if (empty) counts.empty++;
      if (seen.has(version)) counts.repeated++;
      if (current.has(version)) counts.withinEvent++;
      seen.add(version);
      current.add(version);
    }
    return record.call(this, scope, kind, e => fields({
      ...e,
      ref(value) {
        const id = e.ref(value);
        count(id, value === '');
        return id;
      },
      text(category, value) {
        const result = e.text(category, value);
        count(result.version, value === '');
        return result;
      },
      ...(e.metadataChunk ? { metadataChunk(...args) { counts.chunks++; return e.metadataChunk(...args); } } : {}),
    }));
  };
  const timing = { mode: 'metadata', observe(phase) {
    if (phase === 'submit') active = true;
    if (phase === 'idle') active = false;
  } };
  const workload = await run('last', undefined, true, timing);
  assert.deepEqual({ workload, fingerprint: timing.fingerprint }, expected);
  return counts;
}

const results = [];
let repetitions;
try {
  install();
  for (let i = 0; i <= pairs; i++) {
    const order = i === 0 || i % 2 ? ['off', 'metadata'] : ['metadata', 'off'];
    const row = { order };
    for (const mode of order) row[mode] = await measure(mode);
    if (i) results.push(row);
  }
  repetitions = await repetition();
} finally {
  TraceStore.prototype.record = record;
  sqlite.transaction = transaction;
  sqlite.prepare = prepare;
  globalThis.fetch = savedFetch;
}
function summarize(mode) {
  return Object.fromEntries(Object.keys(results[0].off).map(key => {
    const values = results.map(row => mode === 'delta' ? row.metadata[key] - row.off[key] : row[mode][key]);
    values.sort((a, b) => a - b);
    const p50 = (values[Math.floor((pairs - 1) / 2)] + values[Math.floor(pairs / 2)]) / 2;
    return [key, { p50, mean: values.reduce((a, b) => a + b, 0) / pairs }];
  }));
}
console.log(JSON.stringify({ source: 'offline-instrumented', platform: process.platform, node: process.version,
  ...expected, pairs, repetitions, off: summarize('off'), metadata: summarize('metadata'), delta: summarize('delta'), results }, null, 2));
