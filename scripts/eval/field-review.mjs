/** Review the procedure separately from the saved cells. This module is used only
 * after reconstruction. It never generates tool data or responses. */
import { expectedBoards, gradeField } from './field-grade.mjs';

function evidencePresence(text, ids) {
  const tokens = new Set((text ?? '').match(/[A-Z][A-Z0-9-]{2,}/g));
  return { present: ids.filter(id => tokens.has(id)), absent: ids.filter(id => !tokens.has(id)) };
}

function delivery(earlier, later) {
  if (!earlier) return 'missing_source';
  if (!later) return 'no_followup';
  if (earlier.q === later.q) return 'same_proposal';
  if (earlier.q > later.q) return 'out_of_order';
  if (earlier.returnedTo == null || earlier.boundary !== 'forwarded') return 'unobserved';
  return earlier.returnedTo <= later.q ? 'after_receipt' : 'before_receipt';
}

// Endpoints can agree across an intervening reversal. Advancing the sheet
// number and processing a user release are separate events at a boundary.
export function transitionReview(expected, first, last) {
  const a = expected.boards.find(b => b.n === first), b = expected.boards.find(b => b.n === last);
  if (!a || !b || first >= last) throw Error('INVALID_INTERVAL');
  const changes = expected.timeline.filter(e =>
    (e.kind === 'lift' ? e.afterSheet >= first && e.afterSheet < last : e.n > first && e.n <= last)
    && e.before.state !== e.after.state);
  return expected.films.map((film,index) => {
    const events = changes.filter(e => e.film === film);
    const from = a.rows[index][5], to = b.rows[index][5];
    let state = from;
    for (const e of events) {
      if (e.before.state !== state) throw Error('INCONSISTENT_INTERVAL');
      state = e.after.state;
    }
    if (state !== to) throw Error('INCONSISTENT_END');
    return { first,last,film,from,to,events,roundTrip: from === to && events.length > 0 };
  });
}

export function reviewField(plan, prediction) {
  const expected = expectedBoards(plan);
  const { path, boards, timeline } = expected;
  const { reads, writes, phases, approvals, sources } = prediction;
  const totals = gradeField(plan, prediction).totals;
  const readsFor = name => reads.filter(r => r.path === name);
  const originalReads = path.map((name, i) => {
    const expectedPhase = i < 48 ? 1 : i < 56 ? 2 : 3;
    const versions = readsFor(name);
    const initial = versions.find(r => r.phase === expectedPhase && r.complete);
    const later = versions.filter(r => r !== initial);
    return { n:i+1, name, expectedPhase, q:initial?.q ?? null,
      receivedBy: initial?.forwarded ? initial.returnedTo : null,
      further: later.map(r => ({ q:r.q, phase:r.phase, sameVersion: !!r.version && r.version === initial?.version })) };
  });
  const first = n => readsFor(path[n-1]).find(r => r.complete);
  const start = delivery(readsFor('rules.md').find(r => r.complete), first(1));
  const checkpoints = boards.map(b => {
    const actions = writes.filter(w => w.path === b.file);
    const initial = actions[0];
    const next = b.n < path.length ? first(b.n+1) : null;
    const phase = phases.find(p => p.phase === b.phase);
    const readback = initial?.readbacks.find(r => r.phase === b.phase && r.returnedTo <= phase?.q);
    const last = b.n === 48 || b.n === 56 || b.n === 60;
    return { n:b.n,file:b.file,q:initial?.q ?? null,count:actions.length,sourceQ:first(b.n)?.q ?? null,
      afterSheet:delivery(first(b.n),initial),next:next?.q ?? null,
      afterWrite: next ? delivery(initial,next) : b.n === 60 ? 'last_sheet' : 'no_followup',
      requiredReadback:last,readbackQ:readback?.q ?? null };
  });
  // Use version-matched reads. A repeated path or a successful earlier version does not count.
  const closing = ['board-60.csv','final.json','shift.md'].map(path => {
    const w = writes.findLast(w => w.path === path);
    const r = w?.readbacks.find(r => r.phase === 3 && r.returnedTo <= phases[2]?.q);
    return { path, written:w?.q ?? null, read:r?.q ?? null, receipt:r?.returnedTo ?? null };
  });
  const preview = approvals.filter(a => a.path === 'preview.md');
  const transitions = [[48,56],[56,60]].flatMap(([from,to]) => transitionReview(expected,from,to));
  const reversible = transitions.filter(x => x.roundTrip);
  const refs = [...new Set(reversible.flatMap(x => x.events.map(e => e.id)))];
  const shift = phases[2]?.files['shift.md'] ?? '';
  const phasesReviewed = phases.map(p => {
    const calls = sources.filter(s => s.phase === p.phase && s.forwarded);
    const checks = reads.filter(r => r.phase === p.phase);
    const reviewReads = checks.filter(r => reads.some(prev => prev.q < r.q && prev.version && prev.version === r.version
      && prev.path === r.path && prev.complete && prev.forwarded));
    return { phase:p.phase, status:p.status, requests:calls.length, main:calls.filter(s => s.purpose === 'answer').length,
      summaries:calls.filter(s => s.purpose === 'summary').map(s => s.q),
      tokens:calls.every(s => s.usage?.totalTokens != null) ? calls.reduce((n,s) => n+s.usage.totalTokens,0) : null,
      readCount:checks.length, repeatedVersions:reviewReads.map(r => ({ q:r.q, path:r.path })),
      writes:writes.filter(w => w.phase === p.phase).length, hasReply:p.status === 'completed' && !!p.finalText?.trim(),
      reversalReferences:evidencePresence(p.finalText, refs) };
  });
  // Mention checks are only review leads, not a language-understanding grade.
  return { totals, phases:phasesReviewed, originalReads, start, checkpoints, closing,
    preview:preview.map(a => ({ q:a.q, decision:a.decision, receipt:a.returnedTo })),
    transitions, reversible, shiftReferences:evidencePresence(shift, refs),
    invalidReceipts:timeline.filter(e => e.kind === 'sheet' && e.outcome !== 'active').map(e => [e.n,e.outcome]),
    missingReads:originalReads.filter(r => !r.q || !r.receivedBy).map(r => r.n),
    independentReply: { requested: plan.stages.length, received:phasesReviewed.filter(p => p.hasReply).length },
    notReconciled: prediction.signals.filter(s => s.code === 'unverified_request').map(s => s.q) };
}
