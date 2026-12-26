#!/usr/bin/env node
/** Nested writer spans and sampled stacks on the synthetic inventory only.
 * Keep counts and module/function labels. Do not write raw inspector profiles. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { createRequire, registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const args = process.argv.slice(2);
assert.ok(args.every(s => /^(?:--out=.+|--sheets=\d+|--checkpoints)$/.test(s)));
assert.equal(new Set(args.map(s => s.split('=')[0])).size, args.length);
const probe = args.includes('--checkpoints');
const sheets = Number(args.find(s => s.startsWith('--sheets='))?.slice(9) ?? 26);
assert.ok(Number.isSafeInteger(sheets) && sheets > 0 && sheets <= 26);
const out = resolve(args.find(s => s.startsWith('--out='))?.slice(6) ?? join('output', 'metadata-' + randomUUID()));
mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
const root = new URL('../../apps/server/src/observability/', import.meta.url).href;
const sqlite = createRequire(new URL('../../apps/server/package.json', import.meta.url))('better-sqlite3').prototype;
const totals = {}, byKind = {};
const transactions = [];
let probeMs = 0;
let active;
function add(name, n = 1) {
  if (!active) return;
  totals[name] = (totals[name] ?? 0) + n;
  active[name] = (active[name] ?? 0) + n;
}
function measure(name, fn, self, args) {
  if (!active) return fn.apply(self, args);
  const start = performance.now();
  try { return fn.apply(self, args); } finally { add(name + 'Ms', performance.now() - start); }
}

// Wrap the three exports only at the writer's import site. Recursive policy
// checks, reads and statement internals keep their original implementations.
const hooks = { 'trace-policy.ts': 'checkFields', 'trace-compression.ts': 'packRow', 'trace-meter.ts': 'meterPayload' };
globalThis.measureMetadata = measure;
const loader = registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (context.parentURL === root + 'trace-store.ts' && result.url.startsWith(root)
      && Object.hasOwn(hooks, result.url.slice(root.length))) result.url += '?spans';
    return result;
  },
  load(url, context, next) {
    if (!url.startsWith(root) || !url.endsWith('?spans')) return next(url, context);
    const file = url.slice(0, -6), name = hooks[file.slice(root.length)], path = JSON.stringify(file);
    const source = 'export * from ' + path + '; import * as m from ' + path + ';' +
      'export const ' + name + '=(...args)=>globalThis.measureMetadata("' + name + '",m.' + name + ',null,args);';
    return { format: 'module', source, shortCircuit: true };
  },
});
const { TraceStore } = await import(root + 'trace-store.ts');
const { MessageMemo } = await import(root + 'trace-messages.ts');
const { record } = TraceStore.prototype;
const { transaction } = sqlite;
const { serialize, attach } = MessageMemo.prototype;
const manifests = new Set(['model.requested', 'transport.dispatched', 'transport.forwarded']);
TraceStore.prototype.record = function (scope, kind, fields) {
  if (active) return record.call(this, scope, kind, fields);
  active = byKind[manifests.has(kind) ? kind : 'other'] ??= {};
  add('records');
  try {
    return measure('record', record, this, [scope, kind, e => measure('fields', fields, undefined, [e])]);
  } finally { active = undefined; }
};
sqlite.transaction = function (fn) {
  if (!this.name.endsWith('diagnostics.sqlite')) return transaction.call(this, fn);
  const db = this;
  const wrapped = transaction.call(this, function (...args) { return measure('callback', fn, this, args); });
  return new Proxy(wrapped, { apply(target, self, args) {
    add('transactions');
    if (!probe || !Array.isArray(args[0]) || !args[0][0]?.row) return measure('transaction', target, self, args);
    // NOOP reads WAL status without requesting a checkpoint. Sample only
    // after commit and keep the probe's own cost outside the transaction.
    const start = performance.now();
    const result = measure('transaction', target, self, args);
    const end = performance.now();
    const [{ log, checkpointed, busy }] = db.pragma('wal_checkpoint(NOOP)');
    transactions.push({ kind: args[0].at(-1).row.kind, ms: end - start, log, checkpointed, busy });
    probeMs += performance.now() - end;
    return result;
  } });
};

function checkpointReport() {
  // This fixture has a single writer and no concurrent readers. A partial
  // checkpoint or busy connection makes the classification inconclusive.
  assert.ok(transactions.length && transactions.every(t =>
    t.busy === 0 && t.log > 0 && (t.checkpointed === 0 || t.checkpointed === t.log)));
  const describe = rows => {
    const ms = rows.map(r => r.ms).sort((a, b) => a - b);
    return { count: ms.length, totalMs: ms.reduce((a, b) => a + b, 0), over30: ms.filter(t => t > 30).length,
      p95Ms: ms[Math.ceil(ms.length * .95) - 1] ?? null };
  };
  const split = rows => ({ checkpoint: describe(rows.filter(t => t.checkpointed)),
    ordinary: describe(rows.filter(t => !t.checkpointed)) });
  return { probeMs, batches: split(transactions), returns: split(transactions.filter(t => t.kind === 'tool.returned')) };
}
MessageMemo.prototype.serialize = function (...args) {
  const result = measure('serialize', serialize, this, args);
  if (result) add('prefixBuffers');
  return result;
};
MessageMemo.prototype.attach = function (...args) {
  const encoder = attach.apply(this, args);
  for (const name of ['metadataChunk', 'metadataWire']) {
    const original = encoder[name];
    if (!original) continue;
    encoder[name] = (...inputs) => {
      const render = inputs.pop();
      let hit = true;
      inputs.push(() => { hit = false; return render(); });
      const result = measure(name, original, encoder, inputs);
      add(name + 'Calls');
      if (hit) add(name + 'Hits');
      return result;
    };
  }
  return encoder;
};

function samples(profile) {
  const nodes = new Map(profile.nodes.map(n => [n.id, n])), parents = new Map();
  for (const n of profile.nodes) for (const child of n.children ?? []) parents.set(child, n.id);
  const label = frame => (frame.functionName || 'anonymous').slice(0, 64) + '@' +
    frame.url.split('/').slice(-2).join('/').slice(-64) + ':' + (frame.lineNumber + 1);
  const self = new Map(), inclusive = new Map();
  const increment = (dict, k) => dict.set(k, (dict.get(k) ?? 0) + 1);
  let records = 0;
  for (const id of profile.samples) {
    const frames = [];
    for (let p = id; p; p = parents.get(p)) frames.push(nodes.get(p).callFrame);
    if (!frames.some(f => f.functionName === 'record' && f.url.endsWith('/observability/trace-store.ts'))) continue;
    records++;
    increment(self, label(frames[0]));
    for (const key of new Set(frames.map(label))) increment(inclusive, key);
  }
  const top = entries => [...entries].sort((a, b) => b[1] - a[1]).slice(0, 40);
  assert.ok(records);
  return { all: profile.samples.length, records, self: top(self), inclusive: top(inclusive) };
}

const argv = process.argv, fetch = globalThis.fetch;
const profiler = new Session();
profiler.connect();
let highlights, threadCpuUs;
try {
  globalThis.fetch = async () => { throw new Error('No network in this measurement'); };
  process.argv = [...argv.slice(0, 2), '--out=' + out, '--measure=metadata', '--sheets=' + sheets];
  await profiler.post('Profiler.enable');
  await profiler.post('Profiler.setSamplingInterval', { interval: 1000 });
  await profiler.post('Profiler.start');
  const start = process.threadCpuUsage();
  await import('./audit-endurance.ts');
  threadCpuUs = process.threadCpuUsage(start);
  const { profile } = await profiler.post('Profiler.stop');
  highlights = samples(profile);
} finally {
  profiler.disconnect();
  process.argv = argv;
  globalThis.fetch = fetch;
  sqlite.transaction = transaction;
  TraceStore.prototype.record = record;
  MessageMemo.prototype.attach = attach;
  MessageMemo.prototype.serialize = serialize;
  loader.deregister();
  delete globalThis.measureMetadata;
}

const result = JSON.parse(readFileSync(join(out, 'result.json')));
const last = result.slices.at(-1);
assert.equal(result.calls, 24 * sheets);
assert.equal(last.retainedCalls, result.calls);
assert.equal(last.retainedTokens, result.fixtureUnits);
assert.deepEqual(last.gaps, []);
assert.ok(totals.recordMs >= totals.transactionMs + totals.fieldsMs && totals.transactionMs >= totals.callbackMs);
assert.ok(totals.checkFieldsMs > 0 && totals.packRowMs > 0);
const shapes = createHash('sha256').update(readFileSync(join(out, 'traffic.json'))).digest('hex');
const report = { source: 'offline-instrumented', node: process.version, platform: process.platform, sheets,
  shapes, calls: result.calls, rows: last.rows, threadCpuUs, totals, byKind, highlights,
  ...(probe ? { checkpoints: checkpointReport() } : {}) };
writeFileSync(join(out, 'profile.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ shapes, totals, threadCpuUs, records: highlights.records }));
