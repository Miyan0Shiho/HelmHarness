/** Derive a private prediction using just the joined diagnostic export and local
 * streams. This reader deliberately has no access to the task, oracle, wire meter,
 * execution result or its workspace snapshots. Intended for isolated synthetic runs. */
import { diagnose } from '../trace/diagnose.mjs';

function value(v) {
  try { return JSON.parse(v); } catch { return null; }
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
    const forwarded = step?.dispatches.find(d => d.forwarded != null)?.forwarded;
    if (forwarded != null) forwardedSeqs.push(forwarded);
    const usable = raw && step?.terminal && step?.end && step?.dispatches.length === 1
      && step.dispatches[0].forwarded && !step.slotsTruncated;
    const src = { q: r.q, phase, run: r.run, seq: r.seq, end, purpose: r.purpose, source: step?.source,
      usage: step?.usage, finish: step?.finish, valid: !!usable, forwarded: forwarded != null };
    sources.push(src);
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
      const complete = a.read?.coverage === 'whole' && a.read.exactUtf8 && a.path.includes(path)
        && !!a.read.version && a.rawEqualsReceipt === true;
      const forwarded = a.nextReceiptBoundary === 'forwarded' && a.nextReceiptQ > q;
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
    const end = sources.find(s => s.q === r.lastQ && s.valid && s.purpose === 'answer' && s.finish === 'stop');
    return { phase: i + 1, status: r.outcome, q, lastAttemptQ, files: Object.fromEntries(files),
      finalText: end ? frame.local[end.end].content : null };
  });
  const summaries = report.summaries.map(s => ({ trigger: s.trigger, seq: s.seq, requests: s.requests,
    prefix: s.prefix, retained: s.retained, result: s.result, installed: s.replaced, terminal: s.terminal }));
  return { through: report.through, gaps: report.gaps, partial: report.partial,
    calls: forwardedSeqs.length, phases, sources, summaries, reads, writes, approvals, signals };
}
