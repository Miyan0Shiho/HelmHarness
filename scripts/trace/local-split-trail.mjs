/**
 * On demand, in a private page only. The cut is one verified localSplits
 * result. Count response text, never echoes in later request histories.
 * Return locations, not text. Co-occurrence is not a claim about causality.
 */
export function localSplitTrail(cut, rows, report, current, revisions) {
  const blank = () => ({ hits: [], checked: 0, gaps: 0, limited: false, applicable: false });
  const result = blank();
  const encoder = new TextEncoder();
  const valid = n => Number.isSafeInteger(n) && n > 0;
  const unavailable = () => ({ ...blank(), gaps: 1 });
  const cap = () => { throw Error('limit'); };
  let room = 16 * 1024 * 1024, words = 0;
  const charge = text => { if ((room -= text.length) < 0) cap(); };
  const hits = result.hits;
  const add = item => { if (hits.length >= 96) cap(); hits.push(item); };

  try {
    const { left, right } = cut;
    if (!valid(report.through) || !valid(right.seq) || !valid(left.seq)
      || !(left.seq < right.seq && right.seq <= report.through)
      || (cut.coverage && !(cut.coverage.last.seq <= report.through))) return unavailable();
    const coordinate = cut.kind === 'number' && /^(\d{1,7}),([A-Z]{1,8}\d{2,8})$/.exec(right.text);
    const identifier = cut.kind === 'identifier';
    // A bare trailing digit is too ambiguous. Require the paired code
    // supplied by a verified CSV split, or search for a whole identifier.
    if (!coordinate && !identifier) return result;
    const marker = identifier ? left.text + right.text : coordinate[2];
    const suffix = coordinate?.[1], original = coordinate ? left.text + suffix : null;
    if (!/^[A-Z]{1,8}(?:-[A-Z]{0,4})?\d{1,8}$/.test(marker)
      || (coordinate && (!/^\d{2,8}$/.test(original) || !/^\d+$/.test(left.text)))) return result;
    if (report.captured > 131072 || report.requests.length > 8192) cap();
    const events = new Map(), bySeq = new Map(), effects = new Map();
    let last = 0;
    for (const e of current) {
      if (e.traceSeq > report.through) break;
      if (!valid(e.traceSeq) || e.traceSeq <= last) return unavailable();
      last = e.traceSeq;
      if (events.size >= 131072) cap();
      events.set(last, e);
    }
    const start = events.get(right.seq);
    const rightRequest = report.requests[right.q - 1];
    if (!rightRequest || rightRequest.purpose !== 'summary' || rightRequest.tries.length !== 1
      || rightRequest.tries[0].end !== right.seq || rightRequest.q !== right.q) return unavailable();
    if (events.size !== report.captured || start?.kind !== 'provider.finished' || start.purpose !== 'summary'
      || !start.compactionId || start.compactionId !== rightRequest.compaction || !start.fields.validTerminal
      || report.gaps.some(g => ['corrupt','dropped','unavailable'].includes(g)))
      return unavailable();
    let inspected = 0;
    for (const row of rows) {
      if (row.seq > report.through) continue;
      if (++inspected > 8192) cap();
      if (bySeq.has(row.seq)) return unavailable();
      bySeq.set(row.seq, row);
    }
    if (!bySeq.get(right.seq)?.saved?.inputs?.some(i => i.seq === right.input && typeof i.body === 'string')) return unavailable();
    result.applicable = true;
    // An automatic cut can be followed in the same run even if it was
    // never installed. A manual cut has no run. Cross that boundary only
    // for a later request that really carries the installed text.
    const plans = report.summaries.filter(s => s.id === start.compactionId && s.requests.includes(right.q));
    if (plans.length !== 1) return unavailable();
    const plan = plans[0], final = plan.outputs?.at(-1);
    let installedText;
    function summaryReceipt(q, t, end, saved) {
      if (!installedText || q.purpose !== 'answer' || q.seq <= plan.terminal) return null;
      const candidates = q.inputs.filter(m => m.kind === 'summary_envelope' && m.source === plan.terminal);
      if (candidates.length !== 1 || saved.inputs?.length !== 1) return null;
      const [m] = candidates, [input] = saved.inputs;
      const wire = events.get(q.wire), [route] = t.dispatches;
      if (input.source !== q.origin || input.seq !== q.wire || !(q.seq < input.seq && input.seq < end.traceSeq)
        || wire?.kind !== (input.source === 'sdk' ? 'transport.dispatched' : 'transport.forwarded')
        || wire.modelCallId !== end.modelCallId || wire.attemptId !== end.attemptId
        || !end.dispatchId || wire.dispatchId !== end.dispatchId || route.blocked
        || (input.source === 'sdk' ? input.seq !== route.seq : input.source !== 'forwarded' || input.seq !== route.forwarded)
        || wire.fields.format !== 'chat_completions' || typeof input.body !== 'string') return null;
      if (input.body.length > 2 * 1024 * 1024) cap();
      charge(input.body);
      if (encoder.encode(input.body).length !== wire.fields.bytes) return null;
      const messages = JSON.parse(input.body)?.messages;
      const record = wire.fields.messages?.[m.position], text = messages?.[m.position]?.content;
      if (!Array.isArray(messages) || messages.length !== wire.fields.messages?.length
        || m.role !== 'system' || record?.role !== 'system' || messages[m.position]?.role !== 'system'
        || !m.version || m.version !== record.content?.version || typeof text !== 'string'
        || text.length !== record.content.chars || encoder.encode(text).length !== record.content.bytes
        || !text.endsWith(installedText)) return null;
      return { seq: input.seq, boundary: input.source, position: m.position, offset: text.length - installedText.length };
    }

    // For observed writes require explicit CSV column identities, not text
    // proximity. Do not guess through quoted fields, duplicate headers,
    // duplicate codes, missing values or ambiguous line endings.
    function table(text, base) {
      charge(text);
      if (text.length > 1024 * 1024 || /["\0]|\r(?!\n)/.test(text)) return false;
      const at = text.indexOf('\n');
      if (at < 0 || at > 2048) return false;
      const header = text.slice(0, at).replace(/\r$/, '').replace(/^\uFEFF/, '').split(',');
      if (header.length > 64 || new Set(header).size !== header.length || !header.includes('code')
        || header.some(c => !/^[a-z][a-z0-9_]{0,47}$/.test(c))) return false;
      const key = header.indexOf('code');
      const columns = header.flatMap((name, i) => name.endsWith('_line') ? [i] : []);
      if (!identifier && !columns.length) return false;
      let line = 1, row;
      for (let start = at + 1; start < text.length;) {
        if (++line > 16384) cap();
        const next = text.indexOf('\n', start);
        const end = next < 0 ? text.length : next;
        if (end - start > 8192) return false;
        const cells = text.slice(start, end).replace(/\r$/, '').split(',');
        if (cells.length !== header.length || !cells[key] || cells[key] !== cells[key].trim()) return false;
        if (cells[key] === marker) {
          if (row) return false;
          const offsets = [];
          let pos = start;
          for (const s of cells) { offsets.push(pos); pos += s.length + 1; }
          row = { cells, offsets, line };
        }
        start = end + 1;
      }
      if (!row) return true;
      const codeOffset = row.offsets[key];
      if (identifier) add({ ...base, form: 'original', line: row.line, offset: codeOffset, column: key + 1 });
      else for (const i of columns) {
        const n = row.cells[i];
        if (n !== original && n !== suffix) continue;
        add({ ...base, form: n === original ? 'original' : 'suffix', line: row.line,
          offset: row.offsets[i], codeOffset, column: i + 1 });
      }
      return true;
    }

    // Within the same physical line, match the complete token. For a
    // numeric cut, require the row ID within 96 UTF-16 units and do not
    // cross another candidate ID. Avoid partial digits and decimals.
    function locate(text, base) {
      charge(text);
      let line = 1, near = -Infinity, pending = [];
      for (const m of text.matchAll(/\r\n|[\r\n]|[A-Za-z0-9_-]+/g)) {
        if (++words > 1000000) cap();
        const [token] = m, pos = m.index;
        if (token[0] === '\n' || token[0] === '\r') { line++; near = -Infinity; pending = []; continue; }
        if (identifier) {
          if (token === marker) add({ ...base, form: 'original', line, offset: pos });
        } else if (/^[A-Z]{1,8}\d{2,8}$/.test(token)) {
          near = token === marker ? pos : -Infinity;
          for (const v of pending) if (near - v.offset >= 0 && near - v.offset <= 96) add({ ...v, codeOffset: near });
          pending = [];
        } else if (token === original || token === suffix) {
          if (/\d\.$/.test(text.slice(Math.max(0, pos - 2), pos)) || /^\.\d/.test(text.slice(pos + token.length, pos + token.length + 2))) continue;
          const hit = { ...base, form: token === original ? 'original' : 'suffix', line, offset: pos };
          if (pos - near <= 96) add({ ...hit, codeOffset: near });
          else { pending = pending.filter(v => pos - v.offset <= 96); pending.push(hit); }
        }
      }
    }

    if (revisions?.limited || !Array.isArray(revisions?.effects)) result.gaps++;
    result.writeGaps = revisions?.gaps ?? 0;
    for (const effect of revisions?.effects ?? []) {
      if (effect.seq < right.seq || effect.receipt > report.through) continue;
      if (!valid(effect.slot) || !(effect.seq < effect.effect && effect.effect < effect.receipt)
        || effect.readback != null && !(effect.receipt < effect.readback && effect.readback <= report.through)
        || effect.input != null && !(effect.readback && effect.readback < effect.input && effect.input <= report.through)) return unavailable();
      const list = effects.get(effect.seq) ?? [];
      list.push(effect);
      effects.set(effect.seq, list);
    }
    for (const q of report.requests) {
      if (q.q < right.q || q.seq > report.through || !['summary','answer'].includes(q.purpose)) continue;
      const sameRun = (start.runId && q.run === start.runId) || q.compaction === start.compactionId;
      if (!sameRun && !(installedText && q.inputs.some(i => i.kind === 'summary_envelope' && i.source === plan.terminal))) continue;
      if (q.tries.length !== 1) { result.gaps++; continue; }
      const t = q.tries[0], seq = t.end, row = bySeq.get(seq), end = events.get(seq), requested = events.get(q.seq);
      const saved = row?.saved;
      if (seq < right.seq || seq > report.through || !t.terminal || t.finish === 'length' || !saved
        || requested?.kind !== 'model.requested' || end?.kind !== 'provider.finished'
        || !end.fields.validTerminal || !end.modelCallId || end.modelCallId !== requested.modelCallId
        || !end.attemptId || end.attemptId !== t.id || t.dispatches.length !== 1
        || q.seq >= seq || end.runId !== q.run || end.traceId !== start.traceId || end.purpose !== q.purpose
        || row.partial || saved.state !== 'ended' || row.purpose !== q.purpose
        || typeof saved.content !== 'string' || saved.content.length !== end.fields.contentChars
        || typeof saved.reasoning_content !== 'string' || saved.reasoning_content.length !== end.fields.opaqueChars) {
        if (q.q === right.q) return unavailable();
        result.gaps++; continue;
      }
      const carried = summaryReceipt(q, t, end, saved);
      if (!sameRun && !carried) { result.gaps++; continue; }
      if (carried && !result.firstCarry) result.firstCarry = { ...carried, q: q.q, end: seq };
      if (plan.replaced && final?.installed && final.q === q.q && q.q === plan.requests.at(-1)
        && plan.terminal <= report.through && seq < final.seq && final.seq < plan.terminal
        && q.purpose === 'summary' && q.compaction === plan.id && saved.content
        && final.generated === plan.summaryVersion && plan.summaryVersion
        && end.fields.output?.content?.version === final.generated) {
        installedText = saved.content;
        result.installed = { q: q.q, seq: plan.terminal, generated: final.seq };
      }
      result.checked++;
      const point = { q: q.q, seq, purpose: q.purpose, replay: t.source === 'replay', carried };
      locate(saved.reasoning_content, { ...point, field: 'reason' });
      locate(saved.content, { ...point, field: 'content' });
      for (const v of effects.get(seq) ?? []) {
        const tools = saved.tools.filter(t => t.index + 1 === v.slot);
        if (v.q !== q.q || tools.length !== 1 || tools[0].name !== 'write_file') return unavailable();
        const raw = tools[0].arguments;
        if (raw.length > 1024 * 1024) cap();
        charge(raw);
        const { content } = JSON.parse(raw);
        if (!table(content, { ...point, field: 'write', slot: v.slot, effect: v.effect, receipt: v.receipt,
          readback: v.readback, input: v.input, boundary: v.boundary })) result.writeGaps++;
      }
    }
  } catch (error) { return { ...unavailable(), limited: error?.message === 'limit' }; }
  return result;
}
