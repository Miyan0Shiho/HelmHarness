import { localInputHistory } from './local-input-history.mjs';
import { localReadDestinations } from './local-read-destinations.mjs';
import { localSplits } from './local-splits.mjs';
import { wholeReadBody } from './local-read-receipt.mjs';

/**
 * Private, current-cursor inspection. Match projected historical lines against
 * their earlier input text, including complete split summary receipts. No
 * reread of the workspace. The only returned text is an exact search term.
 */
export function localSourceEvidence(rows, report, current) {
  const none = () => ({ requests: [], blocked: [], incomplete: true });
  const one = (list, predicate) => { const v = list.filter(predicate); return v.length === 1 ? v[0] : null; };
  const valid = i => Number.isSafeInteger(i) && i >= 0;
  const number = (a, b) => valid(a) && a < b;
  const result = { requests: [], blocked: [], incomplete: false };
  try {
    const hits = report.budgets.filter(b => b.q != null && ['locations','lines'].includes(b.readEvidence?.state));
    if (!hits.length) return result;
    if (hits.length > 512 || report.gaps.includes('unsupported')) return none();
    const history = localInputHistory(rows, report, current);
    const routes = localReadDestinations(history, localSplits(rows, report, current, true), report, current);
    if (routes.incomplete) return none();
    const saved = new Map(rows.filter(r => r.seq <= report.through).map(r => [r.seq,r.saved]));
    const events = new Map(current.filter(e => e.traceSeq <= report.through).map(e => [e.traceSeq,e]));
    const journal = [...events.values()].filter(e => e.kind === 'journal.link' &&
      ['message.user','message.assistant','tool.finished'].includes(e.fields.type));
    const points = new Map(history.records.map(p => [p.q,p]));
    const failed = new Map(history.skipped.filter(s => s.unconfirmed).map(s => [s.q,s.unconfirmed]));
    const blocks = new Map(history.skipped.filter(s => s.why === 'blocked').map(s => [s.q,s]));
    const inputs = new Map(), copies = new Map(), actions = new Map();
    const attachments = new Map(), utf8 = new TextEncoder();
    for (const a of report.actions) if (a.observedAt) actions.set(a.observedAt, actions.has(a.observedAt) ? null : a);
    const get = n => {
      if (!inputs.has(n)) inputs.set(n, JSON.parse(saved.get((points.get(n) ?? failed.get(n)).end).inputs[0].body).messages);
      return inputs.get(n);
    };
    let work = 24 * 1024 * 1024;
    const spend = n => { if ((work -= n) < 0) throw Error('work'); };
    // Compare a verified physical line with the remaining message bodies
    // in this request, without joining messages. Independent budget so a
    // large search cannot turn good delivery evidence into a missing proof.
    let searchLeft = 64 * 1024 * 1024;
    function checkCopies(messages, carrier, start, lines, items) {
      if (!searchLeft || !lines.length || lines.length !== items.length) return;
      const bodies = [];
      let size = 0;
      for (const [i,m] of messages.entries()) {
        if (m.role === 'assistant' && m.content == null) { bodies.push(''); size++; continue; }
        if (typeof m.content !== 'string') return;
        const text = i === carrier ? m.content.slice(0,start) : m.content;
        bodies.push(text);
        size += text.length + 1;
      }
      if (lines.some(text => !text.length || text.length > 512 || /[\ud800-\udfff]/u.test(text))) return;
      const cost = size * lines.length;
      if (cost > searchLeft) return;
      searchLeft -= cost;
      for (const [i,text] of lines.entries()) {
        items[i].sameText = null;
        for (const [position,body] of bodies.entries()) {
          const at = body.indexOf(text);
          if (at < 0) continue;
          items[i].sameText = { position, at, chars:text.length };
          break;
        }
      }
    }
    function remember(seq, n, text, target = copies) {
      if (!seq || typeof text !== 'string' || text.length > 200_000) return;
      const row = events.get(seq);
      if (!row || row.fields.content?.chars !== text.length) return;
      if (row.fields.type === 'tool.finished') {
        const a = actions.get(seq), file = events.get(a?.returned)?.fields.read;
        const path = text.slice(0,text.indexOf('\n')).split(' — ')[0];
        if (!a || a.execution !== 'returned' || !a.rawEqualsReceipt || a.error ||
          a.call !== row.fields.call || a.content !== row.fields.content.version ||
          wholeReadBody(path, text, a.read, file) === null) return;
      } else if (row.fields.type !== 'message.user') return;
      // A later summary or ordinary tail may contain the same unmodified
      // tool result. It must not hide an earlier, independently checked copy.
      const old = target.get(seq);
      if (old && old.text !== text) throw Error('inconsistent receipt');
      if (!old || n < old.n) target.set(seq, { n, text });
    }
    // The original receipt can be present only in an earlier summary request.
    for (const d of routes.reads) {
      if (d.answer && (!d.summary || d.answer.q < d.summary.last)) {
        remember(d.source, d.answer.q, get(d.answer.q)[d.answer.position - 1].content);
      } else if (d.summary) {
        const text = d.summary.pieces.map(p => get(p.q)[p.position - 1].content.slice(p.from, p.to)).join('');
        remember(d.source, d.summary.last, text);
      }
    }
    for (const p of history.records) {
      if (p.purpose !== 'answer') continue;
      const q = report.requests[p.q - 1], observed = events.get(q.wire).fields.messages;
      for (const m of q.inputs) {
        if (m.role !== 'user' || !['journal_position','current_user'].includes(m.kind)
            || !m.source || m.version !== observed[m.position].content?.version) continue;
        remember(m.source, p.q, get(p.q)[m.position].content);
      }
    }

    function validate(b) {
      const unconfirmed = failed.get(b.q);
      const point = points.get(b.q) ?? unconfirmed, ev = b.readEvidence, full = ev.state === 'lines';
      const q = report.requests[b.q - 1], measurement = events.get(b.seq), block = blocks.get(b.q);
      if (q?.purpose !== 'answer' || (!block && point?.purpose !== 'answer')
          || !measurement || measurement.kind !== 'context.budget'
          || measurement.runId !== q.run || measurement.step !== q.step || !(b.seq < q.seq)
          || !Array.isArray(ev.items) || !ev.items.length || ev.items.length > 32
          || !valid(measurement.fields.historyCandidates)
          || !(journal[measurement.fields.historyCandidates - 1]?.traceSeq < b.seq)
          || journal[measurement.fields.historyCandidates]?.traceSeq < b.seq) return;
      // Older attachments and location-only lists are still limited to 24.
      // A larger excerpt must identify its suffix and a current user hit.
      const extra = ev.extraUserGroup;
      let direct;
      if (extra !== undefined || ev.items.length > 24) {
        if (!full || !extra || ev.items.length <= 24 || !number(extra.start,25) || !extra.start
            || ev.items.length - extra.start > 24 || !valid(extra.tokens) || !extra.tokens
            || !valid(ev.tokens) || !valid(ev.room) || extra.tokens >= ev.tokens || ev.tokens > ev.room
            || JSON.stringify(ev) !== JSON.stringify(measurement.fields.readEvidence)) return;
        const user = journal.slice(0,measurement.fields.historyCandidates).findLastIndex(e => e.fields.type === 'message.user');
        if (user < 0 || journal[user]?.runId !== q.run) return;
        direct = ev.items.findIndex((item,i) => i >= extra.start && item.query === user);
        if (direct < 0) return;
      }
      const slot = one(q.inputs, m => m.kind === (full ? 'supplemented_read' : 'source_guide')
        && (full ? m.budget : m.source) === b.seq);
      if (!slot) return;
      const wire = events.get(q.wire)?.fields.messages?.[slot.position];
      if (!slot.version || slot.version !== wire?.content?.version) return;
      if (block) {
        // Only the SDK projection exists here. Never read a saved candidate,
        // search a response, or count these coordinates as delivered evidence.
        const a = ev.anchor;
        if (point || JSON.stringify(measurement.fields.readEvidence) !== JSON.stringify(ev)) return;
        if (full ? wire.role !== 'tool' || !slot.call || slot.call !== wire.call || a?.projected !== slot.version
          || slot.history !== a.position || journal[a.position]?.traceSeq !== slot.source
          || !number(a.start, a.end) || wire.content.chars !== a.end
          : wire.role !== 'system' || ev.guide !== slot.version) return;
        return { q: b.q, seq: b.seq, wire: q.wire, position: slot.position,
          stop: block.stop, end: block.end, reason: block.reason };
      }
      // Failed calls can have their own carrier or user message. None of
      // those observations may supply a receipt for any other call.
      const known = unconfirmed ? new Map(copies) : copies;
      if (unconfirmed) {
        if (points.has(b.q) || JSON.stringify(measurement.fields.readEvidence) !== JSON.stringify(ev)) return;
        const observed = events.get(q.wire).fields.messages;
        for (const m of q.inputs) {
          if (!['journal_position','current_user'].includes(m.kind) || !m.source
            || !['user','tool'].includes(m.role) || m.version !== observed[m.position]?.content?.version
            || m.role !== observed[m.position]?.role || !(m.source < b.seq)) continue;
          remember(m.source, b.q, get(b.q)[m.position]?.content, known);
        }
      }
      const message = get(b.q)[slot.position];
      if (typeof message?.content !== 'string') return;
      let info = message.content;
      if (full) {
        const a = ev.anchor;
        if (slot.history !== a.position || journal[a.position]?.traceSeq !== slot.source
            || !slot.call || slot.call !== wire.call || a.projected !== slot.version || !number(a.start, a.end)
            || message.content.length !== a.end || message.role !== 'tool'
            || !message.tool_call_id || get(b.q).filter(m => m.tool_call_id === message.tool_call_id).length !== 1) return;
        remember(slot.source, b.q, info.slice(0,a.start), known);
        const copy = known.get(slot.source);
        if (!copy || copy.n > b.q || copy.text !== info.slice(0,a.start)) return;
        info = info.slice(a.start);
      } else if (message.role !== 'system' || ev.guide !== slot.version) return;
      const parts = info.trimStart().split('\n').slice(1);
      if (parts.length !== ev.items.length) return;
      const end = saved.get(point.end);
      if (unconfirmed && (!Array.isArray(end?.tools) || end.tools.some(t => typeof t?.arguments !== 'string')
          || typeof end.content !== 'string' || typeof end.reasoning_content !== 'string')) return;
      const out = { q: b.q, seq: b.seq, wire: q.wire, end: point.end, replay: point.replay,
        boundary: point.boundary, position: slot.position, full, items: [], ...(unconfirmed ? { unconfirmed } : {}) };
      const excerpts = [];
      for (const [i,h] of ev.items.entries()) {
        const value = JSON.parse(parts[i]);
        if (!Array.isArray(value) || value.length !== (full ? 3 : 2) || typeof value[0] !== 'string'
            || !valid(value[1]) || !value[1] || value[1] !== h.line || (full && typeof value[2] !== 'string')) return;
        const old = journal[h.receipt], from = journal[h.query], action = actions.get(old?.traceSeq);
        const prior = known.get(old?.traceSeq), query = known.get(from?.traceSeq);
        const item = { line: h.line, source: old?.traceSeq, query: from?.traceSeq,
          priorQ: prior?.n, queryQ: query?.n, lineMatches: false, queryMatches: false };
        out.items.push(item);
        if (!prior || prior.n >= q.q || !action || action.tool !== 'read_file' || action.seq !== journal[h.proposal]?.traceSeq
          || !number(h.proposal,h.receipt) || !number(h.receipt,b.history[0]) || old.traceSeq >= b.seq) continue;
        spend(prior.text.length);
        const lines = prior.text.split('\n');
        const text = lines[h.line]?.replace(/\r$/, '');
        if (typeof text !== 'string' || text.length > 65536 || !lines[0].startsWith(value[0] + ' — ')
            || full && text !== value[2] || lines.slice(0,h.line).join('\n').length + 1 !== h.range?.[0]
            || h.range[0] + text.length !== h.range[1] || !number(h.termStart,text.length)
            || !valid(h.termChars) || h.termChars < 3 || h.termChars > 64 || h.termStart + h.termChars > text.length) continue;
        item.lineMatches = true;
        if (full) excerpts.push(text);
        if (!query || query.n > q.q || !valid(h.queryStart) || from.runId !== q.run || from.traceSeq >= b.seq) continue;
        const token = text.slice(h.termStart,h.termStart + h.termChars);
        if (query.text.slice(h.queryStart,h.queryStart + h.termChars) !== token) continue;
        item.queryMatches = true;
        item.term = token;
        const find = value => {
          if (typeof value !== 'string') return null;
          spend(value.length);
          const at = value.indexOf(token);
          return at === -1 ? null : at;
        };
        item.mention = { reasoning: find(end.reasoning_content), text: find(end.content),
          arguments: end.tools.map(t => find(t.arguments)) };
      }
      if (extra) {
        if (!out.items.every(item => item.queryMatches && item.lineMatches)) return;
        out.extraUserGroup = { start: extra.start, direct, tokens: extra.tokens };
      }
      // A link to an older document does not show which side of a
      // change was supplied in *this* excerpt. Check the precise trigger
      // range, even if a different key won the row's ranking. Keep this
      // separate from text that may also appear in a summary or tail.
      const f = measurement.fields;
      const visible = f.recentReads?.state === 'carried' ? f.recentReads.start : f.historyRange?.[0];
      if (valid(visible) && visible <= f.historyRange?.[0] && f.historyRange[0] <= f.historyCandidates
          && JSON.stringify(ev) === JSON.stringify(f.readEvidence)
          && out.items.every(x => x.lineMatches && x.queryMatches)) {
        for (const [i, h] of ev.items.entries()) {
          const item = out.items[i];
          if (!(h.query < visible && item.queryQ < q.q) || journal[h.query]?.fields.type !== 'tool.finished') continue;
          const source = known.get(item.query)?.text;
          if (!source || h.queryStart <= source.indexOf('\n')) continue;
          const peer = ev.items.find(p => p.receipt === h.query && p.range[0] <= h.queryStart
            && h.queryStart + h.termChars <= p.range[1]);
          item.trigger = peer ? { state: full ? 'excerpt' : 'location', line: peer.line } : { state: 'absent' };
        }
      }
      // The same historical excerpt can move between different tool
      // receipts. Whole-message comparisons cannot see this. Keep exact
      // strings inside this private inspection only. Never compare across
      // runs, kinds of transport or source versions with different receipts.
      if (!unconfirmed && q.run && out.items.every(x => x.lineMatches && x.queryMatches)
          && JSON.stringify(ev) === JSON.stringify(f.readEvidence)) {
        if (full) checkCopies(get(b.q), slot.position, ev.anchor.start, excerpts, out.items);
        const identity = JSON.stringify([q.run, point.boundary, point.replay, full,
          out.items.map(item => [item.source, item.line]), info]);
        if (!attachments.has(identity)) attachments.set(identity, attachments.size + 1);
        out.attachment = { group: attachments.get(identity), bytes: utf8.encode(info).length,
          carrier: full ? slot.source : null };
      }
      return out;
    }
    for (const b of hits) {
      const entry = validate(b);
      if (entry?.stop) { result.blocked.push(entry); continue; }
      if (entry?.unconfirmed) {
        result.incomplete = true;
        if (entry.items.every(i => i.lineMatches && i.queryMatches)) (result.unconfirmed ??= []).push(entry);
        continue;
      }
      if (entry) result.requests.push(entry);
      if (!entry || entry.items.some(i => !i.lineMatches || !i.queryMatches)) result.incomplete = true;
    }
    return result;
  } catch { return none(); }
}

/**
 * Use only complete, checked attachments selected by the input history
 * range. The caller chooses whether to include replays. No raw text,
 * opaque tags or material outside the range is returned.
 */
export function localEvidenceReuse(proof, records) {
  const selected = new Map(records.map(p => [p.q,p]));
  if (selected.size !== records.length) return null;
  const out = { count:0, matches:0, lines:0, locations:0, missing:0, bytes:0, repeatedBytes:0,
    moved:0, repeats:[], gaps:[], copies:{ lines:0, checked:0, absent:0 } };
  const last = new Map();
  let previous = 0;
  for (const r of proof.requests) {
    const point = selected.get(r.q), a = r.attachment;
    if (!a || !point || point.end !== r.end || point.wire !== r.wire || point.purpose !== 'answer'
        || point.replay !== r.replay || point.boundary !== r.boundary) continue;
    if (!(r.q > previous)) return null;
    previous = r.q;
    const prior = last.get(a.group);
    out.count++;
    out.bytes += a.bytes;
    out.matches += r.items.length;
    if (r.full) out.lines += r.items.length;
    else out.locations += r.items.length;
    const missing = r.items.filter(i => i.trigger?.state === 'absent').length;
    if (missing) {
      out.gaps.push({ q:r.q, missing });
      out.missing += missing;
    }
    if (prior) {
      const moved = r.full && a.carrier !== prior.attachment.carrier;
      const pair = { from:prior.q, to:r.q, moved, full:r.full, bytes:a.bytes };
      if (r.full) {
        const lines = r.items.length;
        const checked = r.items.filter(i => i.sameText !== undefined).length;
        const absent = r.items.filter(i => i.sameText === null).length;
        pair.copies = { lines, checked, absent };
        out.copies.lines += lines;
        out.copies.checked += checked;
        out.copies.absent += absent;
      }
      out.repeats.push(pair);
      out.moved += Number(moved);
      out.repeatedBytes += a.bytes;
    }
    last.set(a.group,r);
  }
  return out;
}
