#!/usr/bin/env node
/** Controlled, offline localization check. Pause within the synchronous
 * observer, elsewhere before readiness or nowhere, in a randomized order.
 * The worker changes no persisted settings and exits after one inventory. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha } from '../trace/format.mjs';

const self = fileURLToPath(import.meta.url);
const code = realpathSync(join(dirname(self), '../trace'));
const repo = resolve(code, '../..');
const delayMs = 60;
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

async function worker(root) {
  const { TraceStore } = await import('../../apps/server/src/observability/trace-store.ts');
  const { ToolObservation } = await import('../../packages/runtime/dist/loop/tool-observation.js');
  const plan = Array.from({ length: 23 }, (_, i) => ['capture', 'other', 'short'][i % 3]);
  for (let i = plan.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [plan[i], plan[j]] = [plan[j], plan[i]];
  }
  save(join(root, 'assignments.json'), { delayMs, plan });
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const pause = () => Atomics.wait(wait, 0, 0, delayMs);
  const record = TraceStore.prototype.record, ready = ToolObservation.prototype.ready;
  let before = 0, after = 0;
  TraceStore.prototype.record = function (scope, kind, factory) {
    if (kind === 'tool.returned' && plan[before++] === 'capture') pause();
    return record.call(this, scope, kind, factory);
  };
  ToolObservation.prototype.ready = function (call) {
    assert.equal(before, after + 1, 'Expected serial execution');
    if (plan[after++] === 'other') pause();
    return ready.call(this, call);
  };
  const inventory = join(dirname(self), 'audit-endurance.ts');
  process.argv = [process.execPath, inventory, '--sheets=1', '--out=' + join(root, 'inventory')];
  await import('./audit-endurance.ts');
  assert.equal(before, plan.length);
  assert.equal(after, plan.length);
}

function run(args, input) {
  const result = spawnSync(process.execPath, args, {
    cwd: repo, input, env: input ? {} : process.env, windowsHide: true, timeout: 120000,
    stdio: [input ? 'pipe' : 'ignore', 'pipe', 'inherit'],
  });
  assert.equal(result.status, 0, 'Timing subprocess failed');
  return result.stdout;
}

function audit(out) {
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out, { mode: 0o700 });
  const root = realpathSync(out);
  run([self, '--worker', root]);
  const assignments = join(root, 'assignments.json');
  const reference = sha(readFileSync(assignments));
  console.log('Assignment digest ' + reference);
  const file = join(root, 'inventory', 'sheet-1.json');
  const script = join(code, 'recover-waits.mjs');
  const allowed = ['recover-waits.mjs', 'format.mjs', 'diagnose.mjs'].map(f => '--allow-fs-read=' + join(code, f));
  const decision = run(['--permission', ...allowed, script], readFileSync(file));
  const report = JSON.parse(decision);
  const proof = join(root, 'inference.json');
  writeFileSync(proof, decision, { flag: 'wx', mode: 0o600 });
  const digest = sha(readFileSync(proof));
  console.log('Timing judgments sealed ' + digest);
  const truth = readFileSync(assignments);
  assert.equal(reference, sha(truth));
  const { plan } = JSON.parse(truth);
  const { actions } = report;
  assert.deepEqual(report.gaps, []);
  assert.equal(actions.length, plan.length);
  const errors = actions.flatMap((a, i) => {
    assert.equal(a.step, i + 1);
    assert.ok(a.returned && a.delivery > a.returned);
    return a.observed === plan[i] ? [] : [a.step];
  });
  const result = { source: report.source, digest, reference, program: sha(readFileSync(script)), count: actions.length,
    delayMs, errors, unresolvedWithoutBreakdown: actions.filter(a => a.withoutBreakdown === 'unknown').length };
  save(join(root, 'comparison.json'), result);
  console.log(JSON.stringify(result));
  if (errors.length || actions.some(a => a.captureMs == null)) process.exitCode = 1;
}

const args = process.argv.slice(2).filter(v => v !== '--');
if (args[0] === '--worker' && args.length === 2) await worker(args[1]);
else {
  assert.ok(!args.length || (args.length === 1 && /^--out=.+/.test(args[0])));
  audit(args.length ? resolve(args[0].slice(6)) : join(repo, 'output', 'tool-timing-' + randomUUID()));
}
