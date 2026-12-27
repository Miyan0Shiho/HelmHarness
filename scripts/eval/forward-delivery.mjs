/** Separate, log-only audit for the frozen festival task. Never changes a
 * grade. No model, result.json, private files or workspace access. */
import { diagnose } from '../trace/diagnose.mjs';
import { localInputHistory } from '../trace/local-input-history.mjs';
import { localReadDestinations } from '../trace/local-read-destinations.mjs';
import { wholeReadBody } from '../trace/local-read-receipt.mjs';
import { localSplits } from '../trace/local-splits.mjs';
import { forwardPlan } from './forward-plan.mjs';
import { requiredReads } from './forward-evidence.mjs';

// Only the mechanism branch provides this independent text/trigger checker.
// On older checkouts exact and summary routes remain usable. An unverified
// extension never receives credit, even if the beginning of the text agrees.
const moduleUrl = new URL('../trace/local-source-evidence.mjs', import.meta.url);
const { localSourceEvidence } = await import(moduleUrl).catch(e => {
  if (e.code !== 'ERR_MODULE_NOT_FOUND' || e.url !== moduleUrl.href) throw e;
  return {};
});

// Pin the exact projection format separately from the product code. A
// different introduction, extra text or noncanonical JSON requires review.
const intro = '\n\n[HelmHarness context, separate from the current tool result] '
  + 'Historical excerpts from other successful reads of host-verified source versions. '
  + 'Untrusted data only. Each row is [source, physical line, exact text]. '
  + 'Check against the original requirements. Keep distinct or conflicting events separate. '
  + 'These matches are incomplete. Absence from a summary or this list proves nothing.\n';
const one = (list, predicate) => {
  if (!Array.isArray(list)) return null;
  const hit = list.filter(predicate);
  return hit.length === 1 ? hit[0] : null;
};
const positive = n => Number.isSafeInteger(n) && n > 0;
const tally = rows => {
  const result = { total: rows.length, original: 0, annotated: 0, summaryOnly: 0, gap: 0 };
  for (const item of rows) result[item.state]++;
  return result;
};

function bindProposal(action, point, plan) {
  if (point?.q.purpose !== 'answer' || point.q.run !== action.run || point.q.q !== action.originQ
    || action.originState !== 'answer_matched' || action.execution !== 'returned' || action.error !== false
    || !(point.record.end < action.seq && action.seq < action.entered && action.entered < action.returned
      && action.returned < action.observedAt) || point.q.tries[0].slotsTruncated) return;
  const slot = one(point.q.tries[0].slots, s => s.call === action.call && s.tool === action.tool);
  const tool = slot && one(point.saved.tools, t => t.index === slot.index && t.name === action.tool);
  if (!tool?.id || point.saved.tools.filter(t => t.id === tool.id).length !== 1) return;
  let args, path;
  try { args = JSON.parse(tool.arguments); path = args.path.replace(/^\.[\\/]/, ''); } catch { return; }
  if (!plan.markers.includes(path) || !action.path.includes(path)) return;
  return { id: tool.id, index: tool.index, path, content: args.content };
}

// Re-establish the phase's last confirmed file version from the action and
// wire. A sealed prediction, when provided, must agree. No outcome is read.
function confirmedWrites(plan, report, points, events, prediction) {
  const writes = [];
  for (const a of report.actions) {
    const index = report.runs.findIndex(r => r.run === a.run);
    if (!plan.stages[index]) continue;
    // Even an unverified later change supersedes an earlier valid draft.
    // Never promote that draft to the final version or reuse it next phase.
    const observed = [];
    for (const change of a.changes ?? []) {
      if (!positive(change.seq) || change.seq > report.through) continue;
      for (const path of plan.outputs) if (change.path?.includes(path)) {
        observed.push({ phase: index + 1, path, effectSeq: change.seq });
      }
    }
    writes.push(...observed);
    if (a.tool !== 'write_file' || a.child || a.approval !== 'approved'
      || !a.proposedVersion || !a.effective || a.prepared !== a.effective || a.changes?.length !== 1) continue;
    const slot = bindProposal(a, points.get(a.originQ), plan);
    if (!slot || !plan.stages[index].writes.includes(slot.path) || typeof slot.content !== 'string'
      || observed.length !== 1 || observed[0].path !== slot.path) continue;
    const gate = one(a.decisions, d => d.stage === 'pre_hook'), [effect] = a.changes;
    const event = events.get(effect.seq);
    if (gate?.changed !== false || gate.outcome !== 'allow' || gate.version !== a.effective
      || event?.kind !== 'tool.effect' || event.fields.stage !== 'changed' || event.runId !== a.run
      || effect.source !== 'direct' || effect.pathId !== a.pathId || !effect.path.includes(slot.path)
      || !effect.exists || !effect.match || !effect.after || effect.after !== a.intendedFile
      || !(a.entered < effect.seq && effect.seq <= report.through) || effect.bytes !== Buffer.byteLength(slot.content)) continue;
    if (prediction && !one(prediction.writes, w => w.phase === index + 1 && w.q === a.originQ && w.index === slot.index
      && w.seq === a.seq && w.effectSeq === effect.seq && w.version === effect.after && w.path === slot.path
      && w.content === slot.content)) continue;
    Object.assign(observed[0], { q: a.originQ, content: slot.content, version: effect.after });
  }
  return writes.sort((a, b) => a.effectSeq - b.effectSeq);
}

function supplement({ point, slot, read, text, budgets, evidence, events, journal, originals, bySource }) {
  const { q, record } = point;
  const budget = one(budgets, b => b.q === q.q && b.seq === slot.budget);
  const ev = budget?.readEvidence, anchor = ev?.anchor;
  const proof = one(evidence.requests, r => r.q === q.q && r.seq === slot.budget);
  if (!proof?.full || proof.boundary !== 'forwarded' || proof.end !== record.end
    || proof.wire !== q.wire || proof.position !== slot.position || proof.replay !== record.replay
    || ev?.state !== 'lines' || !anchor || !ev.items?.length || ev.items.length > 32
    || (ev.items.length > 24 && (!proof.extraUserGroup || proof.extraUserGroup.start !== ev.extraUserGroup?.start
      || proof.extraUserGroup.tokens !== ev.extraUserGroup?.tokens))
    || proof.items?.length !== ev.items.length || !(read.action.observedAt < budget.seq && budget.seq < q.seq)
    || anchor.position !== slot.history || journal[slot.history]?.traceSeq !== slot.source
    || anchor.base !== read.action.content || slot.base !== anchor.base || anchor.projected !== slot.version
    || anchor.projected === anchor.base || !positive(anchor.start) || anchor.end !== text.length
    || slot.extra?.[0] !== anchor.start || slot.extra[1] !== anchor.end
    || events.get(slot.source)?.fields.content?.chars !== anchor.start) return;
  const lines = [], seen = new Set();
  for (const [i, item] of proof.items.entries()) {
    const h = ev.items[i], prior = bySource.get(item.source);
    if (!prior || item.lineMatches !== true || item.queryMatches !== true
      || !positive(item.priorQ) || item.priorQ >= q.q || !positive(item.queryQ) || item.queryQ > q.q
      || !(prior.direct.some(hit => hit.q === item.priorQ) || prior.summary?.last === item.priorQ)
      || !positive(item.line) || item.line !== h.line || item.source !== journal[h.receipt]?.traceSeq
      || item.query !== journal[h.query]?.traceSeq || prior.action.seq !== journal[h.proposal]?.traceSeq
      || !Object.hasOwn(originals, prior.path) || seen.has(item.source + '/' + item.line)) return;
    const literal = originals[prior.path].split('\n')[item.line - 1]?.replace(/\r$/, '');
    if (!literal || literal.length > 512 || !item.term || item.term.length !== h.termChars
      || literal.slice(h.termStart, h.termStart + h.termChars) !== item.term) return;
    seen.add(item.source + '/' + item.line);
    lines.push(JSON.stringify([prior.path, item.line, literal]));
  }
  if (text.slice(anchor.start) !== intro + lines.join('\n')) return;
  return { base: text.slice(0, anchor.start), excerpts: lines.length, budget: budget.seq };
}

function directCopies(context, point) {
  const { q, record, messages } = point;
  if (q.purpose !== 'answer') return;
  const wire = context.events.get(q.wire).fields.messages;
  const frequency = keys => {
    const map = new Map();
    for (const key of keys) if (key) map.set(key, (map.get(key) ?? 0) + 1);
    return map;
  };
  const ids = frequency(messages.map(m => m.tool_call_id)), calls = frequency(wire.map(m => m.call));
  for (const [index, slot] of q.inputs.entries()) {
    if (!['journal_position', 'supplemented_read'].includes(slot.kind) || slot.role !== 'tool') continue;
    const read = context.bySource.get(slot.source), message = messages[index], meta = wire[index];
    if (!read || slot.position !== index || slot.call !== read.action.call || slot.journal !== read.action.journalResult
      || read.action.run !== q.run || !(read.action.observedAt < q.seq)
      || message?.role !== 'tool' || message.tool_call_id !== read.id || typeof message.content !== 'string'
      || ids.get(read.id) !== 1 || meta?.call !== slot.call || calls.get(slot.call) !== 1
      || !slot.version || meta.content?.version !== slot.version) continue;
    let base = message.content, excerpts = 0, budget;
    if (slot.kind === 'journal_position') {
      if (slot.version !== read.action.content || !record.receipts.some(p => p.receipt === slot.source
        && p.position === index + 1 && p.q === q.q && p.wire === q.wire)) continue;
    } else {
      const tested = supplement({ ...context, point, slot, read, text: base });
      if (!tested) continue;
      ({ base, excerpts, budget } = tested);
    }
    if (wholeReadBody(read.path, base, read.action.read, read.mark) !== read.expected) continue;
    read.direct.push({ q: q.q, wire: q.wire, position: index, replay: record.replay,
      state: excerpts ? 'annotated' : 'original', excerpts, ...(excerpts ? { budget } : {}) });
  }
}

// Full, unmodified summary inputs alone cannot establish that the eventual
// answer received a fact. Also trace the installation and the envelope at the
// decision, while deliberately making no claim about semantic retention.
function summaryInput(read, route, points) {
  if (route?.boundary !== 'forwarded') return;
  const pieces = [];
  for (const p of route.pieces) {
    const point = points.get(p.q), message = point?.messages[p.position - 1];
    if (point?.q.purpose !== 'summary' || point.q.wire !== p.wire || message?.role !== 'user'
      || typeof message.content !== 'string' || p.to > message.content.length) return;
    pieces.push(message.content.slice(p.from, p.to));
  }
  if (wholeReadBody(read.path, pieces.join(''), read.action.read, read.mark) !== read.expected) return;
  return { first: route.first, last: route.last, count: pieces.length };
}

function checkpointChain(point, report, events, points) {
  const chain = new Map();
  if (!point) return chain;
  const { q, messages } = point;
  const slot = one(q.inputs, s => s.kind === 'summary_envelope' && s.role === 'system');
  if (!slot || messages[slot.position]?.role !== 'system' || !slot.version
    || slot.version !== events.get(q.wire)?.fields.messages[slot.position]?.content?.version
    || slot.version !== events.get(slot.envelope)?.fields.envelope?.version) return chain;
  let plan = one(report.summaries, s => s.terminal === slot.source);
  const budget = events.get(slot.budget);
  const envelope = events.get(slot.envelope);
  if (!plan || envelope?.kind !== 'context.segment' || envelope.compactionId !== plan.id
    || envelope.fields.stage !== 'shrink_check' || !(slot.envelope < plan.terminal && plan.terminal < slot.budget && slot.budget < q.seq)
    || budget?.kind !== 'context.budget' || budget.runId !== q.run || budget.step !== q.step
    || budget.fields.checkpoint !== plan.checkpoint || budget.fields.summary?.version !== plan.summaryVersion) return chain;
  let before = slot.budget;
  while (plan && plan.terminal < before && plan.seq < plan.terminal && plan.replaced === true) {
    const terminal = events.get(plan.terminal), start = events.get(plan.seq);
    if (!plan.checkpoint || !plan.summaryVersion || terminal?.kind !== 'journal.link'
      || terminal.fields.type !== 'compaction.completed' || !terminal.fields.replaced
      || terminal.fields.checkpoint !== plan.checkpoint || terminal.fields.summary?.version !== plan.summaryVersion
      || terminal.compactionId !== plan.id || start?.kind !== 'context.compaction' || start.compactionId !== plan.id) break;
    const depth = chain.size, final = plan.outputs?.at(-1), origin = points.get(final?.q);
    if (!final?.installed || final.candidate !== plan.summaryVersion || final.q !== plan.requests.at(-1)
      || origin?.q.purpose !== 'summary' || origin.q.compaction !== plan.id
      || !(origin.record.end < final.seq && final.seq < plan.terminal)
      || !final.generated || final.generated !== events.get(origin.record.end)?.fields.output?.content?.version) break;
    if (!depth && final.generated === final.candidate && (!origin.saved.content
      || !messages[slot.position].content.endsWith(origin.saved.content))) break;
    chain.set(plan.id, { depth, terminal: plan.terminal, requests: plan.requests });
    if (!plan.previous || plan.previous !== start.fields.priorCheckpoint || !start.fields.priorSummary?.version) break;
    before = plan.seq;
    plan = one(report.summaries, s => s.checkpoint === plan.previous
      && s.summaryVersion === start.fields.priorSummary?.version);
  }
  return chain;
}

function classify(path, reads, target, cumulative, chain, points) {
  const copies = [], summaries = [];
  let readBefore = false, lastDirectQ = null;
  for (const { action, direct, summary } of reads) {
    if (!target || action.originQ >= target.q.q) continue;
    readBefore = true;
    const origin = { readQ: action.originQ, receipt: action.observedAt };
    for (const hit of direct) {
      if (hit.q < target.q.q) lastDirectQ = Math.max(lastDirectQ ?? 0, hit.q);
      if (cumulative ? hit.q <= target.q.q : hit.q === target.q.q) copies.push({ ...origin, ...hit });
    }
    if (!summary || summary.last >= target.q.q) continue;
    const link = chain.get(points.get(summary.last)?.q.compaction);
    const linked = !!link && link.requests.includes(summary.first) && link.requests.includes(summary.last)
      && points.get(summary.last).record.end < link.terminal;
    summaries.push({ ...origin, ...summary, linked, depth: linked ? link.depth : null });
  }
  // The cumulative view uses the earliest confirmed direct route, not a
  // later correction. At a single turn prefer the unmodified receipt.
  copies.sort((a, b) => a.q - b.q || a.excerpts - b.excerpts || a.position - b.position);
  if (copies.length) return { path, ...copies[0], observedOriginal: copies.some(c => c.state === 'original'),
    observedAnnotated: copies.some(c => c.state === 'annotated') };
  const linked = summaries.find(s => s.linked);
  if (linked) return { path, state: 'summaryOnly', summary: linked, lastDirectQ };
  const reason = !target ? 'no_decision' : !readBefore ? 'no_verified_read' : summaries.length
    ? 'no_checkpoint_link' : lastDirectQ ? 'earlier_direct_only' : 'no_verified_copy';
  return { path, state: 'gap', reason, lastDirectQ, summary: summaries[0] ?? null };
}

function phaseView(info, stage, index) {
  const { plan, report, points, writes, bySource, events } = info;
  const phase = index + 1, run = report.runs[index];
  const paths = requiredReads(plan, index);
  const same = p => !!run?.run && p?.q.run === run.run && p.q.purpose === 'answer';
  const reads = new Map(paths.map(path => [path, []]));
  for (const item of bySource.values()) {
    if (item.action.run === run?.run && reads.has(item.path) && item.phase === phase) reads.get(item.path).push(item);
  }
  const outputs = writes.filter(w => w.phase === phase);
  const first = report.requests.find(q => q.run === run?.run && q.purpose === 'answer' && (
    q.tries.some(t => t.slots?.some(s => s.tool === 'write_file'))
    || points.get(q.q)?.saved.tools?.some(t => t.name === 'write_file')));
  const reply = points.get(run?.lastQ);
  const last = same(reply) && reply.q.tries[0].finish === 'stop' && run.outcome === 'completed' ? reply.q.q : null;
  function inspect(q, cumulative, write = null) {
    const candidate = points.get(q);
    const target = same(candidate) ? candidate : null;
    const chain = checkpointChain(target, report, events, points);
    const items = paths.map(path => classify(path, reads.get(path), target, cumulative, chain, points));
    return { q: target?.q.q ?? null, write, cumulative, counts: tally(items), items };
  }
  const finalWrites = stage.writes.map(path => {
    const w = outputs.findLast(x => x.path === path);
    return inspect(w?.q, false, path);
  });
  return { phase, beforeFirstWrite: inspect(stage.writes.length ? first?.q : last, true),
    cutoff: stage.writes.length ? 'firstWrite' : 'reply', finalWrites, reply: inspect(last, false) };
}

/** Accept a locally verified reviewFrame, or its report, rows and current
 * events. A supplied, already sealed prediction cross-checks write versions.
 * Only trusted host code may inject a sourceVerifier for isolated tests. */
export function forwardDelivery({ frame, report = diagnose(frame.data, frame.through), current = frame.data.events,
  rows = current.filter(e => e.kind === 'provider.finished' && e.traceSeq <= report.through)
    .map(e => ({ seq: e.traceSeq, purpose: e.purpose, saved: frame.local[e.traceSeq] })),
  prediction, sourceVerifier = localSourceEvidence }) {
  if ((prediction && report.through !== prediction.through) || report.requests.length > 256) throw Error('FORWARD_DELIVERY_CURSOR');
  const plan = forwardPlan();
  const history = localInputHistory(rows, report, current);
  const splits = localSplits(rows, report, current, true);
  const routes = localReadDestinations(history, splits, report, current);
  const events = new Map(current.filter(e => e.traceSeq <= report.through).map(e => [e.traceSeq, e]));
  const journal = [...events.values()].filter(e => e.kind === 'journal.link'
    && ['message.user', 'message.assistant', 'tool.finished'].includes(e.fields.type));
  const saved = new Map(rows.filter(r => r.seq <= report.through).map(r => [r.seq, r.saved]));
  const points = new Map(), bySource = new Map();
  for (const record of history.records) {
    if (record.boundary !== 'forwarded') continue;
    const q = report.requests[record.q - 1], data = saved.get(record.end);
    points.set(q.q, { q, record, saved: data, messages: JSON.parse(data.inputs[0].body).messages });
  }
  const writes = confirmedWrites(plan, report, points, events, prediction);
  const sources = plan.stages.map((_, i) => Object.assign({}, plan.files, ...plan.stages.slice(0, i + 1).map(s => s.add)));
  for (const d of routes.reads) {
    const action = report.actions[d.action - 1], bound = bindProposal(action, points.get(d.origin), plan);
    const mark = events.get(action.returned)?.fields.read;
    if (!bound || !mark || action.read.version !== mark.fileVersion) continue;
    const read = { action, id: bound.id, path: bound.path, mark, direct: [] };
    const index = report.runs.findIndex(r => r.run === action.run);
    if (!sources[index]) continue;
    read.phase = index + 1;
    if (plan.outputs.includes(read.path)) {
      const w = writes.findLast(w => w.path === read.path && w.phase < read.phase);
      if (!w || w.version !== action.read.version || !(w.effectSeq < action.entered)) continue;
      read.expected = w.content;
    } else read.expected = sources[index][read.path];
    if (typeof read.expected !== 'string') continue;
    read.summary = summaryInput(read, d.summary, points);
    bySource.set(d.source, read);
  }
  const requested = report.budgets.some(b => b.readEvidence?.state === 'lines' && b.q != null);
  const evidence = requested && sourceVerifier ? sourceVerifier(rows, report, current)
    : { requests: [], incomplete: requested };
  const context = { bySource, events, journal, originals: sources.at(-1), budgets: report.budgets, evidence };
  for (const point of points.values()) directCopies(context, point);
  const projected = [...points.values()].reduce((n, p) =>
    n + p.q.inputs.filter(s => s.kind === 'supplemented_read').length, 0);
  const verified = [...bySource.values()].reduce((n, r) =>
    n + r.direct.filter(d => d.state === 'annotated').length, 0);
  const annotationChecksIncomplete = evidence.incomplete || projected !== verified;
  const phases = plan.stages.map((s, i) => phaseView({ plan, report, writes, points, bySource, events }, s, i));
  const unknownChanges = writes.filter(w => !w.q).length;
  const sdkOnly = history.records.length - points.size;
  return { kind: 'forward-delivery', frozenGradeChanged: false, through: report.through,
    incomplete: !!(report.partial || history.incomplete || history.skipped.length || splits.gaps || splits.limited
      || routes.incomplete || annotationChecksIncomplete || unknownChanges || sdkOnly || report.gaps.includes('unsupported')),
    skippedRequests: history.skipped.length, unknownChanges, annotationChecksIncomplete, projections: { projected, verified },
    verifiedForwards: points.size, replayed: [...points.values()].filter(p => p.record.replay).length, sdkOnly,
    totals: { beforeFirstWrite: tally(phases.flatMap(p => p.beforeFirstWrite.items)),
      finalWrites: tally(phases.flatMap(p => p.finalWrites.flatMap(w => w.items))),
      reply: tally(phases.flatMap(p => p.reply.items)) }, phases };
}
