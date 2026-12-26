import { wholeReadBody } from './local-read-receipt.mjs';

/**
 * Compare only adjacent, independently observed write_file effects. Runs on
 * demand inside the private viewer. All three arguments are from one cursor.
 * Neither the path nor the identifier lists belong in a public report.
 */
export function localRevisions(rows, report, current, includeEffects = false) {
  const result = { pairs: [], covered: 0, skipped: 0, gaps: 0, limited: false };
  // Optional private-page join. Export position evidence only, never the
  // parsed proposal, path or text. The default pair comparison is unchanged.
  if (includeEffects === true) result.effects = [];
  const cap = () => { result.limited = true; return null; };
  const one = (list, filter) => {
    if (!Array.isArray(list)) return null;
    let item;
    for (const value of list) if (filter(value)) {
      if (item) return null;
      item = value;
    }
    return item;
  };
  const encoder = new TextEncoder();
  const bytes = text => encoder.encode(text).length;
  const id = v => typeof v === 'string' && /^h_[a-f0-9]{32}$/.test(v);
  const events = new Map(), attempts = new Map(), inputs = new Map();
  let remaining = 32 * 1024 * 1024;
  const seen = new Map(), ambiguous = new Set();
  function remember(row, kind, key) {
    if (!id(key) || typeof row.runId !== 'string') return;
    const tag = JSON.stringify([row.runId, kind, key]);
    const previous = seen.get(tag);
    if (previous) { ambiguous.add(previous); ambiguous.add(row.traceSeq); }
    else seen.set(tag, row.traceSeq);
  }
  const repeated = a => [a.prompted, a.resolved, a.entered, a.returned, a.observedAt].some(seq => ambiguous.has(seq));

  // Only read the companion of the actual, completed provider attempt. A
  // private output-only recording does not imply permission to inspect inputs.
  function input(q) {
    const seq = q?.delivery?.terminal;
    if (inputs.has(seq)) return inputs.get(seq);
    inputs.set(seq, null);
    const row = attempts.get(seq), end = events.get(seq);
    const items = row?.saved?.inputs;
    if (row?.purpose !== 'answer' || row.partial || row.saved?.state !== 'ended'
      || end?.kind !== 'provider.finished' || !end.fields.validTerminal || end.fields.finish === 'length'
      || !Array.isArray(items) || items.length !== 1) return null;
    const item = items[0], wire = events.get(item?.seq);
    if (!wire || !['sdk', 'forwarded'].includes(item?.source) || typeof item.body !== 'string'
      || !(q.seq < item.seq && item.seq < seq) || wire.kind !== (item.source === 'sdk' ? 'transport.dispatched' : 'transport.forwarded')
      || !wire.attemptId || wire.attemptId !== end.attemptId || !wire.dispatchId || wire.dispatchId !== end.dispatchId
      || wire.fields.format !== 'chat_completions' || !Array.isArray(wire.fields.messages)) return null;
    if (item.body.length > 2 * 1024 * 1024) return cap();
    const size = bytes(item.body);
    if (size > 2 * 1024 * 1024 || (remaining -= size) < 0) return cap();
    if (wire.fields.bytes !== size) return null;
    let messages;
    try { messages = JSON.parse(item.body)?.messages; } catch { return null; }
    if (!Array.isArray(messages) || !messages.length || messages.length !== wire.fields.messages.length) return null;
    const value = { seq: item.seq, boundary: item.source, messages, manifest: wire.fields.messages };
    inputs.set(seq, value);
    return value;
  }

  // JSON.parse accepts duplicate members. Counting separators outside strings
  // is sufficient for this exact schema (two string-valued properties).
  function parse(raw) {
    if (typeof raw !== 'string') return null;
    if (raw.length > 1024 * 1024) return cap();
    const size = bytes(raw);
    if (size > 1024 * 1024 || (remaining -= size) < 0) return cap();
    let obj;
    try { obj = JSON.parse(raw); } catch { return null; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Object.keys(obj).length !== 2
      || typeof obj.path !== 'string' || typeof obj.content !== 'string') return null;
    let quoted = false, members = 0;
    for (let i = 0; i < raw.length; i++) {
      if (quoted && raw[i] === '\\') i++;
      else if (raw[i] === '"') quoted = !quoted;
      else if (!quoted && raw[i] === ':') members++;
    }
    const path = obj.path.replaceAll('\\', '/');
    if (members !== 2 || !path || path.length > 1024 || /^[A-Za-z]:/.test(path) || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(path)
      || path.split('/').some(s => !s || s === '.' || s === '..') || /[\x00\ud800-\udfff]/u.test(obj.content)) return null;
    return { path, content: obj.content, encoded: JSON.stringify(obj), size };
  }

  function authorized(a, start) {
    const permission = one(a.decisions, x => x.stage === 'permission');
    const prepare = one(a.decisions, x => x.stage === 'prepare');
    if (!permission || prepare?.outcome !== 'ready' || prepare.version !== a.prepared
      || !(a.seq < permission.seq && permission.seq < prepare.seq && prepare.seq < a.entered)
      || a.decisions.some(d => d.changed || d.outcome === 'deny' || d.outcome === 'block'
        || d.stage === 'approval' && d.outcome !== 'approved')) return false;
    if (permission.outcome === 'allow') return !a.prompted && !a.resolved && !a.approval && !start.approval;
    const ask = events.get(a.prompted), answer = events.get(a.resolved);
    return permission.outcome === 'ask' && a.approval === 'approved' && id(start.approval)
      && prepare.seq < a.prompted && a.prompted < a.resolved && a.resolved < a.entered
      && ask?.runId === a.run && answer?.runId === a.run && ask.fields.call === a.call
      && ask.fields.approval === start.approval && answer.fields.approval === start.approval
      && ask.fields.input?.version === a.effective && answer.fields.decision === 'approved';
  }

  // When the next receipt carries this proposal too, check the complete
  // string against that separate copy. A missing echo proves nothing.
  function conflictsWithEcho(a, raw) {
    if (!a.nextReceiptQ) return false;
    const q = report.requests[a.nextReceiptQ - 1], sent = input(q);
    if (!sent) return false;
    const hit = one(q.inputs, m => m.kind === 'journal_position' && m.source === a.seq && m.role === 'assistant');
    if (!hit) return false;
    const field = sent.manifest[hit.position], value = sent.messages[hit.position];
    const call = one(field?.calls, c => c.call === a.call);
    if (!call || call.arguments?.version !== a.proposedVersion) return false;
    const actual = value?.tool_calls?.[field.calls.indexOf(call)]?.function;
    return actual?.name !== 'write_file' || actual.arguments !== raw;
  }
  function revision(a) {
    if (repeated(a) || a.originState !== 'answer_matched' || a.changes.length !== 1 || a.execution !== 'returned'
      || a.error !== false || !id(a.call) || !id(a.pathId) || a.pathSource !== 'executor'
      || !id(a.effective) || a.effective !== a.prepared || !id(a.intendedFile)) return null;
    const q = report.requests[a.originQ - 1], change = a.changes[0];
    if (q?.delivery?.assistant !== a.seq || q.q !== a.originQ || !input(q)) return null;
    const seq = q.delivery.terminal;
    const end = events.get(seq).fields;
    const tool = one(end.slots, t => t.call === a.call);
    const proposal = one(end.output?.calls, t => t.call === a.call);
    if (end.slotsTruncated !== false || tool?.tool !== 'write_file' || tool.offered !== true
      || !Number.isSafeInteger(tool.index) || tool.index < 0 || !one(end.slots, t => t.index === tool.index)
      || proposal?.tool !== 'write_file' || !id(a.proposedVersion) || proposal.arguments?.version !== a.proposedVersion) return null;
    const source = one(attempts.get(seq).saved.tools, t => t.index === tool.index);
    const raw = source?.arguments;
    if (source?.name !== 'write_file' || typeof raw !== 'string' || raw.length !== tool.argumentChars
      || raw.length !== proposal.arguments.chars) return null;
    const parsed = parse(raw), start = events.get(a.entered)?.fields, effect = events.get(change.seq)?.fields;
    const before = one(a.capture, m => m.stage === 'before');
    const original = one(events.get(before?.seq)?.fields.targets, t => t.path?.version === a.pathId);
    if (!parsed || !start || !effect || !original || original.version !== change.before
      || !(a.entered < before.seq && before.seq < change.seq) || !authorized(a, start) || !change.match || change.exists !== true
      || change.source !== 'direct' || a.pathId !== change.pathId || change.after !== a.intendedFile
      || !(a.seq < a.entered && a.entered < change.seq && change.seq < a.returned && a.returned < a.observedAt)
      || change.bytes !== bytes(parsed.content) || start.proposedBytes !== change.bytes
      || start.path?.chars !== parsed.path.length || start.path.bytes !== bytes(parsed.path)
      || start.prepared?.chars !== parsed.encoded.length || start.prepared.bytes !== bytes(parsed.encoded)
      || proposal.arguments.bytes !== parsed.size || effect.observed?.chars !== parsed.content.length
      || conflictsWithEcho(a, raw)) return null;
    const version = { q: q.q, seq, slot: tool.index + 1, effect: change.seq, receipt: a.observedAt, bytes: change.bytes,
      readback: null, input: null, boundary: null };
    return { path: parsed.path, content: parsed.content, version, a };
  }

  // A matching file digest, a complete file read and the delivery of its
  // full text are three separate claims. Do not accept a substring match.
  function checkReads(entry, item, byReturn) {
    const { version, path, content } = item;
    for (const read of entry.readbacks) {
      if (read.afterRestore) continue;
      if (read.same === false) return false;
      if (!read.same || read.coverage !== 'whole' || read.returned <= version.receipt) continue;
      const action = byReturn.get(read.returned);
      if (!action || repeated(action) || action.read?.version !== entry.after || action.read.pathId !== item.a.pathId
        || action.read.bytes !== version.bytes || action.read.returnedChars !== content.length) return false;
      version.readback ??= read.returned;
      if (!read.receiptPreserved || !read.nextInput) continue;
      const q = report.requests[read.nextInput - 1], sent = input(q);
      if (!sent || sent.seq <= read.receipt) continue;
      const hit = one(q.inputs, m => m.kind === 'journal_position' && m.source === read.receipt && m.role === 'tool');
      if (!hit) continue;
      const field = sent.manifest[hit.position], value = sent.messages[hit.position];
      if (field?.role !== 'tool' || value?.role !== 'tool' || field.call !== action.call || field.content?.version !== action.content) continue;
      const returned = events.get(read.returned)?.fields;
      if (wholeReadBody(path, value.content, action.read, returned?.read) !== content
        || field.content.chars !== value.content.length || field.content.bytes !== bytes(value.content)
        || returned.rawResult?.chars !== field.content.chars || returned.rawResult.bytes !== field.content.bytes) return false;
      if (!version.input) Object.assign(version, { readback: read.returned, input: sent.seq, boundary: sent.boundary });
    }
    return true;
  }

  // Count the whole lines containing each identifier, independent of their
  // order. A different line is a review lead, never a semantic judgement.
  function index(text) {
    const words = /(?<![A-Za-z0-9_-])(?:[A-Z]{2,8}(?:-[A-Z]{0,4})?\d{1,8}|[A-Z]\d{3,8})(?![A-Za-z0-9_-])/g;
    const codes = new Map();
    let hits = 0;
    for (const line of text.split(/\r?\n/)) {
      for (const [code] of line.matchAll(words)) {
        if (++hits > 8192) return cap();
        const lines = codes.get(code) ?? new Map();
        lines.set(line, (lines.get(line) ?? 0) + 1);
        codes.set(code, lines);
      }
    }
    return codes;
  }
  function compare(a, b) {
    if (result.pairs.length >= 64) return cap();
    const old = index(a.content), next = index(b.content);
    if (!old || !next) return;
    const pair = { path: a.path, before: a.version, after: b.version, removed: [], added: [], changed: [], limited: false };
    function add(group, code) {
      if (group.length >= 128) pair.limited = true;
      else group.push(code);
    }
    for (const [code, lines] of old) {
      const other = next.get(code);
      if (!other) add(pair.removed, code);
      else if (other.size !== lines.size || [...lines].some(([line, n]) => other.get(line) !== n)) add(pair.changed, code);
    }
    for (const code of next.keys()) if (!old.has(code)) add(pair.added, code);
    result.pairs.push(pair);
  }

  function scan() {
    if (report.actions.length > 4096 || report.captured > 131072) return cap();
    const barriers = [], writes = [];
    let last = 0;
    for (const row of current) {
      if (row.traceSeq > report.through) break;
      if (!Number.isSafeInteger(row.traceSeq) || row.traceSeq <= last) { result.gaps++; return; }
      last = row.traceSeq;
      events.set(row.traceSeq, row);
      const f = row.fields;
      if (row.kind === 'tool.executing' || row.kind === 'tool.returned') remember(row, row.kind, f.call);
      if (row.kind === 'journal.link') {
        if (f.type === 'tool.finished' || f.type === 'approval.requested') remember(row, f.type, f.call);
        if (f.type === 'approval.resolved' || f.type === 'approval.requested') remember(row, f.type + '.id', f.approval);
      }
      if (row.kind === 'tool.executing' && row.fields.tool === 'write_file') writes.push(row);
      if (row.kind === 'capture.gap' || row.kind === 'tool.effect' && ['checkpoint_error', 'uncaptured'].includes(row.fields.stage))
        barriers.push(last);
      if (barriers.length > 4096 || writes.length > 4096 || events.size > 131072) return cap();
    }
    if (events.size !== report.captured || report.gaps.some(g => ['corrupt','dropped','unavailable'].includes(g))) { result.gaps++; return; }
    let attemptsSeen = 0;
    for (const row of rows) {
      if (row.seq > report.through) break;
      if (++attemptsSeen > 8192) return cap();
      if (events.has(row.seq)) attempts.set(row.seq, attempts.has(row.seq) ? null : row);
    }
    const byReturn = new Map(), changes = new Map(), ended = new Map();
    for (const action of report.actions) {
      if (action.tool === 'read_file' && action.returned) byReturn.set(action.returned, byReturn.has(action.returned) ? null : action);
      if (action.tool !== 'write_file') continue;
      if (action.entered) ended.set(action.entered, action.returned);
      if (action.child) continue;
      if (action.disk === 'no_invocation' && !action.entered && !action.changes.length) { result.skipped++; continue; }
      const item = revision(action);
      if (result.limited) return;
      if (!item) { result.gaps++; continue; }
      const seq = item.version.effect;
      changes.set(seq, changes.has(seq) ? null : item);
    }
    for (const file of report.files) {
      let prior;
      for (const entry of file.versions) {
        const item = changes.get(entry.seq);
        const a = item?.a;
        // Always reset the predecessor when an observed change cannot be
        // attributed. Never jump over another writer to compare two names.
        if (!item || a.pathId !== file.pathId || entry.proposal !== a.seq || !entry.matchesProposal) {
          if (changes.has(entry.seq) || !entry.proposal) result.gaps++;
          prior = null;
          continue;
        }
        if (!checkReads(entry, item, byReturn)) { result.gaps++; prior = null; continue; }
        if (result.limited) return;
        result.covered++;
        if (result.effects) result.effects.push({ ...item.version });
        if (prior) {
          const lo = prior.a.entered, hi = a.observedAt;
          const overlaps = w => w.traceSeq !== prior.a.entered && w.traceSeq !== a.entered
            && (!w.fields.path?.version || w.fields.path.version === file.pathId)
            && w.traceSeq < hi && (!ended.get(w.traceSeq) || lo < ended.get(w.traceSeq));
          const between = seq => lo < seq && seq < hi;
          if (entry.continuous && prior.path === item.path && prior.a.observedAt < a.entered
            && a.initialFile === entry.before && entry.before === prior.a.intendedFile
            && !file.restores.some(between) && !barriers.some(between) && !writes.some(overlaps)) compare(prior, item);
          else result.gaps++;
        }
        if (result.limited) return;
        prior = item;
      }
    }
  }
  try { scan(); }
  catch { return { pairs: [], covered: 0, skipped: 0, gaps: 1, limited: result.limited }; }
  return result;
}
