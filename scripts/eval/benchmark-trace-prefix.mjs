#!/usr/bin/env node
/** Offline comparison against a trusted local commit. Substitute only the
 * changed executable modules. Keep the current workload and all other code,
 * database settings and checks identical. No checkout, fetch or API call. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = new URL('../../', import.meta.url);
const host = 'apps/server/src/observability/trace-messages.ts';
const database = 'apps/server/src/observability/trace-database.ts';
const runtime = 'packages/runtime/src/provider/observe.ts';
const built = 'packages/runtime/dist/provider/observe.js';
const hash = value => createHash('sha256').update(value).digest('hex');
const control = new URL(import.meta.url).searchParams.get('control');
if (control) {
  // Preload the control before starting the inventory's own clock.
  const sources = JSON.parse(readFileSync(new URL(control)));
  const files = new Map([host, database, built].map(file => [new URL(file, root).href, sources[file]]));
  const loaded = new Set();
  registerHooks({ load(url, context, next) {
    if (!files.has(url)) return next(url, context);
    loaded.add(url);
    return { format: url.endsWith('.ts') ? 'module-typescript' : 'module', source: files.get(url), shortCircuit: true };
  } });
  process.once('beforeExit', () => assert.equal(loaded.size, files.size));
} else {
  await benchmark();
}

async function benchmark() {
  const args = process.argv.slice(2);
  const get = name => args.find(a => a.startsWith('--' + name + '='))?.slice(name.length + 3);
  assert.ok(args.every(a => /^--(?:base=[0-9a-f]{40}|out=.+|sheets=\d+|cycles=\d+)$/.test(a)));
  assert.equal(new Set(args.map(a => a.split('=')[0])).size, args.length);
  const base = get('base'), cycles = Number(get('cycles') ?? 1), sheets = Number(get('sheets') ?? 26);
  assert.ok(base, 'Provide --base=<trusted local commit SHA>');
  assert.ok(Number.isSafeInteger(cycles) && cycles > 0 && cycles <= 5);
  assert.ok(Number.isSafeInteger(sheets) && sheets > 0 && sheets <= 26);
  const before = file => execFileSync('git', ['--no-lazy-fetch', 'show', base + ':' + file], {
    cwd: root, windowsHide: true, encoding: 'utf8',
  });
  const current = file => readFileSync(new URL(file, root), 'utf8');
  const ts = await import('typescript');
  const compile = source => ts.transpileModule(source, { fileName: 'observe.mts', compilerOptions: {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, verbatimModuleSyntax: true,
  } }).outputText;
  assert.ok(compile(current(runtime)) === current(built), 'Build the current Runtime before comparing');
  const dir = resolve(get('out') ?? join('output', 'trace-prefix-' + randomUUID()));
  mkdirSync(dirname(dir), { mode: 0o700, recursive: true });
  mkdirSync(dir, { mode: 0o700 });
  const save = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 });
  // Keep the compiler and git subprocesses outside the measured child.
  const sources = { [host]: before(host), [database]: before(database), [built]: compile(before(runtime)) };
  const versions = Object.fromEntries([host, database, built].map(file => [file,
    { before: hash(sources[file]), current: hash(current(file)) }]));
  save('control.json', sources);
  const preload = new URL(import.meta.url);
  preload.searchParams.set('control', pathToFileURL(join(dir, 'control.json')).href);
  const audit = fileURLToPath(new URL('./audit-endurance.ts', import.meta.url));
  let stimulus, retained;
  function run(i, variant) {
    const out = join(dir, i + '-' + variant), mode = variant === 'off' ? 'off' : 'metadata';
    const hook = variant === 'before' ? ['--import=' + preload.href] : [];
    const result = spawnSync(process.execPath, [...hook, audit, '--out=' + out, '--measure=' + mode, '--sheets=' + sheets],
      { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
    assert.equal(result.status, 0, 'Inventory failed');
    const data = JSON.parse(readFileSync(join(out, 'result.json')));
    assert.equal(data.measure, mode);
    assert.equal(data.calls, 24 * sheets);
    assert.equal(data.slices.length, sheets);
    const seen = { shapes: hash(readFileSync(join(out, 'traffic.json'))), lock: data.lockDigest,
      calls: data.calls, bytes: data.bytes, units: data.fixtureUnits, reports: data.slices.map(s => s.report) };
    stimulus ??= seen;
    assert.deepEqual(seen, stimulus);
    const last = data.slices.at(-1);
    if (mode === 'metadata') {
      const rows = data.slices.map(s => [s.first, s.through, s.rows, s.runRows, s.retainedCalls, s.retainedTokens]);
      retained ??= rows;
      assert.deepEqual(rows, retained);
      for (const s of data.slices) {
        assert.equal(s.dropped + s.removed, 0);
        assert.deepEqual(s.gaps, []);
        assert.deepEqual(s.runGaps, []);
      }
      assert.equal(last.retainedCalls, data.calls);
      assert.equal(last.retainedTokens, data.fixtureUnits);
    }
    return { run: data.slices.reduce((sum, row) => sum + row.runMs, 0), elapsed: data.elapsedMs, rows: last.rows };
  }
  const orders = [['off', 'before', 'current'], ['current', 'before', 'off'], ['before', 'off', 'current'],
    ['current', 'off', 'before'], ['before', 'current', 'off'], ['off', 'current', 'before']];
  const measured = [], started = new Date().toISOString();
  let warm;
  for (let i = 0; i <= cycles * orders.length; i++) {
    const order = i ? orders[(i - 1) % orders.length] : orders[1];
    const row = { order };
    for (const id of order) row[id] = run(i, id);
    if (i) measured.push(row); else warm = row;
    console.log(JSON.stringify({ i, ...row }));
  }
  const compare = (a, b, window) => {
    const left = measured.map(r => r[a][window]), right = measured.map(r => r[b][window]);
    const change = right.map((x, i) => 100 * (x / left[i] - 1));
    const first = i => measured[i].order.indexOf(a) < measured[i].order.indexOf(b);
    return { leftMs: median(left), rightMs: median(right), pairedMs: median(right.map((x, i) => x - left[i])),
      pairedPct: median(change), minPct: Math.min(...change), maxPct: Math.max(...change),
      leftFirstPct: median(change.filter((_, i) => first(i))), rightFirstPct: median(change.filter((_, i) => !first(i))),
      faster: change.filter(x => x < 0).length };
  };
  const summary = { pairs: measured.length, run: compare('before', 'current', 'run'),
    includingQueries: compare('before', 'current', 'elapsed'), beforeVsOff: compare('off', 'before', 'run'),
    currentVsOff: compare('off', 'current', 'run') };
  save('comparison.json', { source: 'offline', started, node: process.version, platform: process.platform,
    base, versions, sheets, stimulus, retained, warm, measured, summary });
  console.log(JSON.stringify(summary));
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b), i = Math.floor(values.length / 2);
  return (sorted[i] + sorted[values.length - 1 - i]) / 2;
}
