#!/usr/bin/env node
/** One offline run. Only the final subprocess can compare the sealed diagnoses with fixture labels. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha } from '../trace/format.mjs';

const repo = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const opts = process.argv.slice(2).filter(v => v !== '--');
if (opts.some(v => !/^--(out|packets|historical)=.+/.test(v)) || opts.length !== new Set(opts.map(v => v.split('=')[0])).size)
  throw new Error('Usage: node scripts/eval/run-trace-audit.mjs [--out=NEW_DIRECTORY] [--packets=PUBLIC_SAMPLES] [--historical=LOCKED_REPORTS]');
const option = key => opts.find(v => v.startsWith('--' + key + '='))?.slice(key.length + 3);
const packets = option('packets'), historical = option('historical');
const selected = resolve(option('out') ?? join(repo, 'output', 'trace-audit-' + randomUUID()));
mkdirSync(dirname(selected), { recursive: true, mode: 0o700 });
mkdirSync(selected, { recursive: false, mode: 0o700 });
const root = realpathSync(selected);
const code = join(repo, 'scripts', 'trace');
const logs = join(root, 'logs'), captures = join(root, 'captures');
const source = join(captures, 'evidence'), sealed = join(root, 'sealed');
const checks = join(root, 'checks.json');
const start = new Date().toISOString();
const time = performance.now();
mkdirSync(logs, { mode: 0o700 });
const write = (file, text) => writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
function run(name, args, analyse = false) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(SystemRoot|ComSpec|Path|HOME|USERPROFILE|TEMP|TMP|TMPDIR|LANG|LC_ALL|WINDIR)$/i.test(k)) env[k] = v;
  }
  if (analyse) {
    for (const k of Object.keys(env)) if (!/^(SystemRoot|WINDIR)$/i.test(k)) delete env[k];
  }
  const result = spawnSync(process.execPath, args, { cwd: repo, windowsHide: true, shell: false, env,
    encoding: 'utf8', timeout: 240000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    // The test runner puts its failure diagnostics on stdout. Keep them in the private run only.
    if (args[0] === '--test') write(join(logs, name + '.failed.txt'), result.stdout);
    if (result.stderr) process.stderr.write(result.stderr.slice(-2000));
    throw new Error(name + ' failed, status ' + result.status);
  }
  write(join(logs, name + '.txt'), result.stdout);
  console.log('ok  ' + name);
  return result.stdout;
}

console.log('Offline evidence directory ' + root);
run('reader', ['--test', join(code, 'reader.test.mjs')]);
const localTests = readdirSync(code).filter(name => /^local-[a-z-]+\.test\.mjs$/.test(name)).sort();
const offlineStudies = ['review-session', 'review-anomalies', 'field-study', 'field-contrast',
  'withdrawal-study', 'release-study', 'release-grade', 'release-closure', 'historical-paths', 'long-review'];
run('local-review', ['--test', '--test-concurrency=2', join(code, 'record.test.mjs'),
  ...localTests.map(name => join(code, name)),
  ...offlineStudies.map(name => join(repo, 'scripts', 'eval', name + '.test.mjs'))]);
for (const script of ['observability', 'long-session', 'tool-boundaries', 'effects', 'handover', 'transmission', 'loss', 'release', 'hooks', 'memory', 'children', 'interactions', 'readback']) {
  run(script, [join(repo, 'scripts', 'eval', 'audit-' + script + '.ts'), '--trace-dir=' + captures,
    ...(script === 'handover' && packets ? ['--packets=' + resolve(packets)] : [])]);
}
if (historical) run('historical', [join(repo, 'scripts', 'eval', 'audit-historical.ts'),
  '--trace-dir=' + captures, '--historical=' + resolve(historical)]);
const stamp = JSON.parse(run('reconstruct', ['--permission', '--allow-fs-read=' + code, '--allow-fs-read=' + source,
  '--allow-fs-write=' + sealed, '--allow-fs-write=' + join(sealed, '*'), join(code, 'reconstruct.mjs'), source, sealed], true));
assert.equal(stamp.restricted, true);
assert.equal(stamp.passed, stamp.total);
assert.equal(stamp.seal, sha(readFileSync(join(sealed, 'index.json'))));
console.log('Sealed before checking labels ' + stamp.seal);
run('compare', [join(repo, 'scripts', 'eval', 'verify-trace.mjs'), captures, sealed, checks, '--seal=' + stamp.seal]);
const verdict = JSON.parse(readFileSync(checks));
const labels = [
  'release-standard', 'release-pressure', 'release-extended', 'readback-version',
  ...['advice', 'refresh', 'stale', 'budget', 'pause', 'retry', 'resume', 'blocked', 'answered', 'partial', 'dismiss', 'cancel', 'invalid']
    .map(n => 'control-' + n),
  ...['filtered', 'mixed', 'failed', 'invalid', 'timeout'].map(n => 'nested-' + n),
  ...['present', 'withdraw', 'during', 'erase', 'invalid', 'length', 'change', 'retained']
    .flatMap(n => ['merge-' + n, 'memo-' + n]),
  ...['off', 'unmatched', 'untrusted', 'async', 'error', 'denied'].map(n => 'hook-' + n),
  ...['full', 'policy_request', 'policy_attempt', 'policy_dispatch', 'policy_finish', 'locked_proposal', 'evicted_prefix',
    'expired_details', 'corrupt_request', 'corrupt_finish', 'oversize_dispatch', 'disabled', 'expired_start', 'retained_usage']
    .map(n => 'loss-' + n),
  ...['31999', '32000', '32001', 'private', 'exhausted', 'preflight', 'network', 'http', 'cancel', 'accounting',
    'shape', 'tool', 'after-usage', 'no-usage', 'conflict', 'sdk-retry', 'duplicate'].map(n => 'transport-' + n),
  'stream-stop', 'stream-length', 'stream-partial-tool', 'stream-empty-tool', 'stream-no-finish',
  'rolling-ok', 'rolling-cut', 'runtime', 'memory', 'retention-long', 'retention-other',
  ...['before_write', 'after_write', 'after_checkpoint', 'approval', 'headers', 'tool_fragment', 'usage', 'throw_and_restore'].map(n => 'effect-' + n),
  ...['first-2000-codes', 'first-2000-count', 'last-2000-codes', 'last-2000-count', 'last-4000-codes']
    .flatMap(n => ['long-' + n, 'fork-' + n]),
  ...[-1, 0, 1, 2].flatMap(n => ['mixed-' + n + '-approve', 'mixed-' + n + '-deny']),
  'handover-approved', 'handover-denied', 'handover-discarded', ...(packets ? ['handover-complete'] : []),
  ...(historical ? ['070', '074', '079', '251', '240', '246', '248', '250', '252', '253', '254', '015', '041',
    '041-no-finish', '041-broken-args'].map(code => 'historical-' + code) : []),
];
assert.deepEqual(verdict.cases.map(v => v.label).sort(), labels.sort(), 'Fixture coverage changed');
assert.equal(verdict.errors.length, 0);
assert.equal(verdict.indexHash, stamp.seal);
for (const variant of ['standard', 'pressure', 'extended']) {
  const target = join(source, verdict.cases.find(v => v.label === 'release-' + variant).id);
  const proof = join(root, 'release-' + variant + '.json');
  run('proof-' + variant, ['--permission', '--allow-fs-read=' + code, '--allow-fs-read=' + target, '--allow-fs-write=' + proof,
    join(code, 'check-release.mjs'), target, proof], true);
  const data = JSON.parse(readFileSync(proof));
  assert.deepEqual([data.rows, data.exceptions.length, data.revisions.length, data.status], [34, 1, 1, 'RUNTIME_REVIEW']);
  assert.equal(data.sourceHash, sha(readFileSync(target)));
}
if (historical) {
  const target = join(source, verdict.cases.find(v => v.label === 'historical-246').id);
  const proof = join(root, 'packing.json');
  run('packing', ['--permission', '--allow-fs-read=' + code, '--allow-fs-read=' + target, '--allow-fs-write=' + proof,
    join(code, 'check-packing.mjs'), target, proof], true);
  const data = JSON.parse(readFileSync(proof));
  assert.deepEqual([data.possibilities, data.maximumPlaced, data.firstFitPlaced, data.strictlyBetterExists], [243, 3, 3, false]);
  assert.equal(data.sourceHash, sha(readFileSync(target)));
}
const result = { source: 'offline', historical: !!historical, started: start, node: process.version, platform: process.platform,
  elapsedMs: Math.round(performance.now() - time), packets: !!packets, cases: verdict.cases.length, checks: verdict.checks,
  errors: 0, seal: stamp.seal, checked: sha(readFileSync(checks)), restricted: true };
write(join(root, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
