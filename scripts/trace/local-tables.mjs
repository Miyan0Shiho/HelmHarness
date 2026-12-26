/**
 * Count CSV records in verified read_file receipts that reappear in a private
 * input. Use one revealed cursor. No filesystem, network, raw reasoning, DOM
 * or public export. This function must be self-contained for the local page.
 */
export function localTables(rows, report, current) {
  const empty = () => ({ groups: [], covered: 0, skipped: 0, gaps: 0, limited: false });
  const result = empty(), encoder = new TextEncoder();
  const cap = () => { result.limited = true; return null; };
  const bytes = s => encoder.encode(s).length;
  const id = s => typeof s === 'string' && /^h_[0-9a-f]{32}$/.test(s);
  const one = (list, test) => {
    if (!Array.isArray(list)) return null;
    let hit;
    for (const item of list) if (test(item)) {
      if (hit) return null;
      hit = item;
    }
    return hit;
  };
  const exact = (field, text) => field?.chars === text.length && field.bytes === bytes(text);
  const through = report?.through;
  const events = new Map(), attempts = new Map(), inputs = new Map(), repeated = new Set();
  const gaps = [], receipts = new Map();
  let remaining = 32 * 1024 * 1024;
  function index() {
    if (!Number.isSafeInteger(through) || through < 0
      || report.gaps.some(g => ['corrupt', 'dropped', 'unavailable'].includes(g))) return false;
    const seen = new Map();
    let last = 0;
    for (const e of current) {
      if (e.traceSeq > through) break;
      if (!Number.isSafeInteger(e.traceSeq) || e.traceSeq <= last) return false;
      if (events.size >= 131072) return cap();
      events.set(last = e.traceSeq, e);
      if (e.kind === 'capture.gap') gaps.push(last);
      const kind = e.kind === 'journal.link' ? e.fields.type : e.kind;
      if (!['tool.executing','tool.returned','tool.finished','approval.requested','approval.resolved',
        'provider.attempted','provider.finished','transport.dispatched','transport.forwarded'].includes(kind)) continue;
      const token = kind.startsWith('tool.') ? e.fields.call : kind.startsWith('approval.') ? e.fields.approval
        : kind.startsWith('provider.') ? e.attemptId : e.dispatchId;
      const tag = JSON.stringify([e.runId, kind, token]);
      if (seen.has(tag)) { repeated.add(seen.get(tag)); repeated.add(last); }
      else seen.set(tag, last);
    }
    if (events.size !== report.captured) return false;
    last = 0;
    for (const r of rows) {
      if (r.seq > through) break;
      if (!Number.isSafeInteger(r.seq) || r.seq <= last) return false;
      if (attempts.size >= 8192) return cap();
      attempts.set(last = r.seq, r);
    }
    return true;
  }

  // A successful model attempt and its durable answer are different boundaries.
  // Inputs need an observed end. Public answer text also needs its journal entry.
  function attempt(q, durable) {
    if (!(q?.seq <= through)) return null;
    const seq = q.delivery?.terminal, row = attempts.get(seq), end = events.get(seq);
    const request = events.get(q.seq);
    const origin = one(q.tries, t => t.id === end?.attemptId && t.end === seq && t.terminal);
    if (q?.purpose !== 'answer' || row?.purpose !== 'answer' || row.partial !== false || row.saved?.state !== 'ended'
      || end?.kind !== 'provider.finished' || !end.fields.validTerminal || !['stop', 'tool_calls'].includes(end.fields.finish)
      || request?.kind !== 'model.requested' || !(q.seq < seq) || !end.modelCallId
      || request.modelCallId !== end.modelCallId || end.runId !== q.run || request.runId !== q.run
      || !end.attemptId || !origin || !(q.seq < origin.seq && origin.seq < seq)
      || repeated.has(origin.seq) || repeated.has(seq)
      || gaps.some(s => q.seq < s && s < (durable ? q.delivery.assistant : seq))) return null;
    if (durable) {
      const journal = events.get(q.delivery.assistant);
      if (q.delivery.state !== 'answer_matched' || journal?.kind !== 'journal.link' || journal.fields.type !== 'message.assistant'
        || journal.runId !== q.run || journal.modelCallId !== end.modelCallId || seq >= journal.traceSeq) return null;
    }
    return { saved: row.saved, end, origin };
  }
  function input(q) {
    if (!(q?.seq <= through)) return null;
    const key = q.delivery?.terminal;
    if (inputs.has(key)) return inputs.get(key);
    inputs.set(key, null);
    const matched = attempt(q, false);
    if (!matched) return null;
    const { saved, end, origin } = matched;
    if (!Array.isArray(saved.inputs) || saved.inputs.length !== 1 || end.fields.dispatches !== 1
      || origin.dispatches.length !== 1) return null;
    const [route] = origin.dispatches;
    const item = saved.inputs[0], wire = events.get(item?.seq);
    const sdk = item?.source === 'sdk';
    if (!wire || item.skipped !== undefined || !['sdk','forwarded'].includes(item.source) || typeof item.body !== 'string'
      || route.blocked || route.id !== end.dispatchId || repeated.has(route.seq) || repeated.has(item.seq)
      || !(origin.seq < route.seq && route.seq <= item.seq) || item.seq !== (sdk ? route.seq : route.forwarded)
      || wire.kind !== (sdk ? 'transport.dispatched' : 'transport.forwarded')
      || !wire.attemptId || wire.attemptId !== end.attemptId || !wire.dispatchId || wire.dispatchId !== end.dispatchId
      || wire.modelCallId !== end.modelCallId || wire.runId !== q.run || !(q.seq < item.seq && item.seq < key)
      || q.origin !== item.source || q.wire !== item.seq
      || wire.fields.format !== 'chat_completions' || !Array.isArray(wire.fields.messages)) return null;
    if (item.body.length > 2 * 1024 * 1024) return cap();
    const size = bytes(item.body);
    if (size > 2 * 1024 * 1024 || (remaining -= size) < 0) return cap();
    if (wire.fields.bytes !== size) return null;
    let messages;
    try { messages = JSON.parse(item.body)?.messages; } catch { return null; }
    if (!Array.isArray(messages) || messages.length !== wire.fields.messages.length || messages.length !== q.inputs.length) return null;
    const sent = { seq: item.seq, end: key, boundary: item.source, messages, manifest: wire.fields.messages };
    inputs.set(key, sent);
    return sent;
  }

  // A path from model arguments alone is not an observed filename. Correlate the
  // offered tool slot, proposal, effective path and echo in the receiving input.
  function proposal(a) {
    const q = report.requests[a.originQ - 1], source = attempt(q, true);
    if (!source || q.q !== a.originQ || q.run !== a.run || q.delivery.assistant !== a.seq
      || a.originState !== 'answer_matched' || !id(a.call) || !id(a.proposedVersion)) return null;
    const f = source.end.fields, slot = one(f.slots, t => t.call === a.call);
    const call = one(f.output?.calls, c => c.call === a.call);
    if (f.finish !== 'tool_calls' || f.slotsTruncated !== false || slot?.tool !== 'read_file' || slot.offered !== true
      || !Number.isSafeInteger(slot.index) || slot.index < 0 || !one(f.slots, t => t.index === slot.index)
      || call?.tool !== 'read_file' || call.arguments?.version !== a.proposedVersion) return null;
    const tool = one(source.saved.tools, t => t.index === slot.index);
    const raw = tool?.arguments;
    if (tool?.name !== 'read_file' || typeof raw !== 'string' || raw.length !== slot.argumentChars) return null;
    if (raw.length > 16384 || (remaining -= bytes(raw)) < 0) return cap();
    if (!exact(call.arguments, raw)) return null;
    let obj;
    try { obj = JSON.parse(raw); } catch { return null; }
    if (typeof obj?.path !== 'string' || Object.keys(obj).some(k => !['path','offset','limit'].includes(k))
      || Object.hasOwn(obj,'offset') && obj.offset !== 0
      || Object.hasOwn(obj,'limit') && (!Number.isSafeInteger(obj.limit) || obj.limit < 1)) return null;
    // Only scalar fields are allowed. Count separators outside strings to reject
    // duplicate keys even when their JSON string escaping differs.
    if (raw.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1 !== Object.keys(obj).length) return null;
    const path = obj.path.replaceAll('\\','/').replace(/^\.\//,'');
    if (!path || path.length > 1024 || /[:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(path)
      || path.split('/').some(x => !x || x === '.' || x === '..')) return null;
    return { path, raw, seq: q.delivery.terminal, slot: slot.index + 1, limit: obj.limit };
  }

  function authorized(a, start) {
    const permission = one(a.decisions, d => d.stage === 'permission');
    const prep = one(a.decisions, d => d.stage === 'prepare');
    if (!permission || prep?.outcome !== 'ready' || !id(a.prepared) || prep.version !== a.prepared
      || start.prepared?.version !== a.prepared || !id(a.effective) || start.effective?.version !== a.effective
      || !(a.seq < permission.seq && permission.seq < prep.seq && prep.seq < a.entered)
      || a.decisions.some(d => d.changed || ['deny','block','superseded'].includes(d.outcome)
        || d.stage === 'approval' && d.outcome !== 'approved')) return false;
    if (permission.outcome === 'allow') return !a.approval && !a.prompted && !a.resolved && !start.approval;
    const ask = events.get(a.prompted), answer = events.get(a.resolved);
    return permission.outcome === 'ask' && a.approval === 'approved' && id(start.approval)
      && prep.seq < a.prompted && a.prompted < a.resolved && a.resolved < a.entered
      && ask?.kind === 'journal.link' && ask.fields.type === 'approval.requested'
      && answer?.kind === 'journal.link' && answer.fields.type === 'approval.resolved'
      && ask.runId === a.run && answer.runId === a.run && ask.fields.call === a.call
      && ask.fields.approval === start.approval && answer.fields.approval === start.approval
      && ask.fields.input?.version === a.effective && answer.fields.decision === 'approved';
  }
  function observe(a, p) {
    const read = a.read, start = events.get(a.entered), finish = events.get(a.returned), receipt = events.get(a.observedAt);
    if ([a.prompted,a.resolved,a.entered,a.returned,a.observedAt].some(s => repeated.has(s))
      || a.execution !== 'returned' || a.error !== false
      || a.rawEqualsReceipt !== true || !id(a.content) || !id(a.pathId) || a.pathSource !== 'executor'
      || start?.kind !== 'tool.executing' || finish?.kind !== 'tool.returned' || receipt?.kind !== 'journal.link'
      || receipt.fields.type !== 'tool.finished' || receipt.fields.error !== false || finish.fields.outcome !== 'returned'
      || [start, finish, receipt].some(e => e.fields.call !== a.call || e.fields.tool !== 'read_file' || e.runId !== a.run)
      || !(a.seq < a.entered && a.entered < a.returned && a.returned < a.observedAt)
      || read?.coverage !== 'whole' || read.exactUtf8 !== true || read.pathId !== a.pathId || !id(read.version)
      || read.start !== 0 || read.end !== read.lines || read.selectedChars !== read.returnedChars
      || p.limit != null && p.limit < read.lines
      || start.fields.path?.version !== a.pathId || !exact(start.fields.path, p.path)
      || !authorized(a, start.fields)) return null;
    const mark = finish.fields.read;
    if (mark?.path?.version !== a.pathId || mark.fileVersion !== read.version || !exact(mark.path, p.path)
      || ['start','end','lines','selectedChars','returnedChars','bytes','exactUtf8'].some(k => mark[k] !== read[k])) return null;
    const q = report.requests[a.nextReceiptQ - 1], sent = input(q);
    if (!sent || q.q !== a.nextReceiptQ || q.q <= a.originQ || !(a.observedAt < q.seq)
      || sent.boundary !== a.nextReceiptBoundary || gaps.some(s => p.seq < s && s < sent.end)) return null;
    const pos = (role, seq) => one(q.inputs, m => m.role === role && m.kind === 'journal_position' && m.source === seq);
    const hit = pos('tool', a.observedAt), prior = pos('assistant', a.seq);
    if (!hit || !prior || !(prior.position < hit.position) || hit.call !== a.call || hit.version !== a.content) return null;
    const meta = sent.manifest[hit.position], msg = sent.messages[hit.position];
    const calls = sent.manifest[prior.position]?.calls, before = sent.messages[prior.position];
    const call = one(calls, c => c.call === a.call);
    if (call?.tool !== 'read_file' || call.arguments?.version !== a.proposedVersion || before?.role !== 'assistant'
      || sent.manifest[prior.position]?.role !== 'assistant' || meta?.role !== 'tool' || meta.call !== a.call
      || !one(sent.manifest, m => m.role === 'tool' && m.call === a.call)
      || msg?.role !== 'tool' || !msg.tool_call_id || typeof msg.tool_call_id !== 'string' || typeof msg.content !== 'string'
      || !one(sent.messages, m => m.role === 'tool' && m.tool_call_id === msg.tool_call_id)
      || !one(before.tool_calls, c => c.id === msg.tool_call_id)) return null;
    const echo = before.tool_calls?.[calls.indexOf(call)];
    if (echo?.type !== 'function' || echo.id !== msg.tool_call_id || echo.function?.name !== 'read_file'
      || echo.function.arguments !== p.raw) return null;
    const header = p.path + ' — lines 1-' + read.lines + ' of ' + read.lines + '\n';
    if (!msg.content.startsWith(header) || a.bytes !== a.rawBytes || a.bytes !== bytes(msg.content)
      || [meta.content, receipt.fields.content, finish.fields.rawResult].some(v => v?.version !== a.content || !exact(v, msg.content))) return null;
    const body = msg.content.slice(header.length);
    let lines = 1;
    for (let i = body.indexOf('\n'); i >= 0; i = body.indexOf('\n', i + 1)) lines++;
    if (body.length !== read.returnedChars || bytes(body) !== read.bytes || lines !== read.lines
      || /[\x00\ud800-\udfff]/u.test(body)) return null;
    receipts.set(a.observedAt, { call: a.call, version: a.content, id: msg.tool_call_id, text: msg.content });
    const edge = { q: a.originQ, seq: p.seq, slot: p.slot, returned: a.returned, receipt: a.observedAt,
      nextQ: q.q, nextEnd: sent.end, input: sent.seq, message: hit.position + 1, boundary: sent.boundary };
    return { path: p.path, pathId: a.pathId, version: read.version, body, edge };
  }

  // One terminal LF is a record terminator, not an empty record. Count an LF
  // inside a quoted value physically, but leave it in the same CSV record.
  function table(body) {
    const text = body.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n');
    if (!text || text.includes('\r')) return null;
    const header = [];
    let width = 0, start = 0, quoted = false, closed = false, records = 0, lines = 0;
    for (let i = 0; i <= text.length; i++) {
      const c = text[i];
      if (c === '\n' || c === undefined && !text.endsWith('\n')) lines++;
      if (c === undefined && text.endsWith('\n')) break;
      if (quoted) {
        if (c === undefined) return null;
        if (c !== '"') continue;
        if (text[i + 1] === '"') i++;
        else { quoted = false; closed = true; }
      } else if (c === ',' || c === '\n' || c === undefined) {
        if (++width > 128) return cap();
        if (!records) {
          if (i - start > 130) return null;
          const field = closed ? text.slice(start + 1,i - 1).replace(/""/g,'"') : text.slice(start,i);
          if (field.length > 64 || field !== field.trim() || !/^[\p{L}_][\p{L}\p{M}\p{N}_., ()-]*$/u.test(field)) return null;
          header.push(field);
        }
        if (c !== ',') {
          if (width < 2 || width !== header.length) return null;
          width = 0; records++;
        }
        start = i + 1; closed = false;
      } else if (closed) return null;
      else if (c === '"') {
        if (i !== start) return null;
        quoted = true;
      }
    }
    if (quoted || records < 2 || new Set(header.map(h => h.toLowerCase())).size !== header.length) return null;
    return { header, dataRows: records - 1, physicalRows: lines - 1 };
  }

  // An earlier read may no longer be in context. Re-check the actual answer
  // input for the same journal position, call and byte-for-byte receipt.
  function visibleReceipts(q) {
    const sent = input(q), visible = new Set();
    if (!sent) return visible;
    for (const hit of q.inputs) {
      if (hit.role !== 'tool' || hit.kind !== 'journal_position') continue;
      const ref = receipts.get(hit.source), meta = sent.manifest[hit.position], msg = sent.messages[hit.position];
      if (ref && hit.call === ref.call && hit.version === ref.version && meta?.role === 'tool'
        && meta.call === ref.call && meta.content?.version === ref.version && msg?.role === 'tool'
        && msg.tool_call_id === ref.id && msg.content === ref.text) visible.add(hit.source);
    }
    return visible;
  }

  // Look only at an observed committed answer. The two nearby numbers could
  // be unrelated. Never turn this lead into an automatic error classification.
  let found = 0;
  function mentions(q, groups) {
    const entry = attempt(q, true);
    if (entry?.end.fields.finish !== 'stop') return;
    const active = [...groups.values()].filter(g => g.files.length >= 2 && !g.versionsChanged);
    if (!active.length) return;
    const { end, saved } = entry, text = saved.content, meta = end.fields.output?.content;
    const assistant = events.get(q.delivery.assistant);
    if (!text || typeof text !== 'string' || saved.tools?.length || end.fields.output?.calls?.length
      || !id(meta?.version) || meta.version !== assistant.fields.content?.version) return;
    if (text.length > remaining || meta.bytes > remaining) return cap();
    if (!exact(meta, text) || !exact(assistant.fields.content, text)) return;
    remaining -= meta.bytes;
    if (!/\d/.test(text)) return;
    const visible = visibleReceipts(q), present = f => visible.has(f.receipt);
    const candidates = new Map(), seen = new Set(), counts = new Set();
    for (const g of active) {
      if (!g.files.every(f => present(f) || f.again.some(present))) continue;
      for (const kind of ['withHeaders','withSingleHeader']) {
        const key = g.dataRows + '/' + g[kind];
        counts.add(g.dataRows); counts.add(g[kind]);
        candidates.set(key, candidates.has(key) ? null : { g, kind });
      }
    }
    if (!candidates.size) return;
    for (const [i, line] of text.split('\n').entries()) {
      const near = [];
      for (const m of line.matchAll(/\d+/g)) {
        const start = m.index, stop = start + m[0].length, number = Number(m[0]);
        if (!counts.has(number) || m[0][0] === '0') continue;
        const prev = line.slice(Math.max(start - 20, 0), start), next = line.slice(stop, stop + 20);
        if (/[A-Za-z_#.$/+-]$|\d,$|(?:第|\b(?:line|row|record|item|id|q|step|seq))[ \t*~:#]*$/i.test(prev)
          || /^(?:[A-Za-z_%/+-]|[.,]\d)/.test(next)) continue;
        const unit = /^[ \t*_~]*(?:行|条|记录|(?:rows?|records?|entries|lines?|items?)\b)/i.test(next)
          || /(?:行数|条目数|记录数|\b(?:rows|records|entries|lines|items))[ \t*_~:：=]*$/i.test(prev);
        while (near.length && start - near[0].start > 96) near.shift();
        for (const v of near) {
          const values = [v.number, number].sort((a,b) => a-b);
          const key = values.join('/'), match = candidates.get(key);
          if (!match || seen.has(key) || !(unit || v.unit) || /[.。!?？！]/u.test(line.slice(v.start, start))) continue;
          if (++found > 1024) return cap();
          match.g.mentions.push({ q: q.q, seq: end.traceSeq, line: i + 1, values, kind: match.kind, files: match.g.files.length });
          seen.add(key);
        }
        near.push({ start, number, unit });
      }
    }
  }

  function scan() {
    if (!index()) { result.gaps++; return; }
    const paths = new Map(), names = new Map(), content = new Map(), accepted = [];
    const unique = (map, key, value) => map.set(key, !map.has(key) || map.get(key) === value ? value : null);
    let count = 0;
    for (const a of report.actions) {
      if (a.seq > through || a.tool !== 'read_file') continue;
      if (++count > 4096) return cap();
      if (a.child || a.error === true || a.execution === 'denied' || a.execution === 'superseded') { result.skipped++; continue; }
      const origin = proposal(a);
      if (origin && !/\.csv$/i.test(origin.path)) { result.skipped++; continue; }
      const item = origin && observe(a, origin);
      if (result.limited) return;
      if (!item) { result.gaps++; continue; }
      unique(paths, item.pathId, item.path);
      unique(names, item.path, item.pathId);
      unique(content, item.version, item.body);
      accepted.push(item);
    }
    const groups = new Map(), byFile = new Map(), byPath = new Map();
    function add({ pathId, path, version, body, edge }) {
      if (!paths.get(pathId) || !names.get(path) || content.get(version) == null) { result.gaps++; return; }
      const key = pathId + '/' + version;
      const old = byFile.get(key);
      if (old) {
        old.file.again.push(edge); old.file.repeats++;
        old.group.reads++; old.group.repeats++; result.covered++;
        return;
      }
      // Even a new version that is no longer parseable makes the old
      // group ambiguous. Do not present an old total as a current match.
      const history = byPath.get(pathId) ?? { versions: new Set(), files: [], groups: new Set() };
      if (!history.versions.has(version) && history.versions.size === 1) {
        for (const related of history.groups) related.versionsChanged++;
      }
      history.versions.add(version);
      byPath.set(pathId, history);
      const shape = table(body);
      if (!shape) { result.gaps++; return; }
      const { header, dataRows, physicalRows } = shape, signature = JSON.stringify(header);
      const group = groups.get(signature) ?? { header, files: [], dataRows: 0, physicalRows: 0, withHeaders: 0,
        withSingleHeader: 0, physicalWithHeaders: 0, reads: 0, repeats: 0, versionsChanged: 0, mentions: [] };
      if (!groups.has(signature) && groups.size >= 256) return cap();
      groups.set(signature, group);
      const file = { path, version, dataRows, physicalRows, ...edge, repeats: 0, again: [], versionCount: 1 };
      history.files.push(file);
      if (history.versions.size > 1 && !history.groups.has(group)) group.versionsChanged++;
      history.groups.add(group);
      group.files.push(file);
      byFile.set(key, { file, group });
      group.reads++;
      group.dataRows += dataRows;
      group.physicalRows += physicalRows;
      group.withHeaders += dataRows + 1;
      group.withSingleHeader = group.dataRows + 1;
      group.physicalWithHeaders += physicalRows + 1;
      result.covered++;
    }

    // Preserve the totals known when each answer was committed. Later reads
    // cannot supply evidence to explain an earlier answer.
    accepted.sort((a,b) => a.edge.nextEnd - b.edge.nextEnd || a.edge.message - b.edge.message);
    const answers = report.requests.filter(q => q.seq <= through && q.delivery?.assistant && q.delivery.assistant <= through)
      .sort((a,b) => a.delivery.terminal - b.delivery.terminal);
    let j = 0;
    for (const q of answers) {
      while (j < accepted.length && accepted[j].edge.nextEnd <= q.delivery.terminal && !result.limited) add(accepted[j++]);
      if (result.limited) break;
      mentions(q, groups);
    }
    while (j < accepted.length && !result.limited) add(accepted[j++]);
    for (const history of byPath.values()) for (const file of history.files) file.versionCount = history.versions.size;
    result.groups = [...groups.values()];
  }
  try { scan(); }
  catch { return { ...empty(), gaps: 1, limited: result.limited }; }
  return result;
}
