/**
 * Single-decision forks of an already recorded, public-fixture study.
 * The model sees neither grading data nor files from the review machine.
 */
import assert from 'node:assert/strict';
import { diagnose } from '../trace/diagnose.mjs';
import { digest, sameInput } from './review-session.mjs';

export const lineGuide = 'read_file ranges count LF-separated positions, including the empty position after a final LF. A single trailing LF terminates the last line and does not by itself add a blank record.';

// Ignore the original decision and everything observed after its request.
// These counts cover one run only and make no assertion about current disk state.
export function releaseProgress(bundle, before) {
  assert(bundle.manifest.scope === 'session' && bundle.overview.gaps.length === 0);
  const rows = bundle.events.filter(e => e.traceSeq <= before && e.kind === 'model.requested');
  const target = rows.at(-1);
  assert(target?.runId && target.traceSeq === before && target.purpose === 'answer');
  const seen = diagnose(bundle, before - 1);
  const actions = seen.actions.filter(a => a.run === target.runId);
  assert(actions.length && actions.every(a => !a.child && a.originState === 'answer_matched'
    && a.execution === 'returned' && a.error === false
    && [a.entered, a.returned, a.observedAt].every(Number.isSafeInteger) && a.entered < a.returned
    && a.returned < a.observedAt && a.observedAt < before && a.pathId));
  const writes = actions.filter(a => a.tool === 'write_file');
  assert(writes.length && new Set(writes.map(a => a.pathId)).size === writes.length);
  const last = Math.max(...writes.map(a => a.observedAt));
  const reads = actions.filter(a => a.tool === 'read_file');
  assert(writes.length + reads.length === actions.length);
  assert(reads.every(a => a.read?.coverage === 'whole' && a.read.exactUtf8 && a.rawEqualsReceipt
    && a.read.version && a.read.pathId === a.pathId && a.changes.length === 0));
  const evidence = writes.map(w => {
    assert(w.approval === 'approved' && w.changes.length === 1 && w.disk === 'change_observed');
    const change = w.changes[0];
    assert(change.pathId === w.pathId && change.match && change.exists && change.after
      && change.after === w.intendedFile && w.entered < change.seq && change.seq < w.returned);
    const checks = reads.filter(a => a.pathId === w.pathId && a.entered > last);
    assert(checks.length && checks.every(a => a.read.version === change.after && a.read.bytes === change.bytes));
    return { change: change.seq, checked: checks.map(a => a.observedAt) };
  });
  const later = reads.filter(a => a.entered > last);
  const repeats = later.filter(a => reads.some(p => p.observedAt < a.entered
    && a.pathId === p.pathId && a.read.version === p.read.version));
  return { writes: writes.length, reads: later.length, repeats: repeats.length, evidence };
}

export function progressGuide({ writes, reads, repeats }) {
  assert([writes, reads, repeats].every(n => Number.isSafeInteger(n) && n >= 0));
  assert(writes > 0 && reads >= writes && repeats <= reads);
  return 'Recorded tool activity for this user request: ' + writes
    + ' successful file writes. Each was read back in full with matching contents. After the last write, '
    + reads + ' complete file reads, including ' + repeats
    + ' of a version already read in this run. These are past observations, not a check of correctness or current disk state.';
}

export function closureArm(source, arm, progress) {
  assert(['observed', 'lines', 'progress'].includes(arm));
  const copy = structuredClone(source);
  const { request, meta, body } = copy;
  assert(meta.study === 'ruff-pressure' && meta.phase === 2 && meta.purpose === (meta.q === 19 ? 'summary' : 'answer'));
  assert([19,24,31].includes(meta.q) && body.max_tokens === 8192 && request.model === 'deepseek-flash');
  assert.equal(meta.fingerprint, sameInput(JSON.stringify(body)));
  assert.equal(meta.bytes, Buffer.byteLength(JSON.stringify(body)));
  assert.equal(body.messages[0].role,'system');
  assert.equal(request.instructions,body.messages[0].content);
  const summary = meta.purpose === 'summary';
  const index = summary ? 0 : 2;
  assert.deepEqual(body.messages.map(m => m.role), summary ? ['system','user'] : ['system','system','system','user']);
  if (!summary) {
    assert.equal(request.messages[1].content, body.messages[index].content);
    assert.equal(request.messages[1].role, 'system');
  }
  if (arm === 'observed') return copy;
  assert(!summary || arm === 'lines');
  const extra = arm === 'lines' ? lineGuide : progressGuide(progress);
  const original = body.messages[index].content;
  assert(!original.includes(extra));
  const revised = original + '\n' + extra;
  body.messages[index].content = revised;
  if (summary) request.instructions = revised;
  else request.messages[1].content = revised;
  meta.system = digest(body.messages[0].content);
  meta.fingerprint = sameInput(JSON.stringify(body));
  meta.bytes = Buffer.byteLength(JSON.stringify(body));
  return copy;
}

// Interleave neighbouring decisions. Every three-arm condition appears in
// each within-round position once; alternate the two summary arms.
export function closureSchedule() {
  const schedule = [];
  for (let i = 0; i < 3; i++) {
    const add = (q, arm) => schedule.push({ q, arm, repeat: i + 1, id: ['close',q,arm,i+1].join('-') });
    for (const name of (i === 1 ? ['lines','observed'] : ['observed','lines'])) add(19,name);
    for (const q of [24,31]) {
      const arms = q === 24 ? ['observed','lines','progress'] : ['progress','lines','observed'];
      for (let j = 0; j < 3; j++) add(q, arms[(i+j)%3]);
    }
  }
  return schedule;
}
