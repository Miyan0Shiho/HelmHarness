/** Only this second pass is allowed to read fixture labels and independent observations. */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sha } from '../trace/format.mjs';
const [batch, sealed, destination] = process.argv.slice(2);
if (!batch || !sealed || !destination) throw new Error('Usage: node scripts/eval/verify-trace.mjs BATCH SEALED RESULTS.json');
const read = path => readFileSync(path);
const json = path => JSON.parse(read(path));
const indexHash = sha(read(join(sealed, 'index.json')));
assert.equal(indexHash, read(join(sealed, 'index.sha256')).toString('utf8').trim(), 'Unsealed analysis');
const index = json(join(sealed, 'index.json'));
const result = { indexHash, restricted: index.restricted, checks: 0, errors: [], cases: [] };
const refs = tags => tags.filter(k => /^REF_\d{3}$/.test(k)).sort();
const sorted = list => [...list].sort((a, b) => a - b);
function compareCase(id, label, d, c) {
  const start = result.checks, errors = result.errors.length;
  const check = (key, actual, expected = true) => {
    result.checks++;
    if (!isDeepStrictEqual(actual, expected)) result.errors.push({ label, key, actual, expected });
  };
  check('whole export', d.partial, false);
  check('meter reconstruction', d.totals.mismatches, []);
  check('one end per attempt', d.totals.duplicateEnds, []);
  check('all starts available', d.totals.missingStarts, []);
  const { totals: t, counts: n, actions, requests: q } = d;
  // CompactResult uses "compacted" for an installed checkpoint. The corresponding
  // compaction.finished status is "completed". Verify the installation separately below.
  if (c.status) check('outcome', d.outcome, c.status === 'compacted' ? 'completed' : c.status);
  if (label.startsWith('stream-')) {
    check('sent', t.dispatches, c.requests);
    check('status 200', q[0].tries[0].dispatches[0].status, 200);
    check('terminal', t.terminals, Number(c.adapterSignals.includes('turn')));
    check('assistant', n.assistant, t.terminals);
    check('tool starts', n.started, c.toolStarts);
    check('executor', n.executed, 0);
    check('settlement', t.totalTokens, t.terminals ? c.fixtureTokens : 0);
    check('balance', t.provisionalTokens, t.terminals ? 0 : c.fixtureTokens);
    check('subtype', q[0].tries[0].issue, label === 'stream-partial-tool' ? 'incomplete_arguments'
      : label === 'stream-empty-tool' ? 'missing_arguments' : label === 'stream-no-finish' ? 'no_finish' : null);
    if (label === 'stream-empty-tool') {
      const attempt = q[0].tries[0];
      check('name of fragment', attempt.slots[0]?.tool, 'write_file');
      check('offered to model', attempt.slots[0]?.offered, true);
      check('no parameters', attempt.slots[0]?.argumentChars, 0);
      check('opaque counter', attempt.usage.reasoningTokens, 2030);
      check('stopped by length', attempt.finish, 'length');
      check('at output limit', attempt.usage.completionTokens, attempt.dispatches[0].maxOutput);
      check('no proposal', n.proposed, 0);
      check('no changes', n.effects, 0);
    }
  } else if (label.startsWith('long-')) {
    check('no missing rows', d.gaps, []);
    check('all requests', t.modelCalls, c.requests.length);
    check('all receipts', n.receipts, n.proposed);
    check('read count', actions.filter(a => a.tool === 'read_file' && a.execution === 'returned').length, c.successfulReads);
    check('write approvals', n.approvals, c.approvals);
    check('one denial', n.denied, 1);
    check('interruptions', n.superseded, c.steering.length);
    check('no false denial effects', actions.filter(a => a.approval === 'denied' && !a.entered && !a.changes.length
      && a.proposed.includes(c.rejectedPath)).length, 1);
    check('files', n.effects, c.reports.length);
    check('duplicate', d.duplicate.filter(r => r.laterStartsInRun === c.duplicateCalls).length, 1);
    check('sum by adapter', t.totalTokens, c.requests.length * 11);
    for (const [i, expected] of c.requests.entries()) {
      const r = q[i];
      check('purpose ' + r.q, r.purpose, expected.role);
      check('step ' + r.q, r.step + Number(r.purpose === 'answer'), expected.step);
      check('uncertain labels ' + r.q, r.unavailable, []);
      check('visible references ' + r.q, refs(r.visible), expected.refs);
      check('active revisions ' + r.q, sorted(r.visible.filter(x => /^REVISION_/.test(x)).map(x => Number(x.slice(9)))), expected.observedSteers);
      check('clipped results ' + r.q, d.clips.filter(x => x.requests.includes(r.q)).length, expected.clipped);
    }
    for (const report of c.reports) {
      const matches = actions.flatMap(a => a.changes).filter(x => x.path.includes(report.path));
      check('actual change ' + report.path, matches.length, 1);
      check('versions ' + report.path, matches[0]?.match, true);
      check('file refs ' + report.path, refs(matches[0]?.markers ?? []).length, report.refs);
    }
    for (const item of c.proposalEvidence) {
      const identified = d.argumentOnly.filter(a => q[a.q - 1].step === item.afterStep
        && actions.some(x => x.call === a.call && x.proposed.includes(item.report)));
      check('unique proposal at ' + item.afterStep + ' ' + item.report, refs(identified.map(a => a.label)), item.uniqueToProposal);
    }
    for (const item of c.commands ?? []) {
      const decision = d.steering.find(r => r.labels.includes('REVISION_' + item.when));
      check('queued ' + item.when, decision?.queued, item.queued);
      check('applied ' + item.when, decision?.applied, item.applied);
      check('first seen ' + item.when, decision?.step, item.firstSeen);
    }
    for (const clip of d.clips) {
      check('cut ' + clip.history, clip.kept[0][1], c.maxResult ?? 2000);
      const received = c.offsets?.find(o => o.journal === clip.journal);
      if (!c.offsets) continue;
      check('same receipt ' + clip.history, clip.original, received?.length);
      check('removed position ' + clip.history, clip.removed.filter(t => t.label.startsWith('REF_')).map(t => t.start),
        received && received.offset >= c.maxResult ? [received.offset] : []);
    }
  } else if (label.startsWith('fork-')) {
    check('inherited', d.inherited);
    check('no new requests', t.attempts, c.additionalRequests);
    check('no changes', n.effects, c.checkpointCount);
    check('no duplicate use', t.totalTokens, 0);
  } else if (label.startsWith('mixed-')) {
    for (const [stage, source] of [['pre_hook', 'hooks'], ['permission', 'policies'], ['prepare', 'prepares']]) {
      const order = actions.flatMap((a, i) => a.decisions.filter(item => item.stage === stage)
        .map(item => ({ seq: item.seq, i }))).sort((a, b) => a.seq - b.seq).map(item => item.i);
      check(stage, order, c[source]);
    }
    check('execution order', actions.map((a, i) => ({ i, seq: a.entered })).filter(x => x.seq)
      .sort((a, b) => a.seq - b.seq).map(x => x.i), c.executions);
    check('denied', n.denied, Number(c.ask !== -1 && c.decision === 'deny'));
    check('repeat detector', d.anomalies.some(a => a.code.startsWith('repeated_')), new Set(c.hooks).size < c.hooks.length);
  } else if (label === 'runtime') {
    check('attempts', t.attempts, c.attempts);
    check('measured', d.budgets.filter(b => b.q).map(b => b.projected), c.measured);
    const observed = sorted(actions.map(a => a.elapsedMs));
    check('timing count', observed.length, c.elapsed.length);
    const actual = sorted(c.elapsed);
    check('execution durations within 20ms', observed.every((ms, i) => Math.abs(ms - actual[i]) < 20));
    check('blocked overflow', d.anomalies.some(x => x.code === 'projected_overflow_blocked'), c.status === 'failed');
    check('one runtime retry', q[0].tries.length, 2);
  } else if (label.startsWith('rolling-')) {
    check('segments', n.summary, c.requests);
    check('summary usage', t.totalTokens, c.tokens);
    check('checkpoint installed', n.storedCompactions, Number(c.checkpoint));
    check('length outcome', d.summaries.at(-1).finish, c.checkpoint ? 'stop' : 'length');
  } else if (label === 'memory') {
    check('memory actually in instructions', q.map(r => r.instructions.includes(c.marker)), c.visible);
    check('project instructions', q.map(r => r.instructions.includes('PROJECT-RULE')), c.project);
    check('step attribution', d.budgets.map(b => b.memory > 0), c.visible);
  } else if (label.startsWith('retention-')) {
    check('full count', n.hooks, c.records);
  } else if (label.startsWith('effect-')) {
    check('status', d.outcome, c.outcome);
    check('dispatches', t.dispatches, c.requests);
    if (c.outcome === 'interrupted') {
      check('restart', d.resume.length, 1);
      check('unresolved side effect', d.resume[0]?.externalEffect, 'unknown');
      check('started', n.executed, c.executions);
      check('new work on duplicate', d.duplicate.at(-1)?.laterStartsInRun, c.extraRequests);
      check('interruption disclosed', d.gaps.includes('interrupted'));
      if (label === 'effect-usage') {
        check('unconfirmed', t.provisionalTokens, 123);
        check('not settled', t.totalTokens, 0);
      } else if (label === 'effect-before_write' || label === 'effect-after_write') {
        check('do not guess', actions[0]?.disk, 'unknown');
        check('the independent file states differ', c.changed, label === 'effect-after_write');
      } else if (label === 'effect-approval') {
        check('expired', actions[0]?.approval, 'cancelled');
        check('no start', actions[0]?.entered, null);
      } else check('captured before interruption', n.effects, c.writes);
    } else {
      check('writes despite error', n.effects, c.writes);
      check('pre-throw change', d.anomalies.some(a => a.code === 'changed_before_throw'), c.threwAfterWrite);
      check('conflict', d.restores[0]?.stage, 'restore_conflict');
      check('restored initial', d.restores.at(-1)?.matchesOriginal);
    }
  } else throw new Error('Unexpected control type');
  result.cases.push({ id, label, checks: result.checks - start, failed: result.errors.length - errors });
}
const filenames = readdirSync(join(batch, 'controls')).sort();
assert.deepEqual(index.cases.map(v => v.id).sort(), filenames);
for (const item of index.cases) {
  assert.ok(/^[\da-f-]+\.json$/.test(item.id) && /^[\da-f]{64}$/.test(item.sourceHash));
  const { label, control, sha256 } = json(join(batch, 'controls', item.id));
  const bytes = read(join(sealed, item.sourceHash + '.json'));
  assert.equal(sha(bytes), item.result);
  assert.equal(item.sourceHash, sha256);
  assert.equal(sha(read(join(batch, 'evidence', item.id))), sha256);
  compareCase(item.id, label, JSON.parse(bytes), control);
}
writeFileSync(destination, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
console.log(JSON.stringify({ cases: result.cases.length, checks: result.checks, failed: result.errors.length,
  errors: result.errors.slice(0, 4), restricted: result.restricted }));
if (result.errors.length) process.exitCode = 1;
