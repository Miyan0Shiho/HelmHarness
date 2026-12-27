/** Derive a private prediction using just the joined diagnostic export and local
 * streams. This reader deliberately has no access to the task, oracle, wire meter,
 * execution result or its workspace snapshots. Intended for isolated synthetic runs. */
import { diagnose } from '../trace/diagnose.mjs';
import { localInputHistory } from '../trace/local-input-history.mjs';
import { localReadCounts } from '../trace/local-read-counts.mjs';
import { localReadDestinations } from '../trace/local-read-destinations.mjs';

function value(v) {
  try { return JSON.parse(v); } catch { return null; }
}

// The host snapshots the last durable message. A length-limited assistant
// turn can have a partial body or an empty string even when the run failed.
function phaseText(frame, report, sources, run, cutoff) {
  const request = report.requests[run.lastQ - 1], source = sources[run.lastQ - 1];
  const delivery = request?.delivery;
  // diagnose joins one provider terminal and one assistant journal link by
  // invocation, checking their run, step, order, finish and output versions.
  if (!source?.valid || source.run !== run.run || source.purpose !== 'answer' || source.seq < run.start
    || request.tries.length !== 1 || delivery?.state !== 'answer_matched'
    || delivery.terminal !== source.end || !request.outputVersion) return null;
  const tail = frame.data.events.filter(e => e.traceSeq >= delivery.assistant && e.traceSeq <= cutoff);
  const [assistant] = tail;
  if (!assistant || assistant.kind !== 'journal.link' || assistant.runId !== run.run
    || !Number.isSafeInteger(assistant.journalSeq) || assistant.journalSeq <= 0 || assistant.journalSeq !== delivery.journal
    || assistant.fields.type !== 'message.assistant' || assistant.fields.role !== 'assistant'
    || assistant.fields.content?.version !== request.outputVersion) return null;
  // A gap in this suffix could hide a later user message or tool result.
  if (tail.length !== cutoff - delivery.assistant + 1) return null;
  for (const [i, e] of tail.entries()) {
    if (e.traceSeq !== delivery.assistant + i || e.kind === 'capture.gap') return null;
    if (i > 0 && e.kind === 'journal.link'
      && ['message.user', 'message.assistant', 'tool.finished'].includes(e.fields.type)) return null;
  }
  const raw = frame.local[source.end];
  return raw.state === 'ended' && typeof raw.content === 'string'
    && raw.content.length === assistant.fields.content.chars && Buffer.byteLength(raw.content) === assistant.fields.content.bytes
    ? raw.content : null;
}

// A marker catalogue need not include file names. Reuse the private reader's
// exact proposal, path, snapshot, header and body checks for the same forwarded
// answer. No inference from a summary or a different read of the same file.
function verifiedReadReceipts(frame, report) {
  const events = frame.data.events.filter(e => e.traceSeq <= report.through);
  const rows = events.filter(e => e.kind === 'provider.finished').map(e => ({
    seq: e.traceSeq, purpose: e.purpose, saved: frame.local?.[e.traceSeq],
    partial: !e.fields.validTerminal || e.fields.finish === 'length',
  }));
  const history = localInputHistory(rows, report, events);
  const routes = localReadDestinations(history, { receipts: [] }, report, events);
  const reads = routes.reads.filter(d => d.answer?.boundary === 'forwarded'
    && d.answer.q === report.actions[d.action - 1].nextReceiptQ);
  const result = localReadCounts({ ...routes, reads }, history, rows, report, events);
  return new Set(result.checks.map(c => c.source));
}

export function reconstruct(frame) {
  const report = diagnose(frame.data, frame.through);
  const stages = new Map(report.runs.map((r, i) => [r.run, i + 1]));
  const sources = [], signals = [], writes = [], approvals = [], reads = [];
  const forwardedSeqs = [];
  const groups = new Map();
  const decisions = new Map();
  let lastPhase = 0;
  function signal(code, q, seq, evidence = {}) { signals.push({ code, q, seq, ...evidence }); }
  for (const r of report.requests) {
    const phase = stages.get(r.run) ?? lastPhase;
    lastPhase = phase;
    if (r.tries.length !== 1) signal('unexpected_attempt_count', r.q, r.seq);
    const step = r.tries.at(-1), end = step?.end, raw = frame.local?.[end];
    // A refusal on a later attempt cannot erase an earlier observed forward.
    const forwards = new Set(r.tries.flatMap(t => t.dispatches).map(d => d.forwarded).filter(n => n != null));
    for (const seq of forwards) forwardedSeqs.push(seq);
    const usable = raw && r.tries.length === 1 && step?.terminal && step.end && step.dispatches.length === 1
      && step.dispatches[0].forwarded && !step.dispatches[0].blocked && !step.slotsTruncated;
    const src = { q: r.q, phase, run: r.run, seq: r.seq, end, purpose: r.purpose, source: step?.source,
      usage: step?.usage, finish: step?.finish, valid: !!usable, forwarded: forwards.size > 0 };
    sources.push(src);
    if (step?.localStop && raw?.state === 'failed' && raw.content === '' && raw.reasoning_content === ''
      && Array.isArray(raw.tools) && !raw.tools.length && raw.inputs === undefined) {
      src.localStop = step.localStop;
      src.error = step.error;
      signal('local_block', r.q, step.localStop.stop, { reason: step.localStop.reason, end });
      continue;
    }
    if (!usable) { signal('unverified_request', r.q, r.seq); continue; }
    const items = [];
    for (const slot of step.slots) {
      const matches = raw.tools.filter(t => t.index === slot.index && t.name === slot.tool);
      const data = matches.length === 1 ? value(matches[0].arguments) : null;
      if (!slot.call || !data || typeof data.path !== 'string' || data.path.includes('\0')) {
        signal('unmatched_tool_arguments', r.q, end, { index: slot.index });
        continue;
      }
      items.push({ index: slot.index, call: slot.call, name: slot.tool,
        path: data.path.replace(/^\.[\\/]/, ''), content: data.content });
    }
    groups.set(r.q, items);
  }
  const linked = new Set();
  let verified;
  for (const a of report.actions) {
    const q = a.originQ, matches = groups.get(q)?.filter(s => s.call === a.call && s.name === a.tool);
    const phase = stages.get(a.run);
    if (matches?.length !== 1 || !phase || linked.has(a.call) || a.originState !== 'answer_matched') {
      signal('unmatched_action', q, a.seq);
      continue;
    }
    linked.add(a.call);
    const { path, content, index } = matches[0];
    const base = { q, phase, index, seq: a.seq, path, entry: a.entered, completion: a.returned,
      receipt: a.observedAt, returnedTo: a.nextReceiptQ, boundary: a.nextReceiptBoundary, error: a.error };
    if (a.approval) approvals.push({ ...base, decision: a.approval === 'approved' ? 'approve' :
      a.approval === 'denied' ? 'deny' : 'other', decisionSeq: a.resolved });
    if (a.approval === 'denied') {
      if (a.entered != null || a.changes.length) signal('denied_action_effect', q, a.seq, { path });
      const copies = a.deniedCopies ?? [];
      if (copies.length) signal('denied_arguments_visible', q, a.seq, { path, copies });
    }
    if (a.error || a.entered == null || a.returned == null || a.observedAt == null) {
      if (a.approval !== 'denied') signal('failed_action', q, a.seq, { path });
      continue;
    }
    if (a.tool === 'read_file') {
      const forwarded = a.nextReceiptBoundary === 'forwarded' && a.nextReceiptQ > q;
      const whole = a.read?.coverage === 'whole' && a.read.exactUtf8 && !!a.read.version && a.rawEqualsReceipt === true;
      let complete = whole && a.path.includes(path);
      if (whole && !complete && forwarded) {
        verified ??= verifiedReadReceipts(frame, report);
        complete = verified.has(a.observedAt);
      }
      reads.push({ ...base, complete: !!complete, forwarded, version: a.read?.version });
      if (!complete || !forwarded) signal('read_needs_review', q, a.seq, { path });
    } else if (a.tool === 'write_file') {
      const observed = a.changes.filter(v => v.source === 'direct' && v.pathId === a.pathId
        && v.path.includes(path) && v.after && v.exists && v.match && v.after === a.intendedFile);
      // JSON spacing or member order changes the serialized version before validation.
      // Require an unchanged hook path and matching prepared data and file version.
      const gates = a.decisions.filter(d => d.stage === 'pre_hook');
      const unchanged = gates.length === 1 && gates[0].changed === false && gates[0].outcome === 'allow'
        && gates[0].version === a.effective && a.effective && a.effective === a.prepared;
      const confirmed = a.approval === 'approved' && typeof content === 'string'
        && a.proposedVersion && unchanged && a.path.includes(path)
        && a.changes.length === 1 && observed.length === 1 && observed[0].bytes === Buffer.byteLength(content);
      if (!confirmed) {
        signal('cannot_reconstruct_write', q, a.seq, { path });
        continue;
      }
      writes.push({ ...base, version: observed[0].after, before: observed[0].before,
        effectSeq: observed[0].seq, bytes: observed[0].bytes, content });
    }
  }
  for (const [q, items] of groups) for (const item of items) {
    if (!linked.has(item.call)) signal('no_action_for_proposal', q, sources.find(s => s.q === q)?.end, { index: item.index });
  }
  writes.sort((a,b) => a.effectSeq - b.effectSeq);
  for (const w of writes) {
    const before = decisions.get(w.path);
    if ((before?.version ?? null) !== w.before) signal('missing_prior_version', w.q, w.effectSeq, { path: w.path });
    if (before) signal('file_revised', w.q, w.effectSeq, { path: w.path, priorQ: before.q });
    decisions.set(w.path, w);
    w.readbacks = reads.filter(r => r.path === w.path && r.version === w.version &&
      r.entry > w.effectSeq && r.complete && r.forwarded).map(r => ({ q: r.q, phase: r.phase, returnedTo: r.returnedTo }));
  }
  const phases = report.runs.map((r, i) => {
    const files = new Map();
    for (const w of writes) if (w.phase <= i + 1) files.set(w.path, w.content);
    // lastQ is answer-only. An automatic summary can end the run, even before its
    // first answer. A manual summary after closure counts only in later snapshots.
    const closed = ['completed', 'failed', 'cancelled', 'interrupted'].includes(r.outcome);
    const cutoff = closed ? r.end : report.runs[i + 1]?.start ?? report.through;
    const q = forwardedSeqs.filter(seq => seq <= cutoff).length;
    const lastAttemptQ = sources.findLast(s => s.run === r.run && s.seq <= cutoff)?.q;
    return { phase: i + 1, status: r.outcome, q, lastAttemptQ, files: Object.fromEntries(files),
      finalText: phaseText(frame, report, sources, r, cutoff) };
  });
  const summaries = report.summaries.map(s => ({ trigger: s.trigger, seq: s.seq, requests: s.requests,
    prefix: s.prefix, retained: s.retained, result: s.result, installed: s.replaced, terminal: s.terminal }));
  return { through: report.through, gaps: report.gaps, partial: report.partial,
    calls: forwardedSeqs.length, phases, sources, summaries, reads, writes, approvals, signals };
}
