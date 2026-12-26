import { localInputHistory } from './local-input-history.mjs';
import { localReadCounts } from './local-read-counts.mjs';
import { localReadDestinations } from './local-read-destinations.mjs';
import { wholeReadBody } from './local-read-receipt.mjs';
import { localSplits } from './local-splits.mjs';

/**
 * Private viewer only. A complete file observation, its receipt in a request
 * and a delivered verification reminder are three independent facts. None of
 * them verifies that a conclusion follows from the user's original inputs.
 */
export function localWriteChecks(rows, report, current) {
  const blank = (incomplete, limited = false) => ({ checks: [], skipped: 0, denied: 0, incomplete, limited });
  const result = blank(false), limit = new Error(), encoder = new TextEncoder();
  const bytes = s => encoder.encode(s).length;
  const id = v => typeof v === 'string' && /^h_[a-f0-9]{32}$/.test(v);
  const exact = (m, text) => m?.chars === text.length && m.bytes === bytes(text);
  const one = (items, predicate) => {
    const hits = items?.filter(predicate);
    return hits?.length === 1 ? hits[0] : null;
  };
  const events = new Map(), journal = [], journalSizes = new Map(), repeated = new Set();
  const packets = new Map(), byEnd = new Map(), files = new Map(), reads = new Map(), guides = new Map();
  const barriers = [], writers = [], ends = new Map(), seen = new Map();
  let remaining = 32 * 1024 * 1024, work = 0;
  function remember(e, kind, key) {
    if (!key) return;
    const k = JSON.stringify([e.runId, kind, key]);
    if (seen.has(k)) {
      repeated.add(seen.get(k));
      repeated.add(e.traceSeq);
    } else seen.set(k, e.traceSeq);
  }
  function collect() {
    if (report.inherited || report.gaps.some(g => ['unsupported', 'corrupt', 'unavailable', 'dropped'].includes(g))) return false;
    // The SDK recorder may start after session creation. A verified suffix
    // can prove an entire later operation, never the missing prefix.
    const order = report.sessionOrder;
    let last = (current[0]?.traceSeq ?? 1) - 1, prev = 0, jump = 0, observedBytes = 0;
    // Marker position limits do not remove events or affect file identity.
    // The independent trace overview must still have no gaps at all.
    if (order === null || order && (report.partial || report.scope !== 'session'
      || report.gaps.some(g => !['position_limit', 'clipped_tags'].includes(g))
      || order.rows !== report.captured || order.firstSeq !== last + 1 || order.through !== report.through
      || !Array.isArray(order.jumps))) return false;
    if (!order && last && (report.scope !== 'session' || !(report.gaps.includes('window')
      || report.partial && report.gaps.includes('cursor_restricted')))) return false;
    result.incomplete = (!order && !!last) || report.gaps.includes('window');
    const ids = new Set();
    for (const e of current) {
      if (e.traceSeq > report.through && report.partial) continue;
      if (!Number.isSafeInteger(e.traceSeq) || e.traceSeq <= last || e.traceSeq > report.through
        || e.kind === 'capture.gap' || !e.traceId || e.traceId !== current[0].traceId) return false;
      if (e.traceSeq !== last + 1) {
        const pair = order?.jumps[jump++];
        if (pair?.[0] !== last || pair[1] !== e.traceSeq) return false;
      }
      if (order) {
        // traceSeq is attached by the reader after loading the stored JSON.
        // Compare the expanded byte total, including for packed observations.
        if (e.schemaVersion !== 1 || typeof e.eventId !== 'string' || !e.eventId || ids.has(e.eventId)) return false;
        ids.add(e.eventId);
        const { traceSeq, ...stored } = e;
        observedBytes += bytes(JSON.stringify(stored));
      }
      last = e.traceSeq;
      events.set(last, e);
      const f = e.fields;
      if (e.kind === 'journal.link') {
        if (!Number.isSafeInteger(e.journalSeq) || e.journalSeq <= prev) return false;
        prev = e.journalSeq;
        if (['message.user', 'message.assistant', 'tool.finished'].includes(f.type)) journal.push(last);
        if (f.type === 'tool.finished' || f.type === 'approval.requested') remember(e, f.type, f.call);
        if (['approval.requested', 'approval.resolved'].includes(f.type)) remember(e, f.type + '.id', f.approval);
      }
      if (e.kind === 'context.budget') journalSizes.set(last, journal.length);
      if (e.kind === 'tool.executing' || e.kind === 'tool.returned') remember(e, e.kind, f.call);
      if (e.kind === 'tool.executing' && f.tool === 'write_file') writers.push(e);
      if (e.kind === 'tool.effect' && (['checkpoint_error', 'uncaptured'].includes(f.stage)
        || f.stage?.startsWith('restore_') && !f.entry
        || f.stage === 'changed' && !f.path?.version)) barriers.push(last);
    }
    if (events.size !== report.captured || last !== report.through
      || order && (jump !== order.jumps.length || observedBytes !== order.eventBytes)) return false;
    for (const row of rows) if (row.seq <= report.through) {
      if (byEnd.size >= 8192) throw limit;
      byEnd.set(row.seq, row);
    }
    for (const a of report.actions) {
      if ([a.seq, a.entered, a.returned, a.observedAt].some(s => s != null && !events.has(s))
        || a.changes.some(c => !events.has(c.seq))) return false;
    }
    for (const file of report.files) {
      if (files.has(file.pathId) || file.versions.some(v => !events.has(v.seq))
        || file.restores.some(s => !events.has(s))) return false;
      files.set(file.pathId, file);
    }
    return true;
  }

  // Only decode inputs independently tied to the terminal and actual wire.
  function messages(p) {
    return p.messages ??= JSON.parse(p.saved.inputs[0].body).messages;
  }
  function authorized(a, start) {
    const permission = one(a.decisions, d => d.stage === 'permission');
    const prep = one(a.decisions, d => d.stage === 'prepare');
    if (!permission || prep?.outcome !== 'ready' || !id(a.prepared) || prep.version !== a.prepared
      || start.prepared?.version !== a.prepared || !id(a.effective) || start.effective?.version !== a.effective
      || !(a.seq < permission.seq && permission.seq < prep.seq && prep.seq < a.entered)
      || a.decisions.some(d => d.changed || ['deny', 'block', 'superseded'].includes(d.outcome)
        || d.stage === 'pre_hook' && d.version != null && d.version !== a.effective
        || d.stage === 'approval' && d.outcome !== 'approved')) return false;
    if (permission.outcome === 'allow') return !a.approval && !a.prompted && !a.resolved && !start.approval;
    const ask = events.get(a.prompted), answer = events.get(a.resolved);
    return permission.outcome === 'ask' && a.approval === 'approved' && id(start.approval)
      && prep.seq < a.prompted && a.prompted < a.resolved && a.resolved < a.entered
      && ask?.fields.type === 'approval.requested' && answer?.fields.type === 'approval.resolved'
      && ask.runId === a.run && answer.runId === a.run && ask.fields.call === a.call
      && ask.fields.approval === start.approval && answer.fields.approval === start.approval
      && ask.fields.input?.version === a.effective && answer.fields.decision === 'approved';
  }

  // Match the actual slot, proposal, approval, invocation and immutable receipt.
  // A valid provider proposal alone is never a successful write or read.
  function executed(a) {
    const p = packets.get(a.originQ), q = p?.q, start = events.get(a.entered), end = events.get(a.returned);
    const receipt = events.get(a.observedAt), output = p?.end.fields;
    if (a.child || a.execution !== 'returned' || a.error !== false || !a.rawEqualsReceipt || !id(a.content)
      || !id(a.call) || !id(a.proposedVersion) || !id(a.pathId) || a.pathSource !== 'executor' || !a.run
      || a.originState !== 'answer_matched' || q?.purpose !== 'answer' || q.run !== a.run || p.row.partial
      || q.delivery.assistant !== a.seq || q.delivery.terminal !== p.record.end || q.delivery.state !== 'answer_matched'
      || output.finish !== 'tool_calls' || output.slotsTruncated !== false || start?.kind !== 'tool.executing'
      || end?.kind !== 'tool.returned' || end.fields.outcome !== 'returned' || end.fields.aborted
      || end.fields.blocks > 0 || end.fields.structured
      || receipt?.kind !== 'journal.link' || receipt.fields.type !== 'tool.finished' || receipt.fields.role !== 'tool'
      || receipt.fields.error !== false || receipt.fields.content?.bytes !== end.fields.rawResult?.bytes
      || receipt.fields.content?.chars !== end.fields.rawResult?.chars
      || receipt.journalSeq !== a.journalResult || start.fields.path?.version !== a.pathId
      || receipt.fields.content?.version !== a.content || end.fields.rawResult?.version !== a.content
      || [a.prompted, a.resolved, a.entered, a.returned, a.observedAt].some(n => repeated.has(n))
      || [start, end, receipt].some(e => e.runId !== a.run || e.fields.call !== a.call || e.fields.tool !== a.tool)
      || !(p.record.end < a.seq && a.seq < a.entered && a.entered < a.returned && a.returned < a.observedAt)
      || !authorized(a, start.fields)) return null;
    const slot = one(output.slots, t => t.call === a.call);
    const call = one(output.output?.calls, t => t.call === a.call);
    if (slot?.tool !== a.tool || slot.offered !== true || !Number.isSafeInteger(slot.index) || slot.index < 0
      || !one(output.slots, t => t.index === slot.index) || call?.tool !== a.tool
      || call.arguments?.version !== a.proposedVersion) return null;
    const tool = one(p.saved.tools, t => t.index === slot.index), raw = tool?.arguments;
    if (tool?.name !== a.tool || typeof raw !== 'string' || raw.length !== slot.argumentChars) return null;
    if (raw.length > 1024 * 1024 || (remaining -= bytes(raw)) < 0) throw limit;
    if (!exact(call.arguments, raw)) return null;
    let args;
    try { args = JSON.parse(raw); } catch { return null; }
    const effective = JSON.stringify(args);
    if (typeof args?.path !== 'string' || args.path.length > 512
      || raw.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1 !== Object.keys(args).length
      || !exact(start.fields.effective, effective) || raw === effective && a.proposedVersion !== a.effective) return null;
    const path = args.path.replace(/^\.[\\/]/, '').replaceAll('\\', '/');
    if (/[:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(path)
      || path.split('/').some(s => !s || s === '.' || s === '..') || !exact(start.fields.path, path)) return null;
    return { path, args, raw, tool };
  }

  // Where a write is echoed in the next recorded answer, compare the entire
  // proposal. Identical byte counts do not identify a path or the submitted text.
  function echo(a, item) {
    const p = packets.get(a.nextReceiptQ);
    if (!p || p.q.run !== a.run || p.q.purpose !== 'answer') return null;
    const r = one(p.record.receipts, m => m.receipt === a.observedAt);
    const prior = one(p.q.inputs, m => m.kind === 'journal_position' && m.role === 'assistant' && m.source === a.seq);
    if (!r || !prior || prior.position >= r.position - 1) return false;
    const data = messages(p), id = data[r.position - 1]?.tool_call_id;
    const calls = events.get(r.wire).fields.messages[prior.position]?.calls;
    const call = one(calls, c => c.call === a.call);
    const actual = data[prior.position]?.tool_calls;
    const orig = one(actual, c => c.id === id);
    return !!id && (item.tool.id == null || item.tool.id === id) && call?.tool === a.tool
      && call.arguments?.version === a.proposedVersion && orig?.type === 'function'
      && actual[calls.indexOf(call)] === orig && orig.function?.name === a.tool && orig.function.arguments === item.raw;
  }
  function write(a, change, v) {
    const item = executed(a), f = events.get(change?.seq), start = events.get(a.entered)?.fields;
    if (!item || !v || v.proposal !== a.seq || v.executor !== a.entered || v.receipt !== a.observedAt
      || !id(a.intendedFile) || a.changes.length !== 1 || a.disk !== 'change_observed'
      || change.source !== 'direct' || change.pathId !== a.pathId || change.exists !== true
      || !id(change.after) || f?.kind !== 'tool.effect' || f.runId !== a.run || f.fields.call !== a.call
      || f.fields.stage !== 'changed' || f.fields.source !== 'direct' || f.fields.path?.version !== a.pathId
      || v.after !== change.after || f.fields.afterVersion !== change.after || start.proposedVersion !== a.intendedFile
      || Object.keys(item.args).length !== 2 || typeof item.args.content !== 'string'
      || /[\x00\ud800-\udfff]/u.test(item.args.content) || start.proposedBytes !== bytes(item.args.content)
      || !exact(start.prepared, JSON.stringify({ path: item.args.path, content: item.args.content }))) return null;
    const confirmed = echo(a, item);
    if (confirmed === false) return null;
    const before = events.get(one(a.capture, m => m.stage === 'before')?.seq);
    const target = one(before?.fields.targets, t => t.path?.version === a.pathId);
    if (!target || before.runId !== a.run || before.fields.call !== a.call || before.fields.stage !== 'before'
      || target.version !== change.before || change.before !== v.before || f.fields.beforeVersion !== v.before
      || !(a.entered < before.traceSeq && before.traceSeq < v.seq && v.seq < a.returned)) return null;
    if (change.after !== a.intendedFile) return { mismatch: true, path: item.path, confirmed };
    if (v.matchesProposal !== true || !change.match || change.bytes !== start.proposedBytes || v.bytes !== change.bytes
      || f.fields.bytes !== change.bytes || !exact(f.fields.observed, item.args.content)) return null;
    return { ...item, confirmed };
  }

  // The progress slot can also hold stall or permission advice. Recognize
  // this specific host instruction, never a similarly sized system message.
  const reminder = 'A full read matched the bytes submitted in an earlier successful write. '
    + 'Before reporting correctness, independently check the conclusions against original inputs and user requirements. '
    + 'Recompute derived values, resolve conflicting records and verify field assignments. '
    + 'Respect any restrictions on edits. If verification is incomplete, say what remains uncertain.';
  function guide(p) {
    const { q, record } = p;
    if (q.purpose !== 'answer') return;
    const m = one(q.inputs, x => x.kind === 'read_progress_guide');
    if (!m || m.role !== 'system' || q.inputs[m.position] !== m) return;
    const budget = events.get(m.source), data = budget?.fields, progress = data?.readProgress, pairs = progress?.readbacks;
    const actual = events.get(record.wire).fields.messages[m.position], body = messages(p)[m.position];
    if (budget?.kind !== 'context.budget' || budget.runId !== q.run || budget.step !== q.step || budget.traceSeq >= q.seq
      || !Number.isSafeInteger(data.historyCandidates) || data.historyRange?.[1] !== data.historyCandidates
      || progress?.action !== 'guide' || !id(progress.guide) || progress.guide !== m.version
      || !Number.isSafeInteger(progress.consecutive) || progress.consecutive < 0 || progress.consecutive >= 2
      || (progress.recentFailures ?? 0) >= 2 || !Number.isSafeInteger(progress.total)
      || actual?.role !== 'system' || actual.content?.version !== m.version || body?.role !== 'system' || body.content !== reminder
      || !Array.isArray(pairs) || !pairs.length || pairs.length > 32 || pairs.length > progress.total) return;
    const used = new Set();
    for (const pair of pairs) {
      if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(Number.isSafeInteger)) return;
      const [r, w] = pair;
      if (!(w >= 0 && w < r && r < data.historyCandidates) || used.has(r) || used.has(w)) return;
      used.add(r);
      used.add(w);
    }
    const offset = data.historyCandidates - journalSizes.get(m.source);
    function at(position) {
      const seq = journal[position - offset];
      // Missing messages cannot be recovered just by subtracting counts.
      if (offset && !(offset > 0 && one(q.inputs, b => b.kind === 'journal_position' && b.role === 'tool'
        && b.historyOffset === offset && b.history === position && b.budget === m.source && b.source === seq))) return null;
      return seq;
    }
    for (const [r, w] of pairs) {
      const seq = at(r), write = at(w), read = events.get(seq);
      if (!write || read?.runId !== q.run || !Number.isSafeInteger(read.step) || read.step + 1 !== q.step || read.fields.tool !== 'read_file'
        || read.fields.type !== 'tool.finished' || read.fields.error !== false) continue;
      guides.set(seq, guides.has(seq) ? null : { write, point: {
        q: q.q, wire: record.wire, position: m.position + 1, boundary: record.boundary, replay: record.replay, seq: m.source,
      } });
    }
  }

  // A whole read can precede a local refusal or an unopened answer. In
  // that case compare the recorded file versions but report no delivery.
  function readBack(w, item, v, r) {
    const { a, route, checked } = r;
    const proposed = executed(a), file = a.read;
    if (!proposed || proposed.path !== item.path || !route || !id(file?.version) || file.pathId !== w.pathId
      || a.pathId !== w.pathId || a.read.coverage !== 'whole' || !file.exactUtf8 || a.seq <= w.observedAt
      || Object.keys(proposed.args).some(k => !['path', 'offset', 'limit'].includes(k))
      || (proposed.args.offset ?? 0) !== 0 || Object.hasOwn(proposed.args, 'limit')
        && (!Number.isSafeInteger(proposed.args.limit) || proposed.args.limit < file.lines)) return null;
    const mark = events.get(a.returned).fields.read;
    const link = { r: route.action, read: a.observedAt, answer: null, summary: null, guide: null };
    if (mark?.fileVersion !== file.version || mark.path?.version !== a.pathId) return null;
    if (file.version !== v.after) return { ...link, state: 'mismatch' };
    if (file.bytes !== v.bytes || file.returnedChars !== item.args.content.length
      || file.selectedChars !== file.returnedChars || file.start !== 0 || file.end !== file.lines) return null;
    if (route.answer || route.summary) {
      if (!checked) return null;
      const point = route.answer ?? route.summary.pieces[0];
      const part = p => messages(packets.get(p.q))[p.position - 1].content;
      const text = route.answer ? part(point) : route.summary.pieces.map(p => part(p).slice(p.from, p.to)).join('');
      if ((remaining -= text.length) < 0) throw limit;
      if (wholeReadBody(item.path, text, file, mark) !== item.args.content) return null;
      const dst = packets.get(point.q);
      if (route.answer && dst.q.run === w.run) link.answer = { ...route.answer, replay: dst.record.replay };
      if (route.summary && route.summary.pieces.every(p => packets.get(p.q)?.q.run === w.run)) {
        const { first, last, boundary } = route.summary;
        link.summary = { first, last, boundary };
      }
    } else {
      const next = report.requests[a.nextReceiptQ - 1];
      if (next?.run === w.run && next.tries.some(t => t.end)) return null;
      // No packet text to compare. Check the recorded header dimensions
      // independently; never synthesize a private input or a destination.
      const n = file.headerMode === 'physical' ? file.physicalLines : file.lines;
      if (!Number.isSafeInteger(n) || n < 0) return null;
      const header = item.path + ' — ' + (n ? 'lines 1-' + n + ' of ' + n : 'EOF (0 lines)') + '\n';
      const raw = events.get(a.returned).fields.rawResult;
      if (raw.chars !== header.length + file.returnedChars || raw.bytes !== bytes(header) + v.bytes) return null;
    }
    const hint = guides.get(a.observedAt);
    if (hint?.write === w.observedAt) link.guide = hint.point;
    return { ...link, state: 'matched' };
  }
  function inspect(a, index) {
    if (a.tool !== 'write_file') return;
    if (a.child || !a.entered) {
      if (!a.child && (a.approval === 'denied' || a.decisions.some(d => d.outcome === 'deny'))) result.denied++;
      else result.skipped++;
      return;
    }
    const change = a.changes[0], file = files.get(a.pathId), versions = file?.versions;
    const i = versions?.findIndex(v => v.seq === change?.seq), v = versions?.[i];
    const c = { w: index + 1, r: null, q: a.originQ, seq: change?.seq ?? a.entered, path: null,
      state: 'unverified', write: a.observedAt, read: null, answer: null, summary: null, guide: null };
    result.checks.push(c);
    const item = write(a, change, v);
    if (!item) return;
    if (item.confirmed) c.path = item.path;
    if (item.mismatch) { c.state = 'mismatch'; return; }
    const next = versions[i + 1], until = next?.seq ?? Infinity;
    if ((work += barriers.length + file.restores.length + writers.length + v.readbacks.length) > 2_000_000) throw limit;
    const during = s => a.entered < s && s < until;
    if (barriers.some(during) || file.restores.some(during) || next?.executor && next.executor < a.observedAt
      || writers.some(e => e.traceSeq !== a.entered && e.traceSeq !== next?.executor && e.traceSeq < until
        && (!ends.get(e.traceSeq) || a.entered < ends.get(e.traceSeq))
        && (!e.fields.path?.version || e.fields.path.version === a.pathId))) return;
    c.state = 'unread';
    for (const back of v.readbacks) {
      const r = reads.get(back.returned);
      if (r?.a.run !== a.run || r.a.entered <= a.observedAt || !(r.a.observedAt < until)
        || next?.executor && next.executor <= r.a.observedAt) continue;
      const hit = readBack(a, item, v, r);
      if (!hit) {
        // A conflicting version in even a partial read breaks continuity.
        // Do not skip it in search of a more convenient later match.
        if (back.same === false) {
          Object.assign(c, { state: 'unverified', r: null, read: null, answer: null, summary: null, guide: null });
          return;
        }
        if (!c.r) c.state = 'unverified';
        continue;
      }
      c.path = item.path;
      if (!c.r || hit.state === 'mismatch') Object.assign(c, hit);
      if (c.state === 'mismatch') break;
    }
    if (next && c.state !== 'mismatch') c.state = 'overwritten';
  }

  try {
    if (report.captured > 131072 || report.requests.length > 8192 || report.actions.length > 4096) throw limit;
    if (!collect()) return blank(true);
    const history = localInputHistory(rows, report, current);
    if (history.incomplete) return blank(true, history.limited);
    const splits = localSplits(rows, report, current, true);
    const routes = localReadDestinations(history, splits, report, current);
    if (routes.incomplete) return blank(true, splits.limited);
    const counts = localReadCounts(routes, history, rows, report, current);
    if (counts.incomplete) return blank(true, counts.limited);
    result.incomplete ||= splits.gaps > 0 || history.skipped.some(s => s.why !== 'blocked');
    for (const record of history.records) {
      const q = report.requests[record.q - 1], row = byEnd.get(record.end), saved = row.saved, end = events.get(record.end);
      if (end.runId !== q.run || events.get(record.wire)?.runId !== q.run || events.get(q.seq)?.runId !== q.run
        || end.fields.finish !== q.tries[0].finish || typeof saved.content !== 'string' || saved.content.length !== end.fields.contentChars
        || typeof saved.reasoning_content !== 'string' || saved.reasoning_content.length !== end.fields.opaqueChars) return blank(true);
      const p = { record, q, row, saved, end };
      packets.set(q.q, p);
      guide(p);
    }
    const receipts = new Map(routes.reads.map(d => [d.source, d]));
    const checked = new Set(counts.checks.map(r => r.source));
    for (const a of report.actions) {
      if (a.tool === 'write_file' && a.entered) ends.set(a.entered, a.returned);
      if (a.tool !== 'read_file' || !a.returned) continue;
      if (reads.has(a.returned)) return blank(true);
      reads.set(a.returned, { a, route: receipts.get(a.observedAt), checked: checked.has(a.observedAt) });
    }
    report.actions.forEach(inspect);
    return result;
  } catch (e) { return blank(true, e === limit); }
}
