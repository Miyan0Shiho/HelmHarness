import { wholeReadBody } from './local-read-receipt.mjs';

/**
 * Private, cursor-local. Check the receipts already attributed by
 * localReadDestinations. The count in an old header can exceed the number
 * of physical lines. Nearby text is a lead, never an automatic verdict.
 * Return numbers and coordinates only, including for reasoning matches.
 */
export function localReadCounts(routes, history, rows, report, current) {
  const none = limited => ({ checks: [], incomplete: true, limited });
  if (history.incomplete || routes.incomplete) return none(false);
  if (routes.reads.length > 8192 || report.captured > 131072) return none(true);
  const events = new Map(), saved = new Map(), bodies = new Map(), points = new Map();
  const checks = [], limit = new Error(), encoder = new TextEncoder();
  const unique = (items, predicate) => {
    const matches = items?.filter(predicate);
    return matches?.length === 1 ? matches[0] : null;
  };
  const exact = (m, text) => m?.chars === text.length && m.bytes === encoder.encode(text).length;
  let input = 32 * 1024 * 1024, scanned = 32 * 1024 * 1024, hits = 0;
  function put(map, key, value) {
    if (map.has(key)) throw Error();
    map.set(key, value);
  }
  function packet(n) {
    const p = points.get(n);
    if (!p || p.end > report.through) return null;
    if (bodies.has(n)) return bodies.get(n);
    const q = report.requests[n - 1], t = q?.tries[0], v = saved.get(p.end);
    const start = events.get(q?.seq), end = events.get(p.end);
    const value = v?.saved, data = value?.inputs?.[0];
    if (!['official', 'guarded', 'replay'].includes(t?.source) || q?.q !== n || p.wire !== q.wire || p.purpose !== q.purpose || v?.purpose !== q.purpose
      || q.tries.length !== 1 || t.end !== p.end || t.state !== 'settled' || !t.terminal
      || t.finish !== end?.fields.finish || value?.state !== 'ended' || value.inputs?.length !== 1
      || data?.seq !== p.wire || data.source !== p.boundary || !start?.modelCallId || start.kind !== 'model.requested'
      || end?.kind !== 'provider.finished' || end.modelCallId !== start.modelCallId || end.attemptId !== t.id
      || !end.fields.validTerminal || end.purpose !== q.purpose || typeof data.body !== 'string'
      || typeof value.content !== 'string' || value.content.length !== end.fields.contentChars
      || typeof value.reasoning_content !== 'string' || value.reasoning_content.length !== end.fields.opaqueChars) return null;
    if ((input -= data.body.length) < 0) throw limit;
    // A truncated answer still received its complete input. It cannot
    // establish a new lead, or erase a prior summary that did.
    const searchable = !v.partial && ['stop', 'tool_calls'].includes(t.finish);
    const result = { p, q, t, value, searchable, end: end.fields, messages: JSON.parse(data.body).messages };
    bodies.set(n, result);
    return result;
  }

  // Only the response to a verified input is searched. A bare number,
  // a different file or a number in an older assistant message is not a hit.
  function locate(path, physical, printed, n, result) {
    const { p, value, searchable } = packet(n);
    if (!searchable) return;
    const units = /(\d{1,9})[ \t]{0,4}(?:lines?\b|行(?!号))/giu;
    for (const field of ['content', 'reasoning_content']) {
      const text = value[field];
      if ((scanned -= text.length) < 0) throw limit;
      if (!text.includes(path)) continue;
      for (const m of text.matchAll(units)) {
        const number = parseInt(m[0], 10);
        if (number !== physical && number !== printed || m[1] !== String(number)) continue;
        const left = Math.max(0, m.index - 192 - path.length);
        const window = text.slice(left, m.index);
        const at = window.lastIndexOf(path);
        if (at < 0 || /[\p{L}\p{M}\p{N}_./\\-]$/u.test(text.slice(Math.max(0, left + at - 2), left + at))) continue;
        const gap = window.slice(at + path.length);
        // Reject path extensions, crossed sentences, neighbouring filenames,
        // ordinal line numbers, ranges, decimals, signs and zero padding.
        if (!gap || /^[a-z0-9_./\\-]/i.test(gap)
          || /[\r\n\u2028\u2029。！？!?]|\.(?:\s|$)|[\p{L}\p{N}_-]+\.[a-z][a-z0-9]{0,10}\b/iu.test(gap)
          || /(?:第[ \t]*|\d[ \t]*[/、][ \t]*|[+−\-–—~～至到][ \t]*|\b(?:line|lines|to)[ \t]*|[\w.,])$/iu.test(gap)) continue;
        if (++hits > 512) throw limit;
        result.push({ q: n, seq: p.end, replay: p.replay, purpose: p.purpose, reason: field !== 'content',
          number, offset: m.index, length: m[0].length, pathOffset: left + at });
        break;
      }
    }
  }

  function examine(d) {
    if (!d.answer && !d.summary) return;
    const a = report.actions[d.action - 1], origin = packet(d.origin);
    if (!a || !origin || a.observedAt !== d.source || a.originQ !== d.origin || a.pathSource !== 'executor'
      || a.tool !== 'read_file' || a.error !== false || !a.rawEqualsReceipt || a.pathId !== a.read?.pathId) return;
    if (!origin.searchable || origin.end.finish !== 'tool_calls' || origin.end.slotsTruncated !== false
      || origin.q.delivery.assistant !== a.seq || !a.proposedVersion || !a.call || a.rawBytes !== a.bytes) return;
    const slots = origin.end.slots;
    const slot = unique(slots, t => t.call === a.call);
    const call = unique(origin.end.output?.calls, c => c.call === a.call);
    if (slot?.tool !== 'read_file' || slot.offered !== true || !Number.isSafeInteger(slot.index) || slot.index < 0
      || !unique(slots, t => t.index === slot.index) || call?.tool !== 'read_file'
      || call.arguments?.version !== a.proposedVersion) return;
    const tool = unique(origin.value.tools, t => t.index === slot.index), raw = tool?.arguments;
    if (tool?.name !== 'read_file' || typeof raw !== 'string' || raw.length > 16384
      || raw.length !== slot.argumentChars || !exact(call.arguments, raw)) return;
    let args;
    try { args = JSON.parse(raw); } catch { return; }
    if (typeof args?.path !== 'string' || args.path.length > 512
      || Object.keys(args).some(k => !['path', 'offset', 'limit'].includes(k))
      || raw.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1 !== Object.keys(args).length
      || Object.hasOwn(args, 'offset') && args.offset !== 0
      || Object.hasOwn(args, 'limit') && (!Number.isSafeInteger(args.limit) || args.limit < a.read.lines)) return;
    const path = args.path.replace(/^\.[\\/]/, '').replaceAll('\\', '/');
    const start = events.get(a.entered)?.fields;
    if (/[:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(path) || path.split('/').some(s => !s || s === '..' || s === '.')
      || start?.path?.version !== a.pathId || !exact(start.path, path)
      || a.decisions.some(x => x.changed || ['deny', 'block', 'superseded'].includes(x.outcome))) return;
    const returns = new Set();
    let text;
    function message(part, role) {
      const b = packet(part.q), msg = b?.messages?.[part.position - 1];
      if (b?.p.wire !== part.wire || msg?.role !== role || typeof msg.content !== 'string') return null;
      if (role === 'tool') returns.add(part.q);
      return msg.content;
    }
    if (d.answer) {
      text = message(d.answer, 'tool');
      if (text === null) return;
      // Older recordings lack the original ID. Always verify the unique
      // proposal echoed in this very request, and the ID too when present.
      const b = packet(d.answer.q);
      const pos = d.answer.position - 1, msg = b.messages[pos], id = msg.tool_call_id;
      const prior = unique(b.q.inputs, m => m.kind === 'journal_position' && m.source === a.seq && m.role === 'assistant');
      const wire = events.get(b.p.wire)?.fields.messages, before = b.messages[prior?.position];
      const calls = wire?.[prior?.position]?.calls;
      const ref = unique(calls, c => c.call === a.call);
      const echo = unique(before?.tool_calls, c => c.id === id);
      if (!prior || prior.position >= pos || typeof id !== 'string' || !id || tool.id != null && tool.id !== id
        || !unique(b.messages, m => m.role === 'tool' && m.tool_call_id === id)
        || wire?.[pos]?.call !== a.call || wire[pos]?.content?.version !== a.content || !exact(wire[pos].content, text)
        || before?.role !== 'assistant' || ref?.tool !== 'read_file' || ref.arguments?.version !== a.proposedVersion
        || !echo || before.tool_calls[calls.indexOf(ref)] !== echo || echo.type !== 'function'
        || echo.function?.name !== 'read_file' || echo.function.arguments !== raw) return;
    }
    if (d.summary) {
      const parts = [];
      for (const piece of d.summary.pieces) {
        const s = message(piece, 'user');
        if (s === null || !(piece.from >= 0 && piece.from < piece.to && piece.to <= s.length)) return;
        parts.push(s.slice(piece.from, piece.to));
      }
      const all = parts.join('');
      // A later piece can reconstruct the body, but only the first piece
      // can show the whole header to a single summary request.
      if (parts[0]?.includes('\n')) returns.add(d.summary.pieces[0].q);
      if (text !== undefined && text !== all) return;
      text = all;
    }
    const meta = events.get(a.returned)?.fields;
    if (text.length !== d.length || meta?.call !== a.call || meta.rawResult?.version !== a.content
      || !exact(meta.rawResult, text) || a.bytes !== meta.rawResult.bytes
      || !exact(events.get(d.source)?.fields.content, text)) return;
    const body = wholeReadBody(path, text, a.read, meta.read);
    if (body === null) return;
    const lf = body.endsWith('\n');
    const physical = body.length ? a.read.lines - Number(lf) : 0;
    const end = body.length - (body.endsWith('\r\n') ? 2 : Number(lf));
    const blank = physical === 0 ? null : end === 0 || body[end - 1] === '\n';
    const printed = a.read.headerMode === 'physical' ? physical : a.read.lines;
    const near = [];
    if (printed !== physical) for (const n of [...returns].sort((a, b) => a - b)) locate(path, physical, printed, n, near);
    checks.push({ source: d.source, slot: slot.index, physical, printed, lf, blank, near });
  }
  try {
    for (const e of current) if (e.traceSeq <= report.through) {
      if (e.kind === 'capture.gap') return none(false);
      put(events, e.traceSeq, e);
    }
    if (events.size !== report.captured) return none(false);
    for (const r of rows) if (r.seq <= report.through) put(saved, r.seq, r);
    for (const p of history.records) if (p.end <= report.through) put(points, p.q, p);
    for (const d of routes.reads) examine(d);
    return { checks, incomplete: false, limited: false };
  } catch (error) { return none(error === limit); }
}
