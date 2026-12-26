/**
 * Private, cursor-local cross-check. Link a reference in a model proposal or
 * answer to an earlier, complete set of numbered CSV reads. This function is
 * embedded verbatim in the local viewer. Never return rows or response text.
 */
export function localCitations(pastRows, report, current) {
  const result = { mismatches: [], checked: 0, skipped: 0, gaps: 0, limited: false };
  const cap = () => { result.limited = true; throw Error('limit'); };
  const id = v => typeof v === 'string' && /^h_[a-f0-9]{32}$/.test(v);
  const encoder = new TextEncoder();
  const bytes = s => encoder.encode(s).length;
  let remaining = 32 * 1024 * 1024, work = 1000000;
  function sizeOf(s, limit) {
    if (s.length > limit) cap();
    const n = bytes(s);
    if (n > limit || (remaining -= n) < 0) cap();
    return n;
  }
  function one(list, match) {
    if (!Array.isArray(list)) return null;
    if ((work -= list.length) < 0) cap();
    let hit;
    for (const item of list) if (match(item)) {
      if (hit) return null;
      hit = item;
    }
    return hit;
  }
  const events = new Map(), local = new Map(), attempts = new Map(), receipts = new Map();
  const seen = new Set(), duplicate = new Set(), barriers = [], observations = new Map();
  const key = (run, call) => JSON.stringify([run, call]);
  function observe(path, seq, version, end = seq) {
    if (!id(path)) { barriers.push({ seq, end }); return; }
    if (!observations.has(path)) observations.set(path, []);
    observations.get(path).push({ seq, version, end });
  }

  // The input grant must cover both the source and the attempt being checked.
  // Never fall back to searching free text in a summary or a user message.
  function attempt(q) {
    if (q?.purpose !== 'answer' || q.delivery?.state !== 'answer_matched') return null;
    const seq = q.delivery.terminal;
    if (attempts.has(seq)) return attempts.get(seq);
    attempts.set(seq, null);
    const row = local.get(seq), end = events.get(seq), assistant = events.get(q.delivery.assistant);
    const saved = row?.saved, inputs = saved?.inputs;
    if (row?.purpose !== 'answer' || row.partial || saved?.state !== 'ended' || !Array.isArray(inputs)
      || inputs.length !== 1 || end?.kind !== 'provider.finished' || !end.fields.validTerminal
      || !['tool_calls', 'stop'].includes(end.fields.finish) || end.fields.slotsTruncated !== false
      || assistant?.fields.type !== 'message.assistant' || !(seq < assistant.traceSeq)
      || assistant.runId !== q.run || end.runId !== q.run || q.tries.length !== 1
      || q.tries[0].end !== seq || events.get(q.seq)?.modelCallId !== end.modelCallId) return null;
    const item = inputs[0], wire = events.get(item?.seq);
    if (!wire || typeof item.body !== 'string' || !['forwarded', 'sdk'].includes(item.source)
      || wire.kind !== (item.source === 'sdk' ? 'transport.dispatched' : 'transport.forwarded')
      || !(q.seq < item.seq && item.seq < seq) || !wire.dispatchId || wire.dispatchId !== end.dispatchId
      || !wire.attemptId || wire.attemptId !== end.attemptId || wire.modelCallId !== end.modelCallId
      || wire.runId !== q.run || wire.fields.format !== 'chat_completions' || !Array.isArray(wire.fields.messages)
      || wire.fields.bytes !== sizeOf(item.body, 2 * 1024 * 1024)) return null;
    let messages;
    try { messages = JSON.parse(item.body)?.messages; } catch { return null; }
    if (!Array.isArray(messages) || !messages.length || messages.length !== wire.fields.messages.length) return null;
    const value = { q, seq, saved, end: end.fields, assistant: assistant.fields,
      input: item.seq, boundary: item.source, messages, manifest: wire.fields.messages };
    attempts.set(seq, value);
    return value;
  }

  // Accept only these flat argument schemas. Count separators outside strings
  // so that a duplicate JSON member cannot silently replace the first one.
  function proposal(a) {
    const turn = attempt(report.requests[a.originQ - 1]);
    if (!turn || turn.q.delivery.assistant !== a.seq || turn.end.finish !== 'tool_calls' || a.child || !id(a.call)
      || a.execution === 'id_reused' || duplicate.has(key(a.run, a.call))) return null;
    const slot = one(turn.end.slots, t => t.call === a.call);
    const output = one(turn.end.output?.calls, t => t.call === a.call);
    if (slot?.tool !== a.tool || !slot.offered || !Number.isSafeInteger(slot.index) || slot.index < 0
      || !one(turn.end.slots, t => t.index === slot.index) || output?.tool !== a.tool
      || !id(a.proposedVersion) || output.arguments?.version !== a.proposedVersion) return null;
    const source = one(turn.saved.tools, t => t.index === slot.index), raw = source?.arguments;
    if (source?.name !== a.tool || typeof raw !== 'string' || raw.length !== slot.argumentChars
      || raw.length !== output.arguments.chars || sizeOf(raw, 1024 * 1024) !== output.arguments.bytes) return null;
    let obj;
    try { obj = JSON.parse(raw); } catch { return null; }
    if (typeof obj?.path !== 'string' || !obj.path || obj.path.length > 256 || /[\x00-\x1f\ud800-\udfff]/u.test(obj.path)) return null;
    let quoted = false, count = 0;
    for (let i = 0; i < raw.length; i++) {
      if (quoted && raw[i] === '\\') i++;
      else if (raw[i] === '"') quoted = !quoted;
      else if (!quoted && raw[i] === ':') count++;
    }
    if (Object.keys(obj).length !== count) return null;
    if (a.tool === 'write_file') {
      if (count !== 2 || typeof obj.content !== 'string' || /[\x00\ud800-\udfff]/u.test(obj.content)) return null;
      const next = attempt(report.requests[a.nextReceiptQ - 1]);
      if (next) {
        const hit = one(next.q.inputs, m => m.kind === 'journal_position' && m.source === a.seq && m.role === 'assistant');
        const manifest = next.manifest[hit?.position]?.calls, copy = one(manifest, m => m.call === a.call);
        if (copy?.arguments?.version === a.proposedVersion) {
          const echo = next.messages[hit.position]?.tool_calls?.[manifest.indexOf(copy)]?.function;
          if (echo?.name !== 'write_file' || echo.arguments !== raw) return null;
        }
      }
    } else if (!Object.entries(obj).every(([k, v]) => k === 'path'
      || ['offset', 'limit'].includes(k) && Number.isSafeInteger(v) && v >= 0)) return null;
    return { obj, raw, seq: turn.seq, slot: slot.index + 1 };
  }

  // Use the original call and receipt at verified journal positions, including
  // the separate copy of the call in the model input and its protocol ID.
  function read(a, p) {
    const v = a.read, path = p.obj.path;
    const turn = attempt(report.requests[a.nextReceiptQ - 1]);
    if (!turn || a.error !== false || a.execution !== 'returned' || a.rawEqualsReceipt !== true
      || v?.coverage !== 'whole' || !id(v.version) || !id(v.pathId) || v.pathId !== a.pathId
      || a.pathSource !== 'executor' || a.decisions.some(d => d.changed)
      || !(a.seq < a.entered && a.entered < a.returned && a.returned < a.observedAt && a.observedAt < turn.q.seq)) return null;
    const position = (seq, role) => one(turn.q.inputs, m =>
      m.kind === 'journal_position' && m.source === seq && m.role === role)?.position;
    const from = position(a.seq, 'assistant'), to = position(a.observedAt, 'tool');
    if (!(from < to)) return null;
    const origin = turn.manifest[from], manifest = turn.manifest[to];
    const call = one(origin?.calls, t => t.call === a.call);
    if (!call || call.tool !== 'read_file' || call.arguments?.version !== a.proposedVersion) return null;
    const earlier = turn.messages[from], echo = earlier?.tool_calls?.[origin.calls.indexOf(call)];
    const message = turn.messages[to], value = message?.content;
    if (earlier?.role !== 'assistant' || !echo?.id || echo.id !== message?.tool_call_id
      || !one(turn.manifest, m => m.role === 'tool' && m.call === a.call)
      || !one(turn.messages, m => m.role === 'tool' && m.tool_call_id === echo.id)
      || echo.function?.name !== 'read_file' || echo.function.arguments !== p.raw
      || message.role !== 'tool' || manifest?.role !== 'tool' || manifest.call !== a.call
      || !id(a.content) || manifest.content?.version !== a.content || typeof value !== 'string'
      || manifest.content.chars !== value.length || sizeOf(value, 1024 * 1024) !== manifest.content.bytes) return null;
    const meta = events.get(a.returned).fields, info = meta.read.path, start = events.get(a.entered).fields.path;
    const head = path + ' — lines 1-' + v.lines + ' of ' + v.lines + '\n';
    const body = value.slice(head.length);
    if (!value.startsWith(head) || info.chars !== path.length || info.bytes !== bytes(path)
      || info.chars !== start.chars || info.bytes !== start.bytes
      || meta.rawResult.chars !== value.length || meta.rawResult.bytes !== manifest.content.bytes
      || a.bytes !== manifest.content.bytes || body.length !== v.returnedChars || bytes(body) !== v.bytes) return null;
    const link = { path, q: a.originQ, proposal: a.seq, returned: a.returned, receipt: a.observedAt,
      input: turn.input, boundary: turn.boundary, line: null };
    receipts.set(a.observedAt, { a, value });
    return { a, link, body };
  }
  // A later copy cannot retroactively supply missing evidence. A conflicting
  // copy at the SAME journal position and version stops further use.
  function checkCopies(turn) {
    if ((work -= turn.q.inputs.length) < 0) cap();
    for (const m of turn.q.inputs) {
      if (m.kind !== 'journal_position' || m.role !== 'tool') continue;
      const item = receipts.get(m.source), wire = turn.manifest[m.position];
      if (!item || wire?.call !== item.a.call || wire.content?.version !== item.a.content) continue;
      if (turn.messages[m.position]?.content !== item.value) {
        observe(item.a.pathId, turn.input, null);
        result.gaps++;
      }
    }
  }

  // A set is one read proposal, one receiving input, one directory and one
  // series of numbered volumes. Different sets never fill each other's gaps.
  const batches = new Map(), series = new Map(), targets = [], paths = new Map(), versions = new Map();
  function family(path) {
    const m = /^((?:[A-Za-z0-9_][\w.-]*\/)*[A-Za-z][\w.-]*[-_])(\d{1,5})\.csv$/.exec(path);
    return m && m[1] + '#'.repeat(m[2].length);
  }
  function add(a, p) {
    const path = p.obj.path, name = family(path);
    if (!name) return;
    const prior = paths.get(path);
    if (prior && a.returned && prior !== a.pathId) observe(prior, a.returned, null);
    if (a.returned && id(a.pathId)) paths.set(path, a.pathId);
    const doc = read(a, p);
    if (doc) {
      const same = versions.get(a.read.version);
      if (same && same.body !== doc.body) {
        observe(same.a.pathId, doc.link.input, null);
        observe(a.pathId, doc.link.input, null);
        result.gaps++;
      } else versions.set(a.read.version, doc);
    }
    const batchKey = a.originQ + '/' + name;
    if (!batches.has(batchKey)) batches.set(batchKey, { name, q: a.originQ, parts: [] });
    batches.get(batchKey).parts.push(doc);
  }
  function index(group) {
    const parts = group.parts;
    if (parts.length < 2 || parts.some(d => !d)) return false;
    const docs = new Map(), lines = new Map(), codes = new Set(), pathIds = new Set();
    let header;
    for (const d of parts) {
      const { a, link, body } = d;
      if (link.input !== parts[0].link.input || docs.has(link.path) || pathIds.has(a.pathId)
        || /["\x00\ud800-\udfff]/u.test(body)) return false;
      const rows = body.split(/\r?\n/);
      if (rows.length > 8192) cap();
      if (rows.length !== a.read.lines) return false;
      if (rows.at(-1) === '') rows.pop();
      if (rows.length < 2 || (header !== undefined && header !== rows[0])) return false;
      header = rows[0];
      const columns = header.split(','), n = columns.indexOf('source_line'), c = columns.indexOf('code');
      if (n < 0 || c < 0 || new Set(columns).size !== columns.length
        || columns.some(k => !/^[a-z][a-z0-9_]*$/.test(k) || (k !== 'source_line' && /(^|_)line($|_)/.test(k)))) return false;
      for (let i = 1; i < rows.length; i++) {
        const cells = rows[i].split(','), raw = cells[n], code = cells[c], number = Number(raw);
        if (cells.length !== columns.length || !/^[1-9]\d{0,8}$/.test(raw) || lines.has(number)
          || !/^(?:[A-Z]{1,8}\d{2,8}|—)$/.test(code) || codes.has(code)) return false;
        lines.set(number, { doc: d, code, line: i + 1 });
        codes.add(code);
      }
      pathIds.add(a.pathId);
      docs.set(link.path, d);
    }
    Object.assign(group, { docs, lines, ready: parts[0].link.input, start: Math.min(...parts.map(d => d.a.entered)) });
    if (!series.has(group.name)) series.set(group.name, []);
    series.get(group.name).push(group);
    return true;
  }
  function stable(group, until) {
    if ((work -= barriers.length) < 0) cap();
    if (barriers.some(b => b.seq < until && b.end >= group.start)) return false;
    for (const { a } of group.parts) {
      const history = observations.get(a.pathId);
      if (!history || (work -= history.length) < 0) cap();
      if (history.some(h => h.seq < until && h.end >= a.entered && h.version !== a.read.version)) return false;
    }
    return true;
  }

  function compare(target, value, line) {
    const pattern = /(?<![\w./\\:-])([\w./-]{1,244}[-_]\d{1,5}\.csv)[\x60*]{0,2}[ \t]{0,12}(第|源行号?|原始行号?|source_line)[ \t:：=]{0,12}[\x60*]{0,2}([1-9]\d{0,8})(?![\w.])[\x60*]{0,2}[ \t]{0,8}(行)?/g;
    const hits = [...value.matchAll(pattern)];
    if (!hits.length) return;
    const codes = new Set(value.match(/(?<![\w-])[A-Z]{1,8}\d{2,8}(?![\w-])/g));
    const [code] = codes;
    const unclear = codes.size !== 1 || /^\s*>/.test(value)
      || /物理行|文件行|旧版|旧表|旧稿|误引|误写|错卷|并非|不在|不是|不要|不应|更正|错误|反例|假设|示例|[?？]/.test(value)
      || /\b(?:not|wrong|old|previous|prior|earlier|example|physical|incorrect)\b/i.test(value);
    const counts = new Map();
    for (const [, path] of hits) {
      const name = family(path);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    for (const hit of hits) {
      if (result.checked + result.skipped >= 2048) cap();
      const [, path, marker, raw, suffix] = hit;
      const name = family(path), number = Number(raw), plain = marker === '第';
      const choices = series.get(name);
      const range = /^[\x60* \t]*(?:[-–—~～至]|\.\.)/.test(value.slice(hit.index + hit[0].length));
      if (unclear || range || !choices || counts.get(name) !== 1 || (plain && !suffix)) { result.skipped++; continue; }
      if ((work -= choices.length) < 0) cap();
      const set = choices.findLast(g => g.ready < target.seq && g.docs.has(path));
      const cited = set?.docs.get(path), source = set?.lines.get(number);
      // A bare "第 N 行" may be a physical row. Require an impossibly large
      // physical row in both files AND the exact identifier in source_line.
      if (!source || source.code !== code || !stable(set, target.seq)
        || (plain && number <= Math.max(cited.a.read.lines, source.doc.a.read.lines))) {
        result.skipped++; continue;
      }
      result.checked++;
      if (source.doc === cited) continue;
      if (result.mismatches.length >= 128) cap();
      result.mismatches.push({ ...target, code, sourceLine: number, line, cited: { ...cited.link },
        actual: { ...source.doc.link, line: source.line } });
    }
  }
  function inspect({ target, content }) {
    if (!content.includes('.csv')) return;
    const rows = content.split(/\r?\n/);
    if (rows.length > 32768) cap();
    let fence = null;
    for (let i = 0; i < rows.length; i++) {
      const line = rows[i], marker = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
      if (marker) { fence = fence === marker ? null : fence ?? marker; continue; }
      if (fence || !line.includes('.csv')) continue;
      if (line.length > 16384) cap();
      compare(target, line, i + 1);
    }
  }

  function scan() {
    if (report.captured > 131072 || report.actions.length > 4096 || report.requests.length > 8192) cap();
    let last = 0;
    const writers = new Map(), readers = new Map();
    for (const e of current) {
      const s = e.traceSeq;
      if (s > report.through) break;
      if (!Number.isSafeInteger(s) || s <= last) { result.gaps++; return; }
      last = s;
      events.set(s, e);
      const f = e.fields, call = key(e.runId, f.call);
      if (e.kind === 'tool.executing' || e.kind === 'tool.returned' || e.kind === 'journal.link' && f.type === 'tool.finished') {
        const item = e.kind + call;
        if (seen.has(item)) duplicate.add(call);
        seen.add(item);
      }
      if (e.kind === 'capture.gap' || e.kind === 'tool.effect' && ['checkpoint_error', 'uncaptured', 'restore_applied'].includes(f.stage))
        barriers.push({ seq: s, end: s });
      if (e.kind === 'tool.effect' && f.stage === 'changed') observe(f.path?.version, s, null);
      if (e.kind === 'tool.executing' && f.tool === 'write_file') writers.set(call, e);
      if (e.kind === 'tool.returned' && f.tool === 'write_file') {
        const start = writers.get(call);
        observe(start?.fields.path?.version, start?.traceSeq ?? s, null, s);
        writers.delete(call);
      }
      if (e.kind === 'tool.executing' && f.tool === 'read_file') readers.set(call, f.path?.version);
      if (e.kind === 'tool.returned' && f.tool === 'read_file') {
        const path = readers.get(call);
        if (path && path !== f.read?.path?.version) observe(path, s, null);
        if (f.read) observe(f.read.path?.version, s, f.read.fileVersion);
      }
    }
    for (const w of writers.values()) observe(w.fields.path?.version, w.traceSeq, null, Infinity);
    if (events.size !== report.captured || report.gaps.some(g => ['corrupt', 'dropped', 'unavailable'].includes(g))) {
      result.gaps++; return;
    }
    let count = 0;
    for (const r of pastRows) {
      if (r.seq > report.through) break;
      if (++count > 8192) cap();
      if (events.has(r.seq)) local.set(r.seq, local.has(r.seq) ? null : r);
    }

    const incomplete = new Set();
    for (const a of report.actions) {
      if (a.child || !['read_file', 'write_file'].includes(a.tool)) continue;
      const p = proposal(a);
      if (!p) {
        if (a.tool === 'read_file') incomplete.add(a.originQ);
        result.gaps++; continue;
      }
      if (a.tool === 'read_file') { add(a, p); continue; }
      targets.push({ target: { kind: a.tool, q: a.originQ, seq: p.seq, proposal: a.seq, receipt: a.observedAt,
        slot: p.slot }, content: p.obj.content });
    }
    for (const batch of batches.values()) {
      if (incomplete.has(batch.q) || !index(batch)) result.gaps++;
    }
    for (const q of report.requests) {
      if (q.purpose !== 'answer' || !q.delivery?.assistant) continue;
      const turn = attempt(q);
      if (!turn) {
        if (events.get(q.delivery.assistant)?.fields.finish === 'stop') result.gaps++;
        continue;
      }
      checkCopies(turn);
      if (turn.end.finish !== 'stop' || turn.end.output?.calls?.length !== 0) continue;
      const value = turn.saved.content, descriptor = turn.end.output.content;
      if (typeof value !== 'string' || !id(descriptor?.version) || descriptor.version !== turn.assistant.content?.version
        || value.length !== descriptor.chars || sizeOf(value, 1024 * 1024) !== descriptor.bytes) {
        result.gaps++; continue;
      }
      targets.push({ target: { kind: 'answer', q: q.q, seq: turn.seq, proposal: q.delivery.assistant,
        receipt: null, slot: null }, content: value });
    }
    targets.sort((a, b) => a.target.seq - b.target.seq);
    for (const target of targets) inspect(target);
  }
  try { scan(); }
  catch { return { mismatches: [], checked: 0, skipped: 0, gaps: 1, limited: result.limited }; }
  return result;
}
