/**
 * One row per confirmed full read. A later answer can carry the same
 * journal receipt many times. A summary can incorporate it in parts.
 * Return coordinates, never the message, file name, content or arguments.
 * Inputs must all come from the same verified private cursor.
 */
export function localReadDestinations(history, splits, report, current) {
  const empty = () => ({ reads: [], incomplete: true });
  const valid = n => Number.isSafeInteger(n) && n > 0;
  if (history.incomplete || splits.limited || !Array.isArray(splits.receipts)
    || report.actions.length > 8192 || report.captured > 131072) return empty();
  const events = new Map(), origins = new Map(), byReceipt = new Map(), reads = [];
  try {
    for (const e of current) {
      if (e.traceSeq > report.through) continue;
      if (events.has(e.traceSeq) || e.kind === 'capture.gap') return empty();
      events.set(e.traceSeq, e);
    }
    if (events.size !== report.captured) return empty();
    for (const entry of history.records) {
      const q = report.requests[entry.q - 1];
      if (origins.has(entry.q) || q?.q !== entry.q || q.wire !== entry.wire || q.origin !== entry.boundary
        || q.tries.length !== 1 || q.tries[0].end !== entry.end || !events.has(entry.end)) return empty();
      origins.set(entry.q, entry);
    }
    for (const a of report.actions) {
      if (a.observedAt && events.has(a.observedAt))
        byReceipt.set(a.observedAt, byReceipt.has(a.observedAt) ? null : a);
    }
    const records = new Map();
    for (const [i, a] of report.actions.entries()) {
      const t = origins.get(a.originQ);
      if (a.child || a.originState !== 'answer_matched' || t?.purpose !== 'answer' || !a.run
        || report.requests[a.originQ - 1].run !== a.run || a.tool !== 'read_file' || a.error !== false
        || a.execution !== 'returned' || a.read?.coverage !== 'whole' || !a.read.exactUtf8
        || !a.pathId || a.pathId !== a.read.pathId || !a.read.version || !a.call || !a.content
        || !a.rawEqualsReceipt || !valid(a.journalResult) || byReceipt.get(a.observedAt) !== a
        || !(t.end < a.seq && a.seq < a.entered && a.entered < a.returned && a.returned < a.observedAt)) continue;
      const row = events.get(a.observedAt), f = row.fields;
      const match = (n, kind) => {
        const e = events.get(n);
        return e?.kind === kind && e.runId === a.run && e.traceId === row.traceId && e.fields.call === a.call && e.fields.tool === a.tool;
      };
      if (!match(a.entered, 'tool.executing') || !match(a.returned, 'tool.returned')
        || !match(a.observedAt, 'journal.link') || row.journalSeq !== a.journalResult
        || f.type !== 'tool.finished' || f.role !== 'tool' || f.error !== false
        || f.content?.version !== a.content || !valid(f.content.chars)) continue;
      records.set(a.observedAt, { action: i + 1, origin: a.originQ, source: a.observedAt,
        length: f.content.chars, answer: null, summary: null, local: null });
    }

    // Use exact recorded positions from the private input checker. Do not
    // infer a delivery from a text match, projection or a later re-read.
    for (const r of history.records) {
      if (r.purpose !== 'answer') continue;
      const q = report.requests[r.q - 1];
      for (const part of r.receipts) {
        const d = records.get(part.receipt);
        if (!d || d.answer || part.q !== r.q || part.wire !== r.wire || !(d.source < q.seq)) continue;
        const m = q.inputs[part.position - 1], a = byReceipt.get(d.source);
        if (m?.role !== 'tool' || m.kind !== 'journal_position' || m.call !== a.call || m.source !== d.source
          || m.version !== a.content || m.journal !== a.journalResult) continue;
        d.answer = { q: r.q, boundary: r.boundary, wire: r.wire, position: part.position };
      }
    }
    for (const path of splits.receipts) {
      const d = records.get(path.source), r = origins.get(path.first);
      if (!d || !r || d.summary || !(d.source < path.render && path.render < r.wire)
        || !(path.first <= path.last && path.last <= report.requests.length) || !path.pieces.length) continue;
      const render = events.get(path.render);
      if (render?.kind !== 'context.segment' || render.fields.stage !== 'render'
        || !render.compactionId || render.compactionId !== report.requests[path.first - 1].compaction) continue;
      let size = 0, next = path.pieces[0].q;
      const good = path.pieces.every(p => {
        const dest = origins.get(p.q);
        size += p.to - p.from;
        return p.q === next++ && p.q >= path.first && p.q <= path.last && dest?.purpose === 'summary'
          && dest.boundary === r.boundary && p.wire === dest.wire && p.from >= 0 && p.to > p.from
          && valid(p.position) && report.requests[p.q - 1].compaction === render.compactionId;
      });
      if (good && size === d.length && next === path.last + 1)
        // A segment with only the host wrapper has none of the receipt text.
        d.summary = { first: path.pieces[0].q, last: path.last, render: path.render, pieces: path.pieces, boundary: r.boundary };
    }
    // A blocked request proves no forwarding only for that attempt. Old
    // recordings may show only a projection, with no transport evidence.
    const blocks = new Map((history.skipped ?? []).filter(s => s.why === 'blocked').map(s => [s.q, s]));
    let checked = 0;
    for (const q of report.requests) {
      if (q.purpose !== 'answer' || q.tries.length !== 1 || !['blocked', 'projection'].includes(q.origin)) continue;
      const t = q.tries[0], end = events.get(t.end), req = events.get(q.seq);
      if (!end || !req || !req.modelCallId || req.kind !== 'model.requested' || end.kind !== 'provider.finished'
        || end.modelCallId !== req.modelCallId || !t.id || end.attemptId !== t.id || !(q.seq < t.end)) continue;
      const blocked = q.origin === 'blocked';
      if (blocked) {
        const [route] = t.dispatches, refuse = events.get(route?.blocked), sdk = events.get(q.wire);
        if (blocks.get(q.q)?.end !== t.end || t.dispatches.length !== 1 || t.state !== 'notDispatched' || route.forwarded || !route.id
          || route.seq !== q.wire || !(q.seq < route.seq && route.seq < route.blocked && route.blocked < t.end)
          || refuse?.kind !== 'transport.blocked' || sdk?.kind !== 'transport.dispatched'
          || [refuse, sdk, end].some(e => e.modelCallId !== req.modelCallId || e.attemptId !== t.id
            || e.dispatchId !== route.id)) continue;
      } else if (q.wire || t.dispatches.length || t.state !== 'missing') continue;
      const messages = events.get(blocked ? q.wire : q.seq).fields.messages;
      if (!Array.isArray(messages) || (checked += messages.length) > 131072) return empty();
      const offset = q.inputs.length - messages.length;
      if (offset !== 0 && (blocked || offset !== 1 || q.inputs[0]?.role !== 'system')) continue;
      const calls = new Map();
      for (const m of messages) if (m.role === 'tool' && m.call) calls.set(m.call, (calls.get(m.call) ?? 0) + 1);
      for (const [i, m] of q.inputs.entries()) {
        const d = records.get(m.source), actual = messages[i - offset];
        if (!d || d.local || !(d.source < q.seq) || m.kind !== 'journal_position' || m.role !== 'tool'
          || m.position !== i || actual?.role !== 'tool' || calls.get(m.call) !== 1) continue;
        const a = byReceipt.get(d.source);
        if (m.journal !== a.journalResult || m.call !== a.call || actual.call !== m.call
          || m.version !== a.content || actual.content?.version !== m.version) continue;
        d.local = { q: q.q, seq: q.seq, blocked, stop: blocked ? t.dispatches[0].blocked : null, end: t.end };
      }
    }
    for (const d of records.values()) {
      // Classify by the earliest complete body we can verify at this
      // cursor. Keep any later evidence instead of erasing that route.
      const first = d.answer && (!d.summary || d.answer.q < d.summary.first) ? 'answer'
        : d.summary ? 'summary' : d.local ? d.local.blocked ? 'blocked' : 'projection' : 'unknown';
      reads.push({ ...d, first });
    }
    return { reads, incomplete: false };
  } catch { return empty(); }
}

// Count each execution once. The range selects the proposal; the search
// for later receipts stops at the cursor, not at the end of the range.
export function readDestinationRange(routes, selected) {
  if (routes.incomplete || !selected) return null;
  const origins = new Set(selected.data.map(d => d.q));
  const rows = routes.reads.filter(d => origins.has(d.origin));
  const both = rows.filter(d => d.answer && d.summary);
  const summariesFirst = both.filter(d => d.first === 'summary').length;
  const count = predicate => rows.filter(predicate).length;
  return {
    rows, both: both.length, summariesFirst, answersFirst: both.length - summariesFirst,
    answerOnly: count(d => d.answer && !d.summary), summaryOnly: count(d => d.summary && !d.answer),
    multiple: count(d => d.summary?.pieces.length > 1), blocked: count(d => d.first === 'blocked'),
    projection: count(d => d.first === 'projection'), unknown: count(d => d.first === 'unknown'),
  };
}
