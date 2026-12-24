/** Offline measurement, no sleep-based delays. Run with Node after building the Runtime. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { arch, cpus, release } from 'node:os';
import { linkJournal } from '../../packages/runtime/dist/index.js';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { createHttpServer } from '../../apps/server/src/http.ts';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { fixture } from './run-case.ts';
import { run, type Timing } from './audit-long-session.ts';

const percent = (n: number) => Math.round(n * 10000) / 100;
function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const p50 = sorted.length % 2 ? sorted[middle]! : (sorted[middle]! + sorted[middle - 1]!) / 2;
  return { n: values.length, p50, p95: sorted[Math.ceil(sorted.length * .95) - 1]!,
    min: sorted[0]!, max: sorted.at(-1)! };
}

// Seed the business and diagnostic stores through their normal writers. Read a middle run
// with unrelated records before and after it, using the same authenticated local HTTP router.
async function queryScale() {
  const dir = fixture({ id: 'scale', files: {}, prompt: '', answer: '', replay: [] });
  try {
    const { dataDir, workspace } = dir;
    const db = await openHarnessStore({ dataDir });
    try {
      const { sessionId } = await db.store.createSession({ cwd: workspace, title: 'Read scale' });
      const runs = 1000, target = 501;
      const traces = new TraceStore(dataDir);
      try {
        traces.record({ sessionId }, 'session.opened', () => ({ origin: 'local' }));
        for (let n = 1; n <= runs; n++) {
          const runId = 'run-' + n, requestId = 'req-' + n, at = 10000 + n * 3;
          const base = { runId, sessionId };
          assert.equal((await db.store.reserveRun({ ...base, requestId, at })).kind, 'created');
          linkJournal(traces, await db.store.appendEvent({ ...base, at, id: 'u' + n, type: 'message.user', requestId,
            message: { role: 'user', content: 'input-' + n } }));
          linkJournal(traces, await db.store.appendEvent({ ...base, at: at + 1, id: 'a' + n,
            type: 'message.assistant', usage: null, message: {
              role: 'assistant', content: 'answer-' + n, toolCalls: [], reasoning: '', finishReason: 'stop',
            } }));
          linkJournal(traces, await db.store.appendEvent({ ...base, at: at + 2, id: 's' + n, type: 'run.status',
            status: 'completed', reason: 'completed', error: null, finishReason: 'stop' }));
        }
      } finally { traces.close(); }
      let hydrated = 0, queries = 0;
      const original = db.store.listEvents.bind(db.store);
      db.store.listEvents = async options => {
        const rows = await original(options);
        assert.ok(rows.every(r => r.event.runId === 'run-' + target), 'Unexpected unrelated hydration');
        hydrated += rows.length;
        queries++;
        return rows;
      };
      const service = createHarnessService({
        store: db.store, dataDir, defaultWorkspace: workspace,
        settings: new SettingsStore({ dataDir, environment: {} }),
        providerFactory: () => { throw new Error('Unexpected model invocation'); },
        memory: { initialConfig: { enabled: false, use: false, generate: false }, modelFactory: () => null, environment: {} },
      });
      try {
        const app = createHttpServer({ service });
        try {
          const total = await service.getTrace({ sessionId });
          assert.equal(total.rows, 3 * runs + 1);
          const runId = 'run-' + target;
          const results = [];
          for (const family of ['observability/runs/', 'trace/runs/', 'trace/events?runId=', 'trace/export?runId=']) {
            const warm: number[] = [];
            let firstMs = 0;
            const expected = family.startsWith('observability') ? 3 : 0;
            for (let i = 0; i <= 30; i++) {
              hydrated = queries = 0;
              const start = performance.now();
              const res = await app.inject({
                method: 'GET', url: '/api/sessions/' + sessionId + '/' + family + runId,
                headers: { host: '127.0.0.1:4317' },
              });
              const ms = performance.now() - start;
              assert.equal(res.statusCode, 200);
              const data = res.json();
              if (data.events) {
                assert.equal(data.events.length, 3);
                assert.deepEqual(data.events.map((e: { journalSeq: number }) => e.journalSeq),
                  [target * 3 - 2, target * 3 - 1, target * 3]);
              } else assert.equal((data.diagnostics ?? data).rows, 3);
              assert.equal(hydrated, expected);
              if (i === 0) firstMs = ms; else warm.push(ms);
            }
            results.push({ family, hydrated, queries, firstMs, hotMs: stats(warm), samplesMs: warm });
          }
          return { runs, target, business: runs * 3, diagnostic: total.rows, results };
        } finally { await app.close(); }
      } finally { await service.close(); }
    } finally { db.close(); }
  } finally { dir.dispose(); }
}

async function measure(mode: Timing['mode']) {
  const t: Timing = { mode, durationMs: 0, exportMs: 0, rows: 0, exported: 0, database: 0, wal: 0, shm: 0, fingerprint: '' };
  const workload = await run('last', undefined, true, t);
  return { ...t, workload };
}
async function pairs(n: number) {
  const warm = [await measure('off'), await measure('metadata')];
  type Sample = Awaited<ReturnType<typeof measure>>;
  const results: { order: readonly string[]; off: Sample; on: Sample; deltaMs: number; change: number }[] = [];
  const fingerprint = warm[0]!.fingerprint;
  assert.equal(warm[1]!.fingerprint, fingerprint);
  for (let i = 0; i < n; i++) {
    const order = i % 2 ? ['metadata', 'off'] as const : ['off', 'metadata'] as const;
    const left = await measure(order[0]);
    const right = await measure(order[1]);
    const [off, on] = i % 2 ? [right, left] : [left, right];
    assert.equal(off.fingerprint, fingerprint);
    assert.equal(on.fingerprint, fingerprint);
    assert.deepEqual(on.workload, off.workload);
    results.push({ order, off, on, deltaMs: on.durationMs - off.durationMs, change: on.durationMs / off.durationMs - 1 });
  }
  const collect = (mode: 'off' | 'on', k: keyof Pick<Timing,
    'durationMs' | 'exportMs' | 'database' | 'wal' | 'shm' | 'rows' | 'exported'>) => stats(results.map(p => p[mode][k]));
  const offMs = collect('off', 'durationMs'), onMs = collect('on', 'durationMs');
  const paired = stats(results.map(p => p.change));
  return {
    workload: results[0]!.on.workload, offMs, onMs, exportMs: collect('on', 'exportMs'),
    databaseBytesAfterClose: collect('on', 'database'), liveWalBytes: collect('on', 'wal'), liveShmBytes: collect('on', 'shm'),
    rows: collect('on', 'rows'), exportBytes: collect('on', 'exported'),
    extraMs: stats(results.map(p => p.deltaMs)), pairedMedianPct: percent(paired.p50),
    medianRatioPct: percent(onMs.p50 / offMs.p50 - 1), warm, results,
  };
}

const iterations = Number(process.argv.find(a => a.startsWith('--pairs='))?.split('=')[1] ?? 10);
assert.ok(Number.isInteger(iterations) && iterations >= 1 && iterations <= 100);
const saved = globalThis.fetch;
try {
  globalThis.fetch = async () => { throw new Error('Network disabled'); };
  const result = { id: randomUUID(), type: 'offline', started: new Date().toISOString(),
    node: process.version, platform: process.platform, arch: arch(), os: release(), cpu: cpus()[0]?.model,
    window: 'submit to idle, no model/network or deliberate sleep; snapshot export and fixture setup excluded',
    scale: process.argv.includes('--skip-scale') ? null : await queryScale(),
    runs: await pairs(iterations) };
  console.log(JSON.stringify(result, null, 2));
} finally { globalThis.fetch = saved; }
