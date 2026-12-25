#!/usr/bin/env node
/** The controller never passes the ledger or results directory to the diagnosis process. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha } from '../trace/format.mjs';

const repo = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const code = join(repo, 'scripts', 'trace');
const read = file => JSON.parse(readFileSync(file));

export function verifyInventory(batch, sealed, seal) {
  const index = read(join(sealed, 'index.json'));
  assert.equal(readFileSync(join(sealed, 'index.sha256'), 'utf8').trim(), seal);
  assert.equal(sha(readFileSync(join(sealed, 'index.json'))), seal);
  assert.equal(index.restricted, true);
  assert.equal(index.cases.length, 1);
  for (const name of ['diagnose.mjs', 'format.mjs', 'reconstruct.mjs', 'unpack.mjs']) {
    assert.equal(index.modules[name], sha(readFileSync(join(code, name))));
  }
  const [{ sourceHash, result }] = index.cases;
  assert.equal(sha(readFileSync(join(batch, 'archive.jsonl.gz'))), sourceHash);
  const meta = read(join(batch, 'archive-meta.json'));
  assert.equal(meta.sha256, sourceHash);
  const body = readFileSync(join(sealed, sourceHash + '.json'));
  assert.equal(sha(body), result);
  const d = JSON.parse(body);
  const control = read(join(batch, 'result.json'));
  const observed = read(join(batch, 'traffic.json'));
  const sheets = control.sheets;
  assert.equal(observed.length, 24 * sheets);
  assert.equal(control.packageRows, 21 * sheets);
  assert.equal(control.slices.length, sheets);
  assert.ok(control.slices.every((s, i) => !s.gaps.length && s.runCalls === 24 && s.retainedCalls === 24 * (i + 1)));
  assert.deepEqual(d.gaps, []);
  assert.equal(d.captured, control.slices.at(-1).rows);
  assert.equal(d.runs.length, sheets);
  assert.ok(d.runs.every(r => r.outcome === 'completed' && r.steps === 24));
  assert.equal(d.requests.length, observed.length);
  assert.equal(d.totals.settled, observed.length);
  assert.equal(d.totals.totalTokens, control.fixtureUnits);
  assert.equal(d.totals.dispatches, observed.length);
  assert.equal(d.actions.length, sheets * 23);
  assert.equal(d.files.length, sheets);
  assert.equal(d.counts.approvals, sheets);
  assert.equal(d.counts.effects, sheets);
  assert.equal(d.duplicate.length, sheets > 1 ? 1 : 0);
  if (sheets > 1) assert.equal(d.duplicate[0].laterStartsInRun, 0);
  const action = new Map(d.actions.map(a => [a.originQ, a]));
  let positions = 0, directives = 0, bytes = 0;
  for (const [i, m] of observed.entries()) {
    const q = d.requests[i], t = q.tries[0];
    assert.equal(q.tries.length, 1);
    assert.equal(q.q, i + 1);
    assert.equal(q.origin, 'forwarded');
    assert.equal(q.inputs.length, m.messages);
    assert.equal(t.state, 'settled');
    assert.equal(t.tokens, m.tokens);
    assert.equal(t.usage.promptTokens, m.prompt);
    assert.equal(t.dispatches.length, 1);
    const wire = t.dispatches[0];
    assert.equal(wire.bytes, m.bytes);
    assert.equal(wire.sdkBytes, m.bytes);
    assert.equal(wire.route, 'replay');
    bytes += wire.bytes;
    for (const [j, input] of q.inputs.entries()) {
      assert.equal(input.position, j);
      assert.ok(input.source != null && input.source < q.seq);
      if (j === 0) {
        directives++;
        assert.equal(input.kind, 'instruction_render');
      } else {
        positions++;
        assert.equal(input.kind, 'journal_position');
        assert.equal(input.history, j - 1);
      }
    }
    const a = action.get(q.q);
    assert.equal(a?.tool ?? null, m.tool);
    if (m.tool) {
      assert.ok(a.returned && !a.error && a.nextReceiptQ === q.q + 1 && a.rawEqualsReceipt);
      assert.ok(Number.isFinite(a.returnCaptureMs) && a.returnCaptureMs >= 0 && a.returnCaptureMs <= a.postProcessMs);
      if (m.tool === 'read_file') assert.equal(a.read?.coverage, 'whole');
    }
  }
  assert.equal(control.bytes, bytes);
  const versions = d.files.map(f => {
    assert.equal(f.versions.length, 1);
    const v = f.versions[0];
    assert.ok(v.matchesProposal && v.approval && v.after != null && v.readbacks.length === 1);
    const r = v.readbacks[0];
    assert.ok(r.same && r.coverage === 'whole' && r.receiptPreserved && r.boundary === 'forwarded');
    assert.equal(r.nextInput, v.originQ + 2);
    return { q: v.originQ, write: v.seq, read: r.returned, nextInput: r.nextInput, bytes: v.bytes };
  });
  return {
    source: 'offline', seal, sourceHash, result, sheets, packageRows: control.packageRows, calls: observed.length, bytes,
    fixtureUnits: control.fixtureUnits, peakPrompt: Math.max(...observed.map(r => r.prompt)), events: d.captured,
    positions, directives, actions: d.actions.length, approvals: d.counts.approvals,
    replayedSubmission: d.duplicate.map(r => ({ seq: r.seq, starts: r.laterStartsInRun })), versions,
    observations: d.anomalies.map(n => {
      const a = d.actions.find(r => r.returned === n.seq);
      return { code: n.code, seq: n.seq, tool: a?.tool, elapsedMs: a?.elapsedMs,
        returnCaptureMs: a?.returnCaptureMs, postProcessMs: a?.postProcessMs,
        readyToJournalMs: a?.readyToJournalMs, returnToJournalMs: a?.returnToJournalMs };
    }),
  };
}

function run(args) {
  const child = spawnSync(process.execPath, args, { cwd: repo, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
  assert.equal(child.status, 0, 'Offline endurance subprocess failed');
  return child.stdout;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const opts = process.argv.slice(2).filter(s => s !== '--');
  assert.ok(opts.every(s => /^--(?:sheets=\d+|out=.+)$/.test(s)) && new Set(opts.map(s => s.split('=')[0])).size === opts.length);
  const target = resolve(opts.find(s => s.startsWith('--out='))?.slice(6) ?? join(repo, 'output', 'endurance-' + randomUUID()));
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  mkdirSync(target, { mode: 0o700 });
  const root = realpathSync(target);
  const batch = join(root, 'captures'), sealed = join(root, 'sealed');
  const source = join(batch, 'archive.jsonl.gz');
  console.log('Local inventory · ' + root);
  const log = run([join(repo, 'scripts', 'eval', 'audit-endurance.ts'), '--out=' + batch, '--archive',
    ...opts.filter(s => s.startsWith('--sheets='))]);
  writeFileSync(join(root, 'capture.log'), log, { flag: 'wx', mode: 0o600 });
  const stamp = JSON.parse(run(['--permission', '--allow-fs-read=' + code, '--allow-fs-read=' + source,
    '--allow-fs-write=' + sealed, '--allow-fs-write=' + join(sealed, '*'), join(code, 'reconstruct.mjs'), source, sealed]));
  console.log('Sealed before reconciliation · ' + stamp.seal);
  const checks = verifyInventory(batch, sealed, stamp.seal);
  writeFileSync(join(root, 'verified.json'), JSON.stringify(checks, null, 2), { flag: 'wx', mode: 0o600 });
  const { calls, positions, actions, versions } = checks;
  console.log(JSON.stringify({ calls, positions, actions, versions: versions.length }));
}
