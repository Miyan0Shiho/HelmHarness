/**
 * Embedded ONLY in the private viewer. Run on demand at the current cursor.
 * Inspect adjacent summary inputs, never a response or a reasoning channel.
 * A boundary inside a token is a review lead, not evidence of a model error.
 */
export function localSplits(pastRows, report, current, trackReceipts = false) {
  const result = { splits: [], checked: 0, skipped: 0, gaps: 0, limited: false };
  if (trackReceipts) result.receipts = [];
  const head = 'Existing summary (may be bounded):\n';
  const marker = '\n[... message continues in the next summary segment ...]\n';
  const recordFooter = '\n\n[End of recorded data. Return a brief factual handoff in your own words. '
    + 'Keep exact IDs and source locations, confirmed effects, denials and unresolved questions. '
    + 'A proposal alone proves no execution. Do not continue the task, simulate actions or reproduce a tool transcript.]';
  const encoder = new TextEncoder();
  const bytes = s => encoder.encode(s).length;
  const number = n => Number.isSafeInteger(n) && n >= 0;
  const cap = () => { result.limited = true; throw Error('limit'); };
  const descriptor = v => typeof v?.version === 'string' && /^h_[a-f0-9]{32}$/.test(v.version)
    && number(v.chars) && number(v.bytes);
  const same = (a, b) => descriptor(a) && a.version === b?.version && a.chars === b.chars && a.bytes === b.bytes;
  const size = (text, meta) => typeof text === 'string' && meta?.chars === text.length && meta.bytes === bytes(text);
  const interval = (v, end) => Array.isArray(v) && v.length === 2 && number(v[0]) && number(v[1])
    && v[0] < v[1] && v[1] <= end;
  const put = (map, k, v) => map.set(k, map.has(k) ? null : v);
  const events = new Map(), records = new Map(), plans = new Map(), segments = new Map(), outputs = new Map();
  const history = [], originals = new Map(), terminals = new Map(), requested = new Map();
  const positions = new Map();
  let remaining = 32 * 1024 * 1024, spans = 0, historyOffset = 0;

  // A recorder opened on an existing session can omit the earlier journal.
  // Rely only on a position already proved by diagnose, never on the size
  // difference alone or a unique occurrence of the same text.
  function windowPositions() {
    if (report.scope !== 'session' || report.inherited || !(current[0]?.traceSeq > 1)
      || current[0].traceSeq + events.size - 1 !== report.through
      || !(report.gaps.includes('window') || report.partial && report.gaps.includes('cursor_restricted'))) return true;
    let checked = 0;
    for (const q of report.requests) {
      if (q.purpose !== 'answer' || q.seq > report.through) continue;
      for (const m of q.inputs) {
        if (++checked > 131072) cap();
        if (m.kind !== 'journal_position' || m.historyOffset == null) continue;
        const offset = m.historyOffset, row = history[m.history - offset], budget = events.get(m.budget);
        if (!number(offset) || !offset || historyOffset && historyOffset !== offset || !number(m.history)
          || !row || row.traceSeq !== m.source || m.journal !== row.journalSeq || row.fields.role !== m.role
          || row.fields.content?.version !== m.version || row.fields.call !== m.call
          || budget?.kind !== 'context.budget' || budget.runId !== q.run || !(budget.fields.historyCandidates > m.history)
          || !(m.source < m.budget && m.budget < q.seq)) return false;
        historyOffset = offset;
        if (!positions.has(m.history)) positions.set(m.history, q.seq);
      }
    }
    return true;
  }

  // historyIndex is absolute. Do not renumber a partial journal or match a
  // source by similar text. Different compactions can use the same index.
  function collect() {
    if (report.captured > 131072 || report.requests.length > 8192) cap();
    if (report.gaps.some(g => ['corrupt', 'dropped', 'unavailable'].includes(g))) return false;
    let last = 0, rendered = 0;
    for (const e of current) {
      if (e.traceSeq > report.through) break;
      if (!number(e.traceSeq) || e.traceSeq <= last || e.kind === 'capture.gap') return false;
      last = e.traceSeq;
      events.set(last, e);
      if (events.size > 131072) cap();
      const f = e.fields;
      if (e.kind === 'journal.link' && ['message.user', 'message.assistant', 'tool.finished'].includes(f.type))
        history.push(e);
      if (e.kind === 'model.requested') put(requested, e.modelCallId, e);
      if (e.kind === 'provider.finished') put(terminals, e.modelCallId, e);
      if (!e.compactionId) continue;
      if (e.kind === 'context.compaction')
        put(plans, e.compactionId, { row: e, count: history.length, sources: new Map(), pieces: new Map() });
      const plan = plans.get(e.compactionId);
      if (e.kind !== 'context.segment' || !plan || !['render', 'segment', 'summary_output'].includes(f.stage)) continue;
      if (e.runId !== plan.row.runId || e.traceId !== plan.row.traceId
        || e.purpose !== 'summary' || f.unit !== 'utf16_code_unit') return false;
      if (f.stage === 'render') {
        if (!Array.isArray(f.sources) || f.sources.length > 32) return false;
        if ((rendered += f.sources.length) > 65536) cap();
        for (const src of f.sources) put(plan.sources, src.historyIndex, { src, render: last });
      }
      if (f.stage === 'segment') {
        put(segments, e.modelCallId, e);
        put(plan.pieces, f.segment, e);
      }
      if (f.stage === 'summary_output') put(outputs, e.modelCallId, e);
    }
    if (events.size !== report.captured || !windowPositions()) return false;
    let count = 0;
    for (const row of pastRows) {
      if (row.seq > report.through) break;
      if (++count > 8192) cap();
      if (events.has(row.seq)) put(records, row.seq, row);
    }
    return true;
  }

  // Resolve exactly one input at its recorded boundary. The SDK manifest
  // supplies projected offsets. A normalized forwarding can change them.
  function input(q) {
    const req = events.get(q.seq), plan = plans.get(q.compaction), piece = segments.get(req?.modelCallId);
    const f = piece?.fields, policy = plan?.row.fields, attempt = q.tries[0];
    if (!req?.modelCallId || requested.get(req.modelCallId) !== req || req.purpose !== 'summary' || !plan || !piece
      || plan.row.runId !== q.run || plan.row.purpose !== 'summary' || req.runId !== q.run || req.traceId !== piece.traceId
      || !policy.planned || policy.durableCount !== plan.count + historyOffset || !interval(policy.prefix, policy.durableCount)
      || (historyOffset && (policy.priorCut !== policy.prefix[0] || policy.retained?.[0] !== policy.prefix[1]
        || policy.retained[1] !== policy.durableCount))
      || piece.compactionId !== q.compaction || req.compactionId !== q.compaction || plan.pieces.get(q.segment) !== piece
      || f.unit !== 'utf16_code_unit' || !number(f.segment) || f.segment !== q.segment || piece.traceSeq >= q.seq
      || q.tries.length !== 1 || !attempt.terminal || attempt.finish !== 'stop' || attempt.dispatches.length !== 1
      || !['official', 'guarded', 'replay'].includes(attempt.source)) return null;
    const seq = attempt.end, end = events.get(seq), row = records.get(seq), saved = row?.saved;
    if (row?.purpose !== 'summary' || row.partial || saved?.state !== 'ended' || !Array.isArray(saved.inputs)
      || saved.inputs.length !== 1 || !end || terminals.get(req.modelCallId) !== end || !end.fields.validTerminal
      || end.fields.slots?.length !== 0 || end.fields.slotsTruncated || end.fields.dispatches !== 1
      || end.fields.finish !== 'stop' || end.attemptId !== attempt.id || !end.attemptId || !end.dispatchId) return null;
    const item = saved.inputs[0], route = attempt.dispatches[0];
    const sdk = events.get(route.seq), wire = events.get(item?.seq);
    const attached = e => e?.modelCallId === req.modelCallId && e.compactionId === q.compaction
      && e.runId === q.run && e.purpose === 'summary' && e.attemptId === end.attemptId && e.dispatchId === end.dispatchId;
    if (!attached(end) || !attached(sdk) || !attached(wire) || sdk.kind !== 'transport.dispatched'
      || end.traceId !== req.traceId || sdk.traceId !== req.traceId || wire.traceId !== req.traceId
      || q.origin !== item.source || q.wire !== item.seq || route.blocked
      || !(q.seq < route.seq && route.seq <= item.seq && item.seq < seq)
      || (item.source === 'sdk' ? wire !== sdk : item.source !== 'forwarded'
        || item.seq !== route.forwarded || wire.kind !== 'transport.forwarded')
      || wire.fields.format !== 'chat_completions' || sdk.fields.format !== 'chat_completions'
      || typeof item.body !== 'string') return null;
    if (item.body.length > 2 * 1024 * 1024) cap();
    const length = bytes(item.body);
    if (length > 2 * 1024 * 1024 || (remaining -= length) < 0) cap();
    if (wire.fields.bytes !== length) return null;
    let messages;
    try { messages = JSON.parse(item.body)?.messages; } catch { return null; }
    const manifest = wire.fields.messages, original = req.fields.messages;
    const links = q.inputs.filter(m => m.role === 'user'), position = links[0]?.position;
    if (links.length !== 1 || links[0].kind !== 'summary_segment' || links[0].source !== piece.traceSeq
      || !number(position) || !Array.isArray(messages) || messages.length !== manifest?.length
      || messages.length !== sdk.fields.messages?.length || messages.length !== q.inputs.length
      || messages.some((m, i) => m.role !== (i === position ? 'user' : 'system') || m.role !== manifest[i].role)
      || original?.length !== 1 || original[0].role !== 'user' || sdk.fields.messages[position]?.role !== 'user') return null;
    const projected = original[0].content, actual = manifest[position].content, text = messages[position].content;
    if (links[0].version !== projected?.version || !same(projected, sdk.fields.messages[position].content)
      || !size(text, actual) || !descriptor(actual)) return null;
    const changed = !same(projected, actual);
    if (changed && (projected.version === actual.version || item.source !== 'forwarded'
      || wire.fields.transform !== 'workspace_normalized')) return null;
    const link = { q: q.q, seq, segment: piece.traceSeq, input: item.seq, boundary: item.source, route: attempt.source, position };
    return { q, plan, piece, f, text, projected, changed, link };
  }

  // summary-budget appends a host instruction *after* the optional continuation
  // marker. Never trim by searching file content for a delimiter. Require the
  // declared SDK offset, the complete unchanged wire text and actual tool history.
  function transcriptEnd({ plan, f, projected, text, changed }) {
    if (!Object.hasOwn(f, 'recordEnd')) return projected.chars;
    const end = f.recordEnd;
    if (!end || Object.hasOwn(f, 'pendingTurn') || !number(end.offset) || !number(end.tokens)
      || !number(f.measured) || f.measured <= end.tokens || !f.spans.some(s => {
        const src = plan.sources.get(s.historyIndex)?.src;
        const row = history[s.historyIndex - historyOffset], entry = row?.fields;
        if (!src || !entry || row.traceId !== plan.row.traceId || row.traceSeq >= plan.row.traceSeq
          || historyOffset && !(positions.get(s.historyIndex) < plan.row.traceSeq)
          || src.role !== entry.role || !same(src.content, entry.content)) return false;
        if (src.role === 'tool') return entry.type === 'tool.finished' && !!src.call && src.call === entry.call
          && typeof src.error === 'boolean' && src.error === entry.error;
        return src.role === 'assistant' && entry.type === 'message.assistant' && src.calls?.length > 0
          && src.calls.length === entry.calls?.length && src.calls.every((c, i) => c.call && c.call === entry.calls[i].call
            && c.tool === entry.calls[i].tool && same(c.arguments, entry.calls[i].arguments));
      })) return null;
    if (end.state === 'no_room') return end.tokens === 0 && end.offset === projected.chars ? end.offset : null;
    if (end.state !== 'guided' || changed || end.offset + recordFooter.length !== projected.chars
      || !text.endsWith(recordFooter)) return null;
    // The ASCII-only suffix leaves the estimator's non-ASCII term unchanged.
    // Rounding the combined text can add a different cost than rounding the suffix.
    let ascii = 0;
    for (let i = 0; i < end.offset; i++) if (text.charCodeAt(i) <= 127) ascii++;
    const delta = Math.ceil((ascii + recordFooter.length) / 4) - Math.ceil(ascii / 4);
    return end.tokens === delta ? end.offset : null;
  }

  function validate(p) {
    const { plan, piece, f, projected, changed } = p;
    if (!Array.isArray(f.spans) || !f.spans.length) return false;
    if ((spans += f.spans.length) > 65536) cap();
    const end = transcriptEnd(p);
    if (end === null) return false;
    // Only this scan's local view is shortened. Span and receipt positions
    // continue to index the original, unmodified request.
    if (end !== projected.chars) p.text = p.text.slice(0, end);
    const text = p.text;
    const first = f.spans[0], last = f.spans.at(-1);
    const continuation = first.from[0] ? ' (continues a prior message)' : '';
    const suffix = '\n\nConversation segment ' + (f.segment + 1) + continuation + ':\n';
    const start = head.length + f.bounded.chars, header = start + suffix.length;
    if ((!f.segment && (first.index !== 0 || first.from[0] !== 0)) || !same(f.prior, f.bounded)
      || f.omitted?.length !== 0 || f.reason != null
      || !text.startsWith(head) || !text.startsWith(suffix, start)
      || !size(text.slice(head.length, start), f.bounded) || first.to[0] !== header
      || (last.continues && !text.endsWith(marker))
      || last.to[1] + (last.continues ? marker.length : 0) !== end) return false;
    const [lo, hi] = plan.row.fields.prefix;
    let prev;
    for (const s of f.spans) {
      const record = plan.sources.get(s.historyIndex), src = record?.src;
      if (!src || record.render >= piece.traceSeq || !number(s.index) || s.index !== src.index
        || s.historyIndex !== lo + s.index || s.historyIndex >= hi || !number(src.rendered?.chars)
        || !interval(s.from, src.rendered.chars) || !interval(s.to, end)
        || s.from[1] - s.from[0] !== s.to[1] - s.to[0] || s.continues !== (s.from[1] < src.rendered.chars)
        || (s.continues && s !== last) || (s.from[0] > 0 && s !== first)) return false;
      if (prev && (s.index !== prev.index + 1 || s.to[0] !== prev.to[1] + 2
        || !changed && text.slice(prev.to[1], s.to[0]) !== '\n\n')) return false;
      prev = s;
    }
    return true;
  }

  // Only an entire, untruncated content field with an exact role header.
  // Do not expose arguments, partial results, failure strings or protocol labels.
  function source(p, s) {
    const { src, render } = p.plan.sources.get(s.historyIndex);
    if (historyOffset && !(positions.get(s.historyIndex) < p.plan.row.traceSeq)) return null;
    const original = history[s.historyIndex - historyOffset], entry = original?.fields;
    const prefix = { user: 'USER:\n', assistant: 'ASSISTANT:\n', tool: 'TOOL RESULT (ok):\n' }[src.role];
    if (!['user', 'assistant', 'tool'].includes(src.role) || entry?.role !== src.role
      || src.role === 'assistant' && src.opaqueIncluded !== false
      || entry.type !== (src.role === 'tool' ? 'tool.finished' : 'message.' + src.role)
      || original.traceSeq >= p.plan.row.traceSeq || original.traceId !== p.plan.row.traceId
      || !same(src.content, entry.content) || !descriptor(src.rendered)
      || src.reason != null || src.omitted?.length !== 0 || src.argumentRanges?.length !== 0 || src.calls?.length
      || src.included?.length !== 1 || src.included[0][0] !== 0 || src.included[0][1] !== src.content.chars
      || src.contentRange?.[0] !== prefix.length || src.contentRange?.[1] !== src.rendered.chars
      || src.rendered.chars !== prefix.length + src.content.chars || src.rendered.bytes !== prefix.length + src.content.bytes
      || (src.role === 'tool' && (!src.call || src.call !== entry.call || src.error !== false || entry.error !== false))) return null;
    const key = JSON.stringify([src.role, src.content.version, src.rendered.version]);
    const location = { historyIndex: s.historyIndex, source: original.traceSeq, render,
      ...(historyOffset ? { historyOffset } : {}) };
    return { src, prefix, location, key };
  }
  function intact(value, ref) {
    return value.startsWith(ref.prefix) && size(value, ref.src.rendered) && !/[\ud800-\udfff]/u.test(value);
  }
  // For the private receipt view, retain only coordinates in validated
  // summary inputs. Strip the rendered tool header, including one split
  // over multiple segments. Never count an incomplete set of slices.
  function receipt(ref, chain, parts) {
    if (!trackReceipts || ref.src.role !== 'tool' || !ref.src.content.chars) return;
    const pieces = [];
    let total = 0;
    for (const [i, { p, s }] of chain.entries()) {
      const { start, end } = parts[i];
      const from = start + Math.max(0, ref.prefix.length - s.from[0]);
      if (from >= end) continue;
      pieces.push({ q: p.link.q, wire: p.link.input, position: p.link.position + 1, from, to: end });
      total += end - from;
    }
    if (total !== ref.src.content.chars) return;
    result.receipts.push({ ...ref.location, pieces, first: chain[0].p.link.q, last: chain.at(-1).p.link.q });
  }
  function remember(p) {
    if (p.changed) return;
    for (const s of p.f.spans) {
      if (s.continues || s.from[0] !== 0) continue;
      const ref = source(p, s);
      if (!ref) continue;
      const value = p.text.slice(...s.to);
      if (!intact(value, ref)) continue;
      if (trackReceipts) receipt(ref, [{ p, s }], [{ start: s.to[0], end: s.to[1] }]);
      const old = originals.get(ref.key);
      const link = { ...p.link, ...ref.location, offset: s.to[0] };
      originals.set(ref.key, old === null || old && old.value !== value ? null : { value, link });
    }
  }

  // Only show the short token that actually straddles the cut. Do not leak
  // arbitrary characters beside it. A CSV rule ID may disambiguate a number.
  function snippet(value, cut, role) {
    const word = /[A-Za-z0-9_-]/;
    let start = cut, end = cut;
    while (start && cut - start <= 16 && word.test(value[start - 1])) start--;
    while (end < value.length && end - cut <= 16 && word.test(value[end])) end++;
    if (cut === start || cut === end || end - start > 16) return null;
    const token = value.slice(start, end);
    const numeric = /^\d{2,8}$/.test(token);
    if (!numeric && !/^[A-Z]{1,8}(?:-[A-Z]{0,4})?\d{1,8}$/.test(token)) return null;
    const sensitive = /^(?:PIN|OTP|TOTP|TOKEN|KEY|SECRET|PASSWORD|SK)[-\d]/;
    const context = value.slice(Math.max(0, start - 64), start).split('\n').at(-1);
    if (/\b(?:pin|otp|totp|password|passcode|token|secret|key|authorization|bearer|cookie)\b/i.test(context)
      || /验证码|密码|口令|密钥|令牌|身份证|银行卡|手机号/.test(context)
      || sensitive.test(token)) return null;
    const left = value.slice(start, cut);
    let right = value.slice(cut, end);
    if (numeric && role === 'tool' && value[start - 1] === '\n'
      && /\nsource_line,code(?:,|\r?\n)/.test(value.slice(0, Math.min(start, 4096)))) {
      const field = /^,[A-Z]{1,8}\d{2,8}(?=,|\r?\n|$)/.exec(value.slice(end, end + 24));
      if (field && field[0].length + right.length <= 16 && !sensitive.test(field[0].slice(1))) right += field[0];
    }
    return { kind: numeric ? 'number' : 'identifier', left, right };
  }
  function follows(a, b) {
    const x = a.f.spans.at(-1), y = b.f.spans[0], out = outputs.get(a.piece.modelCallId);
    return a.plan === b.plan && a.q.q + 1 === b.q.q && a.f.segment + 1 === b.f.segment
      && a.link.boundary === b.link.boundary && a.link.route === b.link.route
      && a.link.seq < out?.traceSeq && out.traceSeq < b.link.segment
      && out.compactionId === a.q.compaction && out.fields.segment === a.f.segment
      && same(out.fields.generated, b.f.prior) && same(out.fields.generated, events.get(a.link.seq).fields.output?.content)
      && x.continues && x.historyIndex === y.historyIndex && x.from[1] === y.from[0];
  }

  // The first part can follow a normalized workspace path. The final part
  // starts just after the literal header. Interior parts occupy the entire
  // space between header and marker. Never search for a plausible overlap.
  function section({ p, s }) {
    const length = s.from[1] - s.from[0];
    const start = s.continues ? p.text.length - marker.length - length : s.to[0];
    const end = start + length;
    if (start < p.f.spans[0].to[0] || end > p.text.length || (!p.changed && start !== s.to[0])
      || (s === p.f.spans[0] ? start !== s.to[0] : p.text.slice(start - 2, start) !== '\n\n')
      || (!s.continues && (p.f.spans.length === 1 ? end !== p.text.length : p.text.slice(end, end + 2) !== '\n\n')))
      return null;
    return { start, end, text: p.text.slice(start, end) };
  }

  // A long physical line can follow a role header in a separate segment.
  // Wait for the complete unit before exposing any of its interior cuts.
  function complete(chain) {
    const first = chain[0], last = chain.at(-1), ref = source(first.p, first.s);
    if (!ref || first.s.from[0] !== 0 || last.s.continues) return false;
    const proof = originals.get(ref.key);
    if (chain.some(({ p }) => p.changed) && (!proof || proof.link.seq >= first.p.q.seq)) return false;
    const pieces = chain.map(section);
    if (pieces.some(piece => !piece)) return false;
    const value = pieces.map(part => part.text).join('');
    if (!intact(value, ref) || proof === null || proof && proof.value !== value) return false;
    receipt(ref, chain, pieces);
    for (let i = 1; i < chain.length; i++) {
      const a = chain[i - 1], b = chain[i], x = pieces[i - 1], y = pieces[i];
      const cut = a.s.from[1], contentOffset = cut - ref.prefix.length;
      if (contentOffset <= 0 || contentOffset >= ref.src.content.chars) continue;
      result.checked++;
      const hit = snippet(value, cut, ref.src.role);
      if (!hit || !x.text.endsWith(hit.left) || !y.text.startsWith(hit.right)) continue;
      if (result.splits.length >= 128) cap();
      result.splits.push({ ...ref.location, role: ref.src.role, offset: cut, contentOffset, kind: hit.kind,
        left: { ...a.p.link, offset: x.end, text: hit.left }, right: { ...b.p.link, offset: y.start, text: hit.right },
        ...(chain.length > 2 ? { coverage: { first: first.p.link, last: last.p.link, count: chain.length } } : {}),
        reference: proof?.link ?? null });
    }
    return true;
  }

  function scan() {
    if (!collect()) { result.gaps++; return; }
    let chain = [];
    function discard() {
      if (chain.length > 1) result.skipped += chain.length - 1;
      chain = [];
    }
    for (const q of report.requests) {
      if (q.purpose !== 'summary') continue;
      const p = input(q);
      if (!p || !validate(p)) { result.gaps++; discard(); continue; }
      const first = p.f.spans[0], last = p.f.spans.at(-1);
      if (first.from[0] === 0) discard();
      else if (!chain.length || !follows(chain.at(-1).p, p)) {
        discard();
        result.skipped++;
      } else {
        chain.push({ p, s: first });
        if (!first.continues) {
          if (!complete(chain)) result.skipped += chain.length - 1;
          chain = [];
        }
      }
      if (last.continues && last.from[0] === 0) chain = [{ p, s: last }];
      remember(p);
    }
    discard();
  }
  try { scan(); }
  catch { return { splits: [], checked: 0, skipped: 0, gaps: 1, limited: result.limited }; }
  return result;
}
