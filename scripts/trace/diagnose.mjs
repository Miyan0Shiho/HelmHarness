/** Pure export analysis. Never import runtime state, prompts, fixtures, controls or a grader. */
const uniq = list => [...new Set(list)].sort();
const count = (rows, check) => rows.reduce((n, row) => n + Number(check(row)), 0);
const eq = (a, b) => a != null && a === b;
const key = (run, call) => JSON.stringify([run, call]);
const seq = row => row?.traceSeq ?? null;
const fields = row => row?.fields ?? {};
function group(items, identify) {
  const result = new Map();
  for (const item of items) {
    const id = identify(item);
    if (id == null) continue;
    if (!result.has(id)) result.set(id, []);
    result.get(id).push(item);
  }
  return result;
}

function evidenceReader(bundle) {
  const items = new Map(bundle.evidence.map(item => [item.version, item]));
  const dictionary = new Map();
  const invalid = new Set();
  const scopes = new Map();
  const warnings = new Set();
  for (const item of items.values()) {
    if (!item.markers) continue;
    const scope = new Map();
    for (const { label, chars, literalId } of item.markers) {
      if (dictionary.has(label) && dictionary.get(label) !== literalId) invalid.add(label);
      dictionary.set(label, literalId);
      scope.set(label, chars);
    }
    scopes.set(item.version, scope);
  }
  if (invalid.size) warnings.add('redefined_marker');
  const labels = [...dictionary.keys()].filter(label => !invalid.has(label)).sort();
  const eligible = new Set(labels);
  function inspect(value) {
    if (!value || typeof value.version !== 'string') return { hits: [], checked: null, empty: false };
    if (value.chars === 0) return { hits: [], checked: null, empty: true };
    const catalog = scopes.get(value.catalog);
    // v1 used the same dictionary key for identical text, including
    // occurrences outside a review lease. Permission belongs to this row.
    const eligible = ['positions', 'reviewed', 'truncated'].includes(value.state);
    const detail = eligible ? items.get(value.detail ?? value.version) : null;
    if (eligible && value.detail && (!detail || !eq(detail.contentVersion, value.version))) {
      warnings.add('detail_unavailable');
      return { hits: [], checked: null };
    }
    if (value.catalog && !catalog) warnings.add('catalog_unavailable');
    const hits = (detail?.tags ?? []).filter(t => {
      const valid = !invalid.has(t.label) && t.end <= value.chars
        && (!catalog || catalog.get(t.label) === t.end - t.start);
      if (!valid) warnings.add('tag_outside_scope');
      return valid;
    });
    const complete = catalog && !detail?.clipped && (value.state === 'redacted'
      || (detail && ['reviewed', 'positions'].includes(value.state)));
    const allLabels = detail?.clipped && detail.completePresence === true && value.state === 'truncated'
      && hits.length === detail.tags.length && detail.contentVersion === value.version;
    if (detail?.clipped) warnings.add(allLabels ? 'position_limit' : 'clipped_tags');
    return { hits, checked: complete ? catalog : null, membership: (complete || allLabels) ? catalog : null, empty: false };
  }
  const tags = value => uniq(inspect(value).hits.map(t => t.label));
  function scan(parts) {
    const hits = [];
    let checked = eligible, membership = eligible;
    let nonempty = false;
    for (const { content, ...source } of parts) {
      const data = inspect(content);
      if (data.empty) continue;
      nonempty = true;
      for (const tag of data.hits) hits.push({ ...tag, ...source, version: content.version });
      if (!data.membership) membership = new Set();
      else if (membership.size && data.membership.size !== dictionary.size)
        membership = new Set([...membership].filter(label => data.membership.has(label)));
      const scope = data.checked;
      if (!scope) checked = new Set();
      else if (checked.size && scope.size !== dictionary.size) checked = new Set([...checked].filter(label => scope.has(label)));
    }
    return { visible: uniq(hits.map(t => t.label)), hits, checked: nonempty ? checked : new Set(), membership: nonempty ? membership : new Set() };
  }
  return { labels, tags, inspect, scan, warnings };
}

// Deliberately limited to the reviewable text and argument channels. Binary,
// protocol-only and private reasoning fields never contribute to marker claims.
function messageParts(row) {
  const v = fields(row), parts = [];
  if (v.instructions) parts.push({ role: 'instructions', content: v.instructions });
  for (const [index, m] of (v.messages ?? []).entries()) {
    if (m.content) parts.push({ role: m.role, index, content: m.content, call: m.call });
    for (const b of m.parts ?? []) if (b.type === 'text') parts.push({ role: m.role, index, content: b.text, call: m.call });
    for (const c of m.calls ?? []) parts.push({ role: 'arguments', index, call: c.call, content: c.arguments });
  }
  return parts;
}

// Compare observable structure position by position. Identical marker sets can
// hide a replacement, reordering or different tool argument. No text reconstruction.
function structureChange(a, b) {
  const changes = [];
  if (a.role !== b.role) changes.push('role');
  if (a.call !== b.call) changes.push('call');
  if (a.content && b.content) {
    if (!eq(a.content.version, b.content.version)) changes.push('content');
  } else if (a.role === 'assistant' && a.content?.chars === 0 && b.contentKind === 'null') {
    changes.push('empty_to_null');
  } else if (a.content || b.content || a.blocks || b.blocks || a.contentKind !== b.contentKind) {
    // Older versions did not distinguish null, absent or an empty list.
    changes.push(a.role === 'assistant' && a.content?.chars === 0 && !b.contentKind && b.parts?.length === 0
      ? 'empty_encoding_unknown' : 'shape');
  } else {
    const parts = m => (m.parts ?? []).map(p => [p.type, p.version ?? p.text?.version]);
    if (JSON.stringify(parts(a)) !== JSON.stringify(parts(b))) changes.push('parts');
  }
  const calls = m => (m.calls ?? []).map(c => [c.tool, c.call, c.arguments?.version]);
  if (JSON.stringify(calls(a)) !== JSON.stringify(calls(b))) changes.push('proposals');
  if ((a.opaqueChars ?? 0) !== (b.opaqueChars ?? 0)) changes.push('opaque_length');
  return changes;
}
function projectedMessages(row) {
  const v = fields(row);
  if (!Array.isArray(v.messages)) return null;
  const include = v.nonBlankInstructions ?? (v.instructions?.chars > 0);
  return include ? [{ role: 'system', content: v.instructions }, ...v.messages] : v.messages;
}
function compareBoundary(left, right, sdk) {
  if (!left || !right) return null;
  const a = sdk ? projectedMessages(left) : left.fields.messages;
  const b = right.fields.messages;
  const before = seq(left), after = seq(right);
  if (!Array.isArray(a) || !Array.isArray(b)) return { before, after, state: 'unknown', changes: [] };
  const tools = r => (r.fields.tools ?? []).map(t => sdk ? t.tool : [t.tool, t.version]);
  const toolsMatch = !Array.isArray(left.fields.tools) || !Array.isArray(right.fields.tools)
    ? null : JSON.stringify(tools(left)) === JSON.stringify(tools(right));
  const changes = [];
  const aligns = a.length === b.length;
  if (aligns) for (let index = 0; index < a.length; index++) {
    const parts = structureChange(a[index], b[index]);
    if (parts.length) changes.push({ index, role: a[index].role, parts });
  }
  const alters = changes.some(item => item.parts.some(c => !['empty_to_null', 'empty_encoding_unknown'].includes(c)));
  const state = !aligns ? 'count_changed' : alters || toolsMatch === false ? 'changed'
    : changes.some(c => c.parts.includes('empty_encoding_unknown')) ? 'incomplete'
      : changes.length ? 'normalized' : 'same_observed';
  return { before, after, state, from: a.length, to: b.length, toolsMatch, changes };
}

function historyKey(m) {
  if (!m.content?.version || !m.role) return null;
  return JSON.stringify([m.role, m.content.version, m.call, (m.calls ?? []).map(c => [c.tool, c.call, c.arguments?.version]),
    (m.blocks ?? []).map(b => [b.type, b.version])]);
}
// A session recording can begin between two turns. Assign an absolute
// position only to the captured suffix: two independent budget observations
// must agree on the size of the missing prefix. Never use a later observation
// to repair the provenance of an earlier request.
function windowOrigins(events, after) {
  const offsets = new Map();
  if (!Number.isSafeInteger(after) || after <= 0) return offsets;
  let last = after, journal = 0, count = 0, missing = null, anchor;
  const trace = events[0]?.traceId;
  for (const e of events) {
    if (!trace || e.traceId !== trace || e.traceSeq !== ++last || e.kind === 'capture.gap') break;
    if (e.kind === 'journal.link') {
      if (!Number.isSafeInteger(e.journalSeq) || e.journalSeq <= journal) break;
      journal = e.journalSeq;
      if (['message.user', 'message.assistant', 'tool.finished'].includes(e.fields.type)) count++;
    }
    if (e.kind !== 'context.budget' || e.purpose !== 'answer') continue;
    const { historyRange: range, historyCandidates: n } = e.fields;
    if (!Number.isSafeInteger(n) || n <= count || !Array.isArray(range)
      || range[1] !== n || !Number.isSafeInteger(range[0]) || range[0] < 0 || range[0] > n) break;
    if (missing === null) {
      missing = n - count;
      anchor = { run: e.runId, step: e.step, count };
    } else if (n - count !== missing) break;
    else if (count > anchor.count && (anchor.run !== e.runId || anchor.step !== e.step)) offsets.set(e, missing);
  }
  return offsets;
}
// A full journal or verified suffix supplies the position. A unique version
// alone is only a candidate. No hidden message is recovered from its text.
function inputSources(row, index) {
  const v = fields(row);
  const msgs = projectedMessages(row);
  if (!msgs) return [];
  const answer = row.purpose === 'answer';
  const sameStep = e => e.traceSeq < row.traceSeq && e.runId === row.runId && e.step === row.step;
  const b = answer ? index.budgets.findLast(sameStep) : null;
  const budget = fields(b);
  const start = budget.historyRange?.[0];
  const historyCount = budget.historyCandidates;
  const historyOffset = index.offsets.get(b) ?? 0;
  const at = n => index.history[n - historyOffset];
  const windowInfo = historyOffset ? { historyOffset } : {};
  const instructions = index.instructions.findLast(sameStep);
  const hookTail = fields(instructions).hookTail ?? [];
  const readGuide = budget.readProgress?.action === 'guide' && budget.readProgress.guide;
  const evidence = budget.readEvidence;
  const guides = [[readGuide, 'read_progress_guide'], [evidence?.guide, 'source_guide'],
    [budget.writeReceipts?.state === 'included' && budget.writeReceipts.guide, 'write_receipt_guide'],
    [budget.reportGuide && budget.readHistory?.state === 'included' && budget.readHistory.guide, 'read_history_guide'],
    [budget.reportGuide && budget.closingReminder?.state === 'included' && budget.closingReminder.guide,
      'closing_reminder']].filter(([id]) => id);
  const anchor = evidence?.state === 'lines' && evidence.anchor;
  // A projected receipt with attached source excerpts has its own version.
  // Preserve its source without calling it an exact journal message.
  const supplemented = (slot, s, m) => !!(anchor && anchor.position === slot && evidence.items?.length
    && s?.fields.type === 'tool.finished' && s.fields.error === false && s.fields.role === 'tool'
    && m?.role === 'tool' && eq(m.call, s.fields.call) && !m.error
    && eq(m.content?.version, anchor.projected) && eq(s.fields.content?.version, anchor.base)
    && s.fields.content?.chars === anchor.start && m.content?.chars === anchor.end && anchor.end > anchor.start
    && s.traceSeq < b.traceSeq && s.runId === row.runId);
  const agrees = (slot, s, m) => !!historyKey(m) && (historyKey(s.fields) === historyKey(m) || supplemented(slot, s, m));
  const prefix = msgs.length - v.messages.length;
  const historySize = historyCount - start;
  const summarySlot = budget.checkpoint && budget.summary?.chars ? 1 : 0;
  const carry = budget.activeRequest;
  const positions = carry?.state === 'carried' && Array.isArray(carry.positions) ? carry.positions : [];
  const extra = positions.length ? positions.length + 1 : budget.reportGuide ? 1 : 0;
  const read = budget.recentReads;
  // Re-exposed tool exchanges are ordinary journal positions, but precede
  // this checkpoint. Validate the entire group before assigning even one slot.
  const batch = read?.state === 'carried' ? read.end - read.start : 0;
  const matches = () => {
    if (budget.stage !== 'after' || !positions.length || start !== historyCount || read.end !== start
      || !Number.isSafeInteger(read.start) || read.start <= positions.at(-1)
      || batch < 2 || batch > 33 || !summarySlot) return false;
    const calls = new Set();
    for (let i = 0; i < batch; i++) {
      const s = at(read.start + i), observed = msgs[prefix + summarySlot + extra + i];
      if (!observed || s?.runId !== row.runId || !(s.traceSeq < b.traceSeq)
        || !agrees(read.start + i, s, observed)) return false;
      if (!i) {
        if (s.fields.type !== 'message.assistant' || s.fields.calls?.length !== batch - 1) return false;
        for (const c of s.fields.calls) {
          if (c.tool !== 'read_file' || !c.call || calls.has(c.call)) return false;
          calls.add(c.call);
        }
      } else if (s.fields.type !== 'tool.finished' || s.fields.error !== false || !calls.delete(s.fields.call)) return false;
    }
    return !calls.size;
  };
  const aligned = () => {
    if (!historyOffset) return true;
    // Compare the complete intersection with the uncompressed tail. Never
    // fill an unrecorded prefix from the model's copy of the messages.
    if (!Number.isSafeInteger(historySize) || historySize < 0 || historySize > msgs.length) return false;
    for (let i = Math.max(start,historyOffset); i < historyCount; i++) {
      const s = at(i), m = msgs[prefix + summarySlot + extra + batch + i - start];
      if (!s || !(s.traceSeq < b.traceSeq) || !m || !agrees(i, s, m)) return false;
    }
    return true;
  };
  const projected = budget.countProjected === v.messages.length && aligned() &&
    (read?.state !== 'carried' || matches()) &&
    positions.every((p,i) => Number.isSafeInteger(p) && p >= carry.start && p < start && (!i || p > positions[i-1])) &&
    prefix + summarySlot + extra + batch + historySize + hookTail.length + guides.length === msgs.length;
  const exists = (s, m) => s && eq(s.version, m.content?.version);
  return msgs.map((m, position) => {
    const item = { position, role: m.role, version: m.content?.version, call: m.call };
    const point = (kind, entry, extra = {}) => ({ ...item, kind, source: seq(entry), journal: entry?.journalSeq ?? null, ...extra });
    const offset = position - prefix;
    if (offset < 0) return exists(fields(instructions).rendered, m)
      ? point('instruction_render', instructions) : point('request_instructions', row);
    if (row.purpose === 'summary') {
      const segment = index.segments.get(row.modelCallId);
      return segment && segment.traceSeq < row.traceSeq ? point('summary_segment', segment) : point('unknown');
    }
    if (!answer) return point('unknown');
    if (projected && offset === 0 && summarySlot && m.role === 'system') {
      const installation = index.checkpoints.get(budget.checkpoint);
      const envelope = installation && index.envelopes.get(installation.compactionId);
      if (installation && installation.traceSeq < row.traceSeq && envelope && envelope.traceSeq < row.traceSeq
        && exists(envelope.fields.envelope, m) && eq(installation.fields.summary?.version, budget.summary.version))
        return point('summary_envelope', installation, { envelope: seq(envelope), budget: seq(b) });
      return point('summary_slot', b);
    }
    const inBlock = offset - summarySlot;
    if (projected && extra && inBlock >= 0 && inBlock < extra) {
      if (inBlock === 0 && budget.reportGuide)
        return m.role === 'system' && eq(budget.reportGuide, m.content?.version) &&
          (!positions.length || eq(carry.guide, budget.reportGuide))
          ? point('final_report_guide', b) : point('unknown');
      if (inBlock === 0) return m.role === 'system' && eq(carry?.guide, m.content?.version)
        ? point('continuation_guide', b) : point('unknown');
      const slot = positions[inBlock - 1], original = at(slot);
      if (original?.runId === row.runId && original?.fields.type === 'message.user'
        && original.traceSeq < b.traceSeq && at(historyCount - 1)?.traceSeq < row.traceSeq
        && !(at(historyCount)?.traceSeq < row.traceSeq) && m.role === 'user'
        && historyKey(m) && historyKey(m) === historyKey(original.fields)) {
        return point('current_user', original, { history: slot, budget: seq(b), ...windowInfo });
      }
      return point('unknown');
    }
    const relative = inBlock - extra - batch;
    if (projected && relative >= -batch && relative < historySize && !(at(historyCount)?.traceSeq < row.traceSeq)
        && supplemented(start + relative, at(start + relative), m)) {
      return point('supplemented_read', at(start + relative), { history: start + relative,
        budget: seq(b), base: anchor.base, extra: [anchor.start, anchor.end], recentRead: relative < 0, ...windowInfo });
    }
    if (projected && relative < 0 && relative >= -batch && !(at(historyCount)?.traceSeq < row.traceSeq)) {
      const slot = start + relative;
      return point('journal_position', at(slot), { history: slot, budget: seq(b), recentRead: true, ...windowInfo });
    }
    if (projected && relative >= historySize) {
      const note = guides[relative - historySize];
      if (note) return m.role === 'system' && eq(note[0], m.content?.version) ? point(note[1], b) : point('unknown');
      return exists(hookTail[relative - historySize - guides.length], m) ? point('hook_tail', instructions) : point('unknown');
    }
    const key = historyKey(m);
    const candidates = index.byVersion.get(key) ?? [];
    if (projected && relative >= 0 && relative < historySize &&
        at(historyCount - 1)?.traceSeq < row.traceSeq && !(at(historyCount)?.traceSeq < row.traceSeq)) {
      const slot = start + relative;
      if (slot < historyOffset) return point('outside_recording', undefined, { history: slot, historyOffset });
      const expected = at(slot);
      if (key && expected && historyKey(expected.fields) === key)
        return point('journal_position', expected, { history: slot, budget: seq(b), ...windowInfo });
    }
    const prior = candidates.filter(c => c.traceSeq < row.traceSeq);
    return prior.length === 1 ? point('unique_version', prior[0])
      : point(prior.length ? 'ambiguous' : 'unknown', undefined, { candidates: prior.length });
  });
}
// Compare user-role entries at the first answer after each installed automatic cut.
// A missing original role does not say whether the summary preserved its meaning.
function resumedUsers(events, requests, summaries) {
  const history = events.filter(r => r.kind === 'journal.link' &&
    ['message.user', 'message.assistant', 'tool.finished'].includes(r.fields.type));
  const records = new Map(events.map(e => [e.traceSeq, e]));
  const rows = [];
  for (const s of summaries) {
    if (!s.run || s.trigger !== 'auto_budget' || !s.replaced || !s.terminal) continue;
    const q = requests.find(r => r.seq > s.terminal && r.purpose === 'answer' && r.run === s.run);
    if (!q || !['sdk', 'forwarded'].includes(q.origin)) continue;
    const budget = events.find(e => e.kind === 'context.budget' && e.runId === s.run && e.fields.stage === 'after'
      && e.step === q.step && e.traceSeq > s.terminal && e.traceSeq < q.seq);
    const wire = records.get(q.wire);
    const v = budget?.fields, list = wire?.fields?.messages;
    if (!v || !Number.isSafeInteger(v.historyCandidates) || !Array.isArray(v.historyRange)
      || v.historyRange[0] !== s.retained?.[0] || v.historyRange[1] !== v.historyCandidates
      || !(history[v.historyCandidates - 1]?.traceSeq < q.seq) || history[v.historyCandidates]?.traceSeq < q.seq
      || wire?.fields?.format !== 'chat_completions' || !Array.isArray(list) || !list.length
      || !list.every(m => typeof m?.role === 'string') || wire.fields.manifestOmitted) continue;
    const users = history.slice(0,v.historyRange[0]).filter(m => m.runId === s.run && m.fields.type === 'message.user');
    if (!users.length) continue;
    const targets = list.filter(m => m.role === 'user');
    // A matching version with no index could be a different copy of the same text.
    const missing = !targets.length;
    const exact = !missing && users.every(m => {
      const item = q.inputs.find(i => i.kind === 'current_user' && i.source === m.traceSeq);
      const w = list[item?.position];
      return item && w?.role === 'user' && eq(w.content?.version, m.fields.content?.version);
    });
    const state = missing ? 'no_user_role' : exact ? 'matched' : 'unverified';
    rows.push({ run: s.run, summary: s.terminal, requests: s.requests, budget: budget.traceSeq,
      stage: v.activeRequest?.state ?? 'legacy', tokens: v.activeRequest?.tokens ?? null,
      source: users.map(m => m.traceSeq), q: q.q, request: q.seq, seq: q.wire, boundary: q.origin,
      state, users: targets.length });
  }
  return rows;
}
// A memory item identifies the rendered aggregate, not a particular note. Compare
// consecutive observed answer inputs. A changed aggregate says nothing about why
// it changed, nor whether the retained opaque fields contain the previous value.
function memoryShifts(events, requests) {
  const bySeq = new Map(events.map(e => [seq(e), e]));
  function selected(q) {
    const head = q.inputs[0];
    const source = bySeq.get(head?.source);
    if (head?.kind !== 'instruction_render' || source?.kind !== 'context.sources') return null;
    const parts = (source.fields.sources ?? []).filter(s => s.kind === 'memory');
    const part = parts[0];
    if (parts.length !== 1 || !part.memory || !['included', 'absent', 'disabled'].includes(part.selection)) return null;
    const included = part.selection === 'included';
    if (included && !part.text?.version) return null;
    return { q: q.q, source: head.source, version: included ? part.text.version : null,
      selection: part.selection, notes: part.memory.selectedNotes, summary: part.memory.summarySelected };
  }
  const shifts = [];
  let previous;
  for (const q of requests) {
    if (q.purpose !== 'answer') continue;
    const before = previous;
    previous = selected(q);
    if (!before || !previous || before.version === previous.version) continue;
    const point = ({ q, source, selection, notes, summary }) => ({ q, source, selection, notes, summary });
    const from = point(before), to = point(previous);
    const request = bySeq.get(q.seq);
    const wire = bySeq.get(q.wire);
    const sent = ['sdk', 'forwarded'].includes(q.origin) && wire?.fields.format === 'chat_completions'
      && eq(wire.modelCallId, request?.modelCallId) && wire.traceSeq > q.seq ? wire.fields.messages : null;
    const projected = projectedMessages(request);
    const aligned = Array.isArray(sent) && projected?.length === sent.length && sent[0]?.role === 'system';
    const retained = [];
    if (aligned) for (const m of q.inputs) {
      if (m.kind !== 'journal_position' || m.role !== 'assistant' || !(m.source < to.source)) continue;
      const old = bySeq.get(m.source);
      const next = sent[m.position];
      if (!Number.isSafeInteger(next?.opaqueChars) || next.opaqueChars <= 0
        || old?.fields.type !== 'message.assistant' || old.fields.opaqueChars !== next.opaqueChars
        || structureChange(projected[m.position], next).some(k => k !== 'empty_to_null')) continue;
      retained.push({ source: m.source, position: m.position, opaque: next.opaqueChars });
    }
    shifts.push({ from, to, request: q.seq, wire: aligned ? q.wire : null, boundary: q.origin,
      sameInstruction: aligned ? eq(q.inputs[0].version, sent[0].content?.version) : null, retained });
  }
  return shifts;
}
// Only compare declared names in a verified host render. No user text, skill
// text or recalled content is inspected. The provider's wire is a separate boundary.
function hostGuidance(row, inputs, sources) {
  const first = inputs[0], tools = row.fields.tools;
  if (row.purpose !== 'answer' || first?.kind !== 'instruction_render' || !Array.isArray(tools)) return;
  const v = sources.get(first.source)?.fields.toolGuidance;
  if (!v || !Array.isArray(v.parts) || !v.parts.length || v.available !== tools.length) return;
  const offered = new Set(tools.map(t => t?.tool));
  if (offered.size !== tools.length || !tools.every(t => typeof t?.tool === 'string')) return;
  const parts = [];
  for (const p of v.parts) {
    if (!p || typeof p.kind !== 'string' || !Array.isArray(p.named) || !Array.isArray(p.missing)
      || !p.named.every(t => typeof t === 'string' && t.length > 0)) return;
    const missing = p.named.filter(t => !offered.has(t));
    if (missing.length !== p.missing.length || missing.some((t,i) => p.missing[i] !== t)) return;
    parts.push({kind: p.kind, named: p.named, missing});
  }
  return { source: first.source, available: offered.size, parts,
    missing: uniq(parts.flatMap(p => p.missing)) };
}

function originIndex(events) {
  const history = events.filter(r => r.kind === 'journal.link'
    && ['message.user', 'message.assistant', 'tool.finished'].includes(r.fields.type));
  const stage = type => events.filter(e => e.kind === 'context.segment' && e.fields.stage === type);
  return {
    history, byVersion: group(history, r => historyKey(r.fields)),
    budgets: events.filter(e => e.kind === 'context.budget'),
    instructions: events.filter(e => e.kind === 'context.sources'),
    sourceBySeq: new Map(events.filter(e => e.kind === 'context.sources').map(e => [seq(e), e])),
    segments: new Map(stage('segment').map(e => [e.modelCallId, e])),
    envelopes: new Map(stage('shrink_check').map(e => [e.compactionId, e])),
    checkpoints: new Map(events.filter(e => e.kind === 'journal.link' && e.fields.type === 'compaction.completed')
      .map(e => [e.fields.checkpoint, e])),
  };
}

// Only restore boundaries explicitly attested by the recorder. A missing
// manifest supplies no evidence about the input, its tags or its size.
function boundaryRows(events) {
  return events.map(row => row.kind === 'capture.gap'
    && ['model.requested', 'provider.attempted', 'transport.dispatched'].includes(row.fields.lostKind)
    ? { ...row, kind: row.fields.lostKind, fields: { manifestOmitted: true } } : row);
}

// One complete evaluation refusal, not merely a wrapper error or the last
// dispatch of a partially transmitted attempt. Only the original events count,
// never a boundary inferred from capture.gap. Also embedded in the offline page.
export function confirmedLocalStops(events, through = Infinity) {
  const stops = new Map();
  if (!events.some(e => e.traceSeq <= through && e.kind === 'provider.finished'
    && e.fields.usageState === 'notDispatched' && e.fields.issue === 'guard_blocked')) return stops;
  const calls = new Map(), attempts = new Map(), sends = new Map();
  const add = (index, id) => { if (id) index.set(id, (index.get(id) ?? 0) + 1); };
  for (const e of events) {
    if (e.traceSeq > through) continue;
    if (e.kind === 'model.requested' || e.kind.startsWith('provider.') || e.kind.startsWith('transport.')
      || e.kind === 'usage.observed' || e.kind === 'capture.gap'
      || e.kind === 'journal.link' && e.fields.type === 'message.assistant') {
      add(calls, e.modelCallId);
      add(attempts, e.attemptId);
      add(sends, e.dispatchId);
    }
  }
  const reasons = ['request_limit', 'body_limit', 'private_input', 'unexpected_endpoint', 'unexpected_tool',
    'invalid_shape', 'accounting_error', 'study_policy', 'fixture_input'];
  const kinds = ['model.requested', 'provider.attempted', 'transport.dispatched', 'transport.blocked', 'provider.finished'];
  for (let i = 4; i < events.length; i++) {
    const end = events[i], v = end.fields;
    if (end.traceSeq > through || end.kind !== 'provider.finished' || v.issue !== 'guard_blocked'
      || v.usageState !== 'notDispatched' || v.dispatches !== 1 || v.blocks !== 1 || v.lastBlocked !== true
      || v.validTerminal !== false || v.finish !== null || v.output !== null || v.status !== null
      || [v.headersMs, v.firstFrameMs, v.lastFrameMs, v.firstContentMs, v.firstToolMs, v.firstOpaqueMs].some(n => n !== null)
      || v.reports !== 0 || v.usage !== null || v.frames !== 0 || v.contentChars !== 0 || v.opaqueChars !== 0
      || v.slotsTruncated !== false || !Array.isArray(v.slots) || v.slots.length
      || !['answer', 'summary'].includes(end.purpose)
      || ![end.traceId, end.processInstanceId, end.modelCallId, end.attemptId, end.dispatchId].every(id => typeof id === 'string' && id)
      || calls.get(end.modelCallId) !== 5 || attempts.get(end.attemptId) !== 4 || sends.get(end.dispatchId) !== 3) continue;
    // The wrapper reports five consecutive boundaries for an early stop.
    // Sequence numbers can skip across sessions, but order cannot change.
    // A missing observation, retry, response, or conflicting ID leaves it unverified.
    const rows = events.slice(i - 4, i + 1);
    if (!rows.every((e, n) => e.kind === kinds[n] && Number.isSafeInteger(e.traceSeq) && e.traceSeq > (rows[n - 1]?.traceSeq ?? 0)
      && e.traceId === end.traceId && e.processInstanceId === end.processInstanceId
      && e.runId === end.runId && e.step === end.step && e.purpose === end.purpose && e.compactionId === end.compactionId
      && e.modelCallId === end.modelCallId && e.attemptId === (n ? end.attemptId : null)
      && e.dispatchId === (n >= 2 ? end.dispatchId : null))) continue;
    const [request, attempt, wire, block] = rows;
    if (attempt.fields.attemptIndex !== 0 || attempt.fields.retryOfIndex !== null
      || wire.fields.dispatchIndex !== 0 || wire.fields.retryOf !== null || !v.route || wire.fields.route !== v.route
      || !reasons.includes(block.fields.reason)) continue;
    stops.set(end.traceSeq, { request: request.traceSeq, attempt: attempt.traceSeq, wire: wire.traceSeq,
      stop: block.traceSeq, end: end.traceSeq, reason: block.fields.reason });
  }
  return stops;
}

function attemptDetails(entries, start, row, projected, reader) {
  const end = entries.find(e => e.kind === 'provider.finished');
  const v = fields(end);
  const reported = entries.filter(e => e.kind === 'usage.observed');
  const progress = entries.filter(e => e.kind === 'provider.progress');
  const snapshot = entries.findLast(e => e.kind === 'provider.progress' || e.kind === 'usage.observed' && e.fields.snapshot);
  const sample = end ? v : snapshot?.fields.snapshot ?? fields(snapshot);
  const dispatches = entries.filter(x => x.kind === 'transport.dispatched').map(d => {
    const response = entries.find(e => eq(e.dispatchId, d.dispatchId) && e.kind === 'transport.headers');
    const effective = entries.find(e => eq(e.dispatchId, d.dispatchId) && e.kind === 'transport.forwarded');
    const refusal = entries.find(e => eq(e.dispatchId, d.dispatchId) && e.kind === 'transport.blocked');
    const rejected = refusal && !effective && !response;
    const failures = entries.filter(e => e.kind === 'transport.failure' && eq(e.dispatchId, d.dispatchId));
    const [failed] = failures;
    const failure = failures.length === 1 && !refusal && !response && d.dispatchId && !d.fields.manifestOmitted
      && eq(failed.modelCallId,d.modelCallId) && eq(failed.attemptId,d.attemptId)
      && failed.processInstanceId === d.processInstanceId && failed.fields.remoteAccepted === null
      && entries.filter(e => e.kind === 'transport.dispatched' && e.dispatchId === d.dispatchId).length === 1
      && seq(d) < seq(failed) && (!end || seq(failed) < seq(end))
      && (!effective || (seq(d) < seq(effective) && seq(effective) < seq(failed)))
      ? { seq: seq(failed), kind: !Object.hasOwn(failed.fields,'failureKind') ? null
        : ['dns','reset','refused','timeout','tls','cancelled','unknown'].includes(failed.fields.failureKind)
          ? failed.fields.failureKind : 'unknown', remoteAccepted: null } : null;
    const payload = (effective ?? d).fields;
    const observed = reader.scan(messageParts(effective ?? d));
    return { seq: seq(d), id: d.dispatchId, header: seq(response), status: fields(response).status ?? null,
      sdkBytes: d.fields.bytes ?? null, forwarded: seq(effective),
      ...(failure ? { failure } : {}),
      blocked: seq(refusal), reason: fields(refusal).reason ?? null, checkedBytes: fields(refusal).bytes ?? null,
      bytes: rejected ? null : payload.bytes ?? null, route: rejected ? 'blocked' : payload.route ?? null, retryOf: d.fields.retryOf,
      effort: payload.effort, maxOutput: payload.maxOutputTokens, visible: rejected ? [] : observed.visible,
      transform: effective?.fields.transform ?? null,
      encoding: compareBoundary(row, d, true), forwarding: compareBoundary(d, effective, false),
      model: payload.model, matchedMarkers: projected && !rejected && payload.format === 'chat_completions'
        ? JSON.stringify(observed.visible) === JSON.stringify(projected.visible) : null };
  });
  // Attribute usage to the terminal dispatch only. A resend can have a different
  // route. A lost or ambiguous boundary cannot be promoted to a paid request.
  const last = dispatches.at(-1);
  const unique = last && eq(last.id, end?.dispatchId) && !last.blocked && last.seq < seq(end)
    && dispatches.filter(d => d.id === last.id).length === 1
    && entries.filter(e => e.kind === 'transport.forwarded' && eq(e.dispatchId, last.id)).length <= 1;
  const source = !unique ? 'unattributed' : last.forwarded != null && last.forwarded < seq(end)
    && ['replay', 'guarded'].includes(last.route) ? last.route
    : !last.forwarded && last.route === 'official' ? 'official' : 'unattributed';
  return { seq: seq(start), end: seq(end), id: entries[0].attemptId, dispatches, source,
    retryOfIndex: fields(start).retryOfIndex, reports: reported.map(e => seq(e)),
    progress: progress.map(p => ({ seq: seq(p), stage: p.fields.stage, ms: p.fields.elapsedMs, frames: p.fields.frames })),
    lastObservation: seq(end ?? snapshot), observedFinish: reported.find(p => p.fields.observedFinish)?.fields.observedFinish ?? null,
    issue: v.issue ?? null, finish: v.finish ?? null, terminal: v.validTerminal ?? null, state: v.usageState ?? 'pending',
    tokens: v.usage?.totalTokens ?? (!end && !reported.some(x => x.fields.conflicting)
      ? reported.at(-1)?.fields.usage?.totalTokens ?? null : null),
    usage: v.usage ?? null, slots: sample.slots, slotsTruncated: sample.slotsTruncated ?? null,
    price: v.price ?? null, durationMs: v.elapsedMs ?? null, error: v.errorCode ?? null,
    stream: { frames: sample.frames, headersMs: sample.headersMs, firstFrameMs: sample.firstFrameMs,
      lastFrameMs: sample.lastFrameMs, firstContentMs: sample.firstContentMs, firstOpaqueMs: sample.firstOpaqueMs,
      firstToolMs: sample.firstToolMs, contentChars: sample.contentChars, opaqueChars: sample.opaqueChars },
    output: reader.tags(v.output?.content), outputVersion: v.output?.content?.version };
}

// Correlate by invocation first, then verify the actual persisted answer.
// Step proximity or a shared tool name is insufficient to identify a proposal.
function answerReceipt(row, entries) {
  if (row.purpose !== 'answer') return null;
  const ends = entries.filter(e => e.kind === 'provider.finished' && e.fields.validTerminal);
  const commits = entries.filter(e => e.kind === 'journal.link' && e.fields.type === 'message.assistant');
  const terminal = ends.length === 1 ? ends[0] : null;
  const durable = commits.length === 1 ? commits[0] : null;
  const result = { terminal: seq(terminal), assistant: seq(durable), journal: durable?.journalSeq ?? null };
  if (ends.length > 1 || commits.length > 1) return { ...result, state: 'ambiguous' };
  if (!terminal) return { ...result, state: durable ? 'unconfirmed_answer' : 'no_valid_end' };
  if (!durable) return { ...result, state: 'no_journal_answer' };
  const output = terminal.fields.output;
  const comparable = x => x?.content?.version && Array.isArray(x.calls) && x.calls.every(c =>
    c.tool && c.call && c.arguments?.version);
  if (!comparable(output) || !comparable(durable.fields)) return { ...result, state: 'unknown' };
  const changes = [];
  if (seq(terminal) <= seq(row) || seq(durable) <= seq(terminal)) changes.push('order');
  if (!eq(row.runId, durable.runId) || row.runId !== terminal.runId || row.step !== durable.step || row.step !== terminal.step)
    changes.push('scope');
  if (output.content.version !== durable.fields.content.version) changes.push('content');
  if (terminal.fields.finish !== durable.fields.finish) changes.push('finish');
  const signature = v => JSON.stringify(v.calls.map(c => [c.call, c.tool, c.arguments.version]));
  if (signature(output) !== signature(durable.fields)) changes.push('proposals');
  if (output.opaqueChars !== durable.fields.opaqueChars) changes.push('opaque_length');
  return { ...result, state: changes.length ? 'answer_differs' : 'answer_matched', changes };
}

function makeRequests(events, reader, offsets) {
  const origins = { ...originIndex(events), offsets };
  const calls = group(events, row => row.modelCallId);
  const attempts = group(events, row => row.attemptId);
  const outputs = [], scans = new Map(), lookup = new Map();
  const labels = reader.labels;
  let q = 0;
  for (const row of events) {
    if (row.kind !== 'model.requested') continue;
    q++;
    const connected = calls.get(row.modelCallId) ?? [];
    const projected = reader.scan(messageParts(row));
    const wire = connected.filter(e => e.kind === 'transport.dispatched');
    const lastDispatch = wire.at(-1);
    const forwarded = connected.find(e => e.kind === 'transport.forwarded' && eq(e.dispatchId, lastDispatch?.dispatchId));
    const blocked = !forwarded && (lastDispatch
      ? connected.some(e => e.kind === 'transport.blocked' && eq(e.dispatchId, lastDispatch.dispatchId))
        && !connected.some(e => e.kind === 'transport.headers' && eq(e.dispatchId, lastDispatch.dispatchId))
      : connected.some(e => e.kind === 'provider.finished' && e.fields.usageState === 'notDispatched'));
    const last = forwarded ?? lastDispatch;
    const sent = last && last.fields.format === 'chat_completions' ? reader.scan(messageParts(last)) : null;
    const scan = blocked ? reader.scan([]) : last ? sent ?? reader.scan([]) : projected;
    const unavailable = labels.filter(label => !scan.membership.has(label) && !scan.visible.includes(label));
    const starts = connected.filter(e => e.kind === 'provider.attempted');
    const tries = starts.map(start => {
      const entries = attempts.get(start.attemptId) ?? [start];
      return attemptDetails(entries, start, row, row.fields.manifestOmitted ? null : projected, reader);
    });
    const origin = blocked ? 'blocked' : forwarded ? 'forwarded' : last ? 'sdk' : 'projection';
    const item = {
      q, seq: seq(row), run: row.runId, step: row.step, purpose: row.purpose,
      compaction: row.compactionId, segment: row.fields.segment ?? null, origin, messages: row.fields.messages?.length ?? null,
      inputs: inputSources(row, origins), tries, visible: scan.visible, unavailable, instructions: reader.tags(row.fields.instructions),
      wire: seq(last), userInput: (row.fields.messages ?? []).filter(x => x.role === 'user').map(x => x.content?.version),
      delivery: answerReceipt(row, connected),
      output: tries.at(-1)?.output ?? [], outputVersion: tries.at(-1)?.outputVersion ?? null,
    };
    const guidance = hostGuidance(row, item.inputs, origins.sourceBySeq);
    if (guidance) item.guidance = guidance;
    outputs.push(item);
    // Version matches remain useful without opt-in text or labels.
    const parts = (blocked || last && !sent ? [] : messageParts(last ?? row)).filter(p => p.content?.version);
    scans.set(q, { ...scan, projected, parts });
    lookup.set(row.modelCallId, item);
  }
  // A retained final charge or usage observation can outlive either of
  // its parents. Do not count a synthetic request or guess a new Q number.
  const anchored = new Set(outputs.flatMap(q => q.tries.map(a => a.id)));
  const detached = [];
  for (const [id, entries] of attempts) {
    if (anchored.has(id)) continue;
    const start = entries.find(e => e.kind === 'provider.attempted');
    const first = entries[0];
    const known = lookup.get(first.modelCallId);
    const item = attemptDetails(entries, start, undefined, null, reader);
    detached.push({ ...item, first: seq(first), purpose: first.purpose, q: known?.q ?? null,
      request: known?.seq ?? null, events: entries.map(seq) });
  }
  return { requests: outputs, scans, lookup, detached };
}

function changeDetails(r, reader, start) {
  const v = r.fields;
  return { seq: seq(r), source: v.source, entry: v.entry, checkpoint: v.checkpoint, path: reader.tags(v.path),
    pathId: v.path?.version, before: v.beforeVersion, after: v.afterVersion, exists: v.afterExists,
    bytes: v.bytes, markers: reader.tags(v.observed), artifact: v.observed?.detail ?? null,
    observedVersion: v.observed?.version ?? null,
    match: start?.fields.proposedVersion ? eq(v.afterVersion, start.fields.proposedVersion) : null };
}

function hookRuns(events) {
  const starts = events.filter(r => r.kind === 'hook.started');
  const ends = events.filter(r => r.kind === 'hook.finished');
  const identity = r => r.fields.execution == null ? null : JSON.stringify([r.runId, r.fields.execution, r.fields.call,
    r.fields.hook, r.fields.mode, r.fields.event, r.fields.source]);
  const opened = group(starts, identity), closed = group(ends, identity);
  const paired = new Set();
  const entry = (a, b) => {
    const r = a ?? b, info = fields(r), result = fields(b);
    return { seq: seq(r), start: seq(a), end: seq(b), run: r.runId, step: r.step, event: info.event, mode: info.mode,
      hook: info.hook, call: info.call, source: info.source, canBlock: fields(a).canBlock, timeoutMs: fields(a).timeoutMs,
      outcome: result.outcome ?? 'pending', errorClass: result.errorClass ?? null, blocked: result.blocked,
      proposedChange: result.proposedChange, requestedPermission: result.requestedPermission, requestedBlock: result.requestedBlock,
      stored: result.stored, durationMs: result.durationMs };
  };
  const rows = starts.map(a => {
    const k = identity(a), lone = opened.get(k)?.length === 1 && closed.get(k)?.length === 1;
    const b = lone ? closed.get(k)[0] : null;
    if (!b || seq(b) <= seq(a)) return entry(a, null);
    paired.add(b);
    return entry(a, b);
  });
  for (const b of ends) if (!paired.has(b)) rows.push(entry(null, b));
  return rows.sort((a, b) => a.seq - b.seq);
}

// Preserve old adapters' position counts. Do not infer trailing records from
// line positions or a possibly partial, transformed receipt.
function physicalLines(v) {
  if (typeof v.endsWithLf !== 'boolean' || v.lines - 1 > v.bytes) return {};
  if (v.bytes === 0) {
    if (v.lines !== 1 || v.endsWithLf || v.physicalLines !== 0 || v.lastPhysicalLineEmpty !== null) return {};
  } else if (v.physicalLines !== v.lines - Number(v.endsWithLf) || v.physicalLines < 1
    || typeof v.lastPhysicalLineEmpty !== 'boolean'
    || (!v.endsWithLf && v.lastPhysicalLineEmpty)
    || (!v.lastPhysicalLineEmpty && v.bytes < v.lines)) return {};
  return { physicalLines: v.physicalLines, endsWithLf: v.endsWithLf, lastPhysicalLineEmpty: v.lastPhysicalLineEmpty };
}

function readCoverage(v) {
  if (!v?.fileVersion || !v.path?.version || typeof v.exactUtf8 !== 'boolean'
    || v.headerMode !== undefined && v.headerMode !== 'physical' && v.headerMode !== 'positions'
    || ![v.lines, v.start, v.end, v.bytes, v.returnedChars, v.selectedChars].every(x => Number.isSafeInteger(x) && x >= 0)
    || v.lines < 1 || v.end < v.start || v.end > v.lines || v.selectedChars < v.returnedChars
    || v.start === v.end && (v.end !== v.lines || v.selectedChars !== 0)) return null;
  const coverage = v.start === v.lines ? 'past_end' : v.returnedChars < v.selectedChars ? 'clipped'
    : v.start > 0 || v.end < v.lines ? 'selection' : !v.exactUtf8 ? 'lossy' : 'whole';
  return { pathId: v.path.version, version: v.fileVersion, coverage, bytes: v.bytes, exactUtf8: v.exactUtf8,
    ...(v.headerMode !== undefined ? { headerMode: v.headerMode } : {}),
    lines: v.lines, ...physicalLines(v), start: v.start, end: v.end, selectedChars: v.selectedChars, returnedChars: v.returnedChars };
}

// A forwarded error can differ from the durable receipt (for example a
// temporary path normalized by the host). Preserve the earlier SDK match;
// never count the changed version as an exact match or infer the replacement.
function receiptTransforms(events, requests) {
  const found = new Map();
  const bySeq = new Map(events.map(e => [seq(e), e]));
  for (const q of requests) {
    if (q.origin !== 'forwarded' || q.purpose !== 'answer') continue;
    const forwarded = bySeq.get(q.wire);
    const routes = q.tries.flatMap(t => t.dispatches);
    const d = routes.filter(t => t.forwarded === q.wire);
    if (d.length !== 1 || !d[0].id || routes.filter(t => t.id === d[0].id).length !== 1) continue;
    const sdk = bySeq.get(d[0].seq);
    if (sdk?.kind !== 'transport.dispatched' || forwarded?.kind !== 'transport.forwarded'
      || !(q.seq < seq(sdk) && seq(sdk) < q.wire) || !eq(sdk.attemptId, forwarded.attemptId)
      || !eq(sdk.modelCallId, forwarded.modelCallId) || !eq(forwarded.modelCallId, bySeq.get(q.seq)?.modelCallId)
      || sdk.fields.format !== 'chat_completions' || forwarded.fields.format !== 'chat_completions') continue;
    const a = sdk.fields.messages, b = forwarded.fields.messages;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length !== q.inputs.length) continue;
    const calls = group(a, m => m.role === 'tool' ? m.call : null);
    const sent = group(b, m => m.role === 'tool' ? m.call : null);
    for (const m of q.inputs) {
      if (!m.call || m.kind !== 'journal_position' || m.role !== 'tool' || found.has(m.source)) continue;
      const start = a[m.position], end = b[m.position];
      if (calls.get(m.call)?.length !== 1 || sent.get(m.call)?.length !== 1
        || start.role !== 'tool' || end.role !== 'tool' || start.call !== m.call || end.call !== m.call
        || !eq(start.content?.version, m.version) || !end.content?.version || end.content.version === m.version) continue;
      found.set(m.source, { q: q.q, position: m.position, sdk: seq(sdk), forwarded: q.wire, transform: d[0].transform,
        originalBytes: start.content.bytes, sentBytes: end.content.bytes });
    }
  }
  return found;
}
function actionsOf(events, reader, requests, scans, hooks) {
  const transformed = receiptTransforms(events, requests);
  const byHook = group(hooks, h => h.call ? key(h.run, h.call) : null);
  const byCall = group(events, row => row.fields.call ? key(row.runId, row.fields.call) : null);
  const approvals = group(events.filter(x => x.fields.type === 'approval.resolved'), r => r.fields.approval);
  const proposals = [];
  for (const row of events) {
    const v = row.fields;
    if (row.kind === 'tool.decision' && v.stage === 'propose' && v.outcome === 'child' && v.call) {
      proposals.push({ call: v.call, tool: v.tool, parent: v.parent, child: true, arguments: v.input,
        seq: seq(row), journal: null, step: row.step, run: row.runId });
    } else if (row.kind === 'journal.link' && v.type === 'message.assistant') {
      for (const p of v.calls ?? []) proposals.push({ ...p, seq: seq(row), journal: row.journalSeq,
        child: false, parent: null, step: row.step, run: row.runId });
    }
  }
  const producers = group(requests, r => r.delivery?.assistant);
  const index = group(proposals, p => key(p.run, p.call));
  const rows = [];
  for (const p of proposals) {
    const id = key(p.run, p.call);
    const conflict = index.get(id).length > 1;
    // A reused provider id cannot identify a later result on its own.
    const ambiguous = conflict && count(index.get(id), other => other.step === p.step) > 1;
    const related = (byCall.get(id) ?? []).filter(r => !ambiguous && r.traceSeq > p.seq
      && (!conflict || r.step != null && r.step === p.step) && (r.fields.parent == null || eq(r.fields.parent, p.parent)));
    const find = type => related.find(r => r.kind === type);
    const business = type => related.find(r => r.kind === 'journal.link' && r.fields.type === type);
    const start = find('tool.executing'), end = find('tool.returned'), returned = fields(end);
    const delivered = business(p.child ? 'tool.subcall.finished' : 'tool.finished'), receipt = fields(delivered);
    const prompted = business('approval.requested');
    const resolution = (approvals.get(fields(prompted).approval) ?? []).find(x => x.runId === p.run);
    const approval = fields(resolution).decision ?? null;
    // A permission check may proceed even though a synchronous guard failed.
    // The actual launch, the guard's response and any approval are different facts.
    const hookRoutes = related.filter(r => r.kind === 'hook.routed').map(r => ({
      seq: seq(r), enabled: r.fields.enabled, matched: r.fields.matched, trusted: r.fields.trusted }));
    const hookEntries = (byHook.get(id) ?? []).filter(h => !ambiguous && h.seq > p.seq && (!conflict || h.step != null && h.step === p.step));
    const decisionRows = related.filter(r => r.kind === 'tool.decision');
    const decisions = decisionRows.map(r => ({ seq: seq(r), stage: r.fields.stage, outcome: r.fields.outcome ?? null,
      changed: r.fields.changed, source: r.fields.source, mode: r.fields.mode, version: r.fields.input?.version }));
    const deliveries = decisionRows.filter(r => r.fields.stage === 'delivery');
    const marks = fields(deliveries[0]);
    // Only an unambiguous completed delivery can bound the observer's share.
    // Older recordings do not separate it from the rest of post-processing.
    const returnCaptureMs = !conflict && deliveries.length === 1 && marks.started === true &&
      Number.isFinite(marks.postProcessMs) && Number.isFinite(marks.returnCaptureMs) &&
      marks.returnCaptureMs >= 0 && marks.returnCaptureMs <= marks.postProcessMs ? marks.returnCaptureMs : null;
    const replaced = decisions.some(d => d.outcome === 'superseded');
    const changes = related.filter(r => r.kind === 'tool.effect' && r.fields.stage === 'changed')
      .map(r => changeDetails(r, reader, start));
    const capture = related.filter(r => r.kind === 'tool.effect').map(r => ({ seq: seq(r), stage: r.fields.stage }));
    const notStarted = !start && (replaced || ['denied', 'cancelled'].includes(approval) || marks.started === false);
    const execution = conflict ? 'id_reused' : start
      ? end ? returned.outcome : 'no_return'
      : replaced ? 'superseded' : notStarted ? approval ?? 'not_started' : 'unknown';
    const next = delivered && requests.find(r => r.seq > seq(delivered) &&
      scans.get(r.q).hits.some(hit => eq(hit.call, p.call) && eq(hit.version, receipt.content?.version)));
    const prepared = decisionRows.findLast(d => d.fields.stage === 'prepare' && d.fields.path);
    const path = fields(start).path ?? fields(prepared).path;
    const exact = delivered && !conflict ? requests.find(r => r.seq > seq(delivered) && scans.get(r.q).parts
      .some(m => m.role === 'tool' && eq(m.call, p.call) && eq(m.content.version, receipt.content?.version))) : null;
    const supplemented = delivered && !conflict && p.tool === 'read_file' ? requests.find(r =>
      r.seq > seq(delivered) && ['sdk', 'forwarded'].includes(r.origin) && r.inputs.some(m =>
        m.kind === 'supplemented_read' && m.source === seq(delivered) && eq(m.call, p.call)
        && eq(m.base, receipt.content?.version) && scans.get(r.q).parts.some(part => part.index === m.position
          && part.role === 'tool' && eq(part.call, p.call) && eq(part.content.version, m.version)))) : null;
    const previousStage = related.find(e => e.fields.stage === 'before');
    const target = previousStage?.fields.targets?.find(t => eq(t.path?.version, path?.version));
    const disk = changes.length ? 'change_observed' : notStarted ? 'no_invocation'
      : capture.some(c => c.stage === 'checkpoint_error' || c.stage === 'uncaptured') || !end ? 'unknown' : 'no_change_recorded';
    const origins = producers.get(p.seq) ?? [];
    const producer = origins.length === 1 ? origins[0] : null;
    rows.push({ seq: p.seq, journal: p.journal, run: p.run, step: p.step, call: p.call, tool: p.tool,
      child: p.child, parent: p.parent, parentProposal: null, parentEntry: null, parentReceipt: null, rootQ: null,
      originQ: producer?.delivery.state === 'answer_matched' ? producer.q : null,
      originState: producer?.delivery.state ?? (origins.length ? 'ambiguous' : 'unknown'),
      proposed: reader.tags(p.arguments), proposedVersion: p.arguments?.version, decisions, hookRoutes, hooks: hookEntries,
      approval, prompted: seq(prompted), resolved: seq(resolution), approvalWaitMs: prompted && resolution
        ? Math.max(0, fields(resolution).at - fields(prompted).at) : null,
      entered: seq(start), returned: seq(end), execution, batch: fields(start).batch ?? null,
      path: reader.tags(path), pathId: path?.version, pathSource: fields(start).path ? 'executor' : prepared ? 'prepared' : null,
      effective: fields(start).effective?.version,
      prepared: fields(start).prepared?.version, initialFile: target?.version,
      intendedFile: fields(start).proposedVersion ?? fields(prepared).proposedVersion ?? null,
      observedAt: seq(delivered), journalResult: delivered?.journalSeq, receipt: receipt.source,
      error: receipt.error ?? null, responseTags: reader.tags(receipt.content), content: receipt.content?.version,
      bytes: receipt.content?.bytes, rawBytes: returned.rawResult?.bytes,
      read: p.tool === 'read_file' && !conflict && start && end && seq(start) < seq(end) && returned.outcome === 'returned'
        ? readCoverage(returned.read) : null,
      rawEqualsReceipt: returned.rawResult && receipt.content ? eq(returned.rawResult.version, receipt.content.version) : null,
      nextMatchedMarkerQ: next?.q ?? null, nextReceiptQ: exact?.q ?? null, nextReceiptBoundary: exact?.origin ?? null,
      ...(supplemented ? { withEvidence: { q: supplemented.q, boundary: supplemented.origin } } : {}),
      transformedReceipt: (!conflict && !p.child && delivered && transformed.get(seq(delivered))) || null,
      elapsedMs: returned.elapsedMs ?? null,
      returnToJournalMs: marks.returnToJournalMs ?? null, readyToJournalMs: marks.readyToJournalMs ?? null,
      postProcessMs: marks.postProcessMs ?? null, returnCaptureMs, capture, changes, disk });
  }
  const direct = group(rows.filter(a => !a.child), a => key(a.run, a.call));
  for (const child of rows.filter(a => a.child)) {
    // Code Mode proposals are produced by a program, not by an extra model turn.
    // Require a unique parent that had entered the executor at the time of admission.
    const parents = (direct.get(key(child.run, child.parent)) ?? []).filter(a => a.entered != null && a.entered < child.seq
      && (a.returned == null || a.returned > child.seq) && eq(a.step, child.step) && a.execution !== 'id_reused');
    child.originState = 'parent_unknown';
    if (parents.length !== 1) continue;
    const p = parents[0];
    child.parentProposal = p.seq;
    child.parentEntry = p.entered;
    child.parentReceipt = p.observedAt;
    child.parentNextQ = p.nextReceiptQ;
    child.rootQ = p.originQ;
    child.originState = 'programmatic';
    child.parentError = p.error;
  }
  return rows;
}

// A denial prevents the operation. Check separately whether its exact argument
// version was carried by later messages or rendered into a compaction request.
// Only a complete, unambiguous mapping at the observed boundary is evidence.
function markDeniedCopies(events, requests, actions) {
  if (!actions.some(a => a.approval === 'denied')) return;
  const index = group(actions.filter(a => !a.child), a => a.call);
  const rows = new Map(events.map(e => [e.traceSeq, e]));
  const segments = events.filter(e => e.kind === 'context.segment');
  const renders = group(segments.filter(e => e.fields.stage === 'render'), e => e.compactionId);
  const pieces = group(segments.filter(e => e.fields.stage === 'segment'), e => e.modelCallId);
  for (const q of requests) {
    if (q.origin === 'blocked') continue;
    const request = rows.get(q.seq), observed = rows.get(q.wire ?? q.seq);
    if (!request || !observed || (q.wire != null && observed.fields.format !== 'chat_completions')) continue;
    const messages = observed.fields.messages ?? [];
    const record = (c, position) => {
      if (!c.call || !c.arguments?.version) return;
      const matches = (index.get(c.call) ?? []).filter(a => a.seq < q.seq && a.tool === c.tool
        && a.proposedVersion === c.arguments.version);
      const a = matches[0];
      if (matches.length !== 1 || a.approval !== 'denied' || !a.resolved
        || a.resolved <= a.seq || a.resolved >= q.seq || a.entered) return;
      (a.deniedCopies ??= []).push({ q: q.q, seq: seq(observed), boundary: q.origin, ...position });
    };
    for (const [i, m] of messages.entries()) if (m.role === 'assistant') {
      for (const c of m.calls ?? []) record(c, { form: 'call', index: i });
    }
    if (q.purpose !== 'summary' || !q.compaction || !request.modelCallId) continue;
    const matching = pieces.get(request.modelCallId) ?? [];
    const piece = matching[0];
    if (matching.length !== 1 || piece.compactionId !== q.compaction || seq(piece) >= q.seq) continue;
    const original = request.fields.messages, message = original?.[0]?.content;
    if (original?.length !== 1 || original[0].role !== 'user' || !message?.version) continue;
    const dest = messages.map((m, i) => m.role === 'user' && eq(m.content?.version, message.version)
      && m.content.chars === message.chars ? i : -1).filter(i => i >= 0);
    if (dest.length !== 1) continue;
    const source = group((renders.get(q.compaction) ?? []).filter(e => seq(e) < seq(piece))
      .flatMap(e => e.fields.sources ?? []), s => s.historyIndex);
    for (const span of piece.fields.spans ?? []) {
      const options = source.get(span.historyIndex) ?? [];
      const src = options[0];
      if (options.length !== 1 || src.role !== 'assistant' || !src.toolArgumentsIncluded) continue;
      const [from, until] = span.from ?? [], [to, limit] = span.to ?? [];
      if (![from, until, to, limit, message.chars, src.rendered?.chars].every(Number.isSafeInteger)
        || from < 0 || until > src.rendered.chars || to < 0 || limit > message.chars || until - from !== limit - to) continue;
      for (const [i, c] of (src.calls ?? []).entries()) {
        const [a, b] = src.argumentRanges?.[i] ?? [];
        if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < from || b > until || b <= a
          || b - a !== c.arguments?.chars) continue;
        record(c, { form: 'summary', index: dest[0], segment: seq(piece), range: [to + a - from, to + b - from] });
      }
    }
  }
}

function summariesOf(events, reader, requests, scans, lookup, actions) {
  const groups = group(events, r => r.compactionId);
  const clips = [], argumentOnly = [], rolling = [], summaries = [];
  const proposalIndex = group(actions, a => a.call);
  for (const [id, entries] of groups) {
    const plan = entries.find(x => x.kind === 'context.compaction');
    const terminal = entries.find(x => x.kind === 'journal.link' &&
      ['compaction.completed', 'compaction.skipped', 'compaction.cancelled', 'compaction.failed'].includes(x.fields.type));
    const input = fields(plan), output = fields(terminal);
    const calls = requests.filter(r => r.compaction === id);
    const sourceMap = new Map();
    const pieces = entries.filter(x => x.kind === 'context.segment' && x.fields.stage === 'segment');
    for (const row of entries.filter(x => x.kind === 'context.segment' && x.fields.stage === 'render')) {
      for (const source of row.fields.sources ?? []) {
        sourceMap.set(source.historyIndex, source);
        if (!source.omitted?.length) continue;
        const removed = reader.inspect(source.content).hits.filter(t =>
          source.omitted.some(([a, b]) => t.start < b && t.end > a));
        const piecesForSource = pieces.filter(x => x.fields.spans.some(s => s.historyIndex === source.historyIndex));
        const origin = (proposalIndex.get(source.call) ?? []).filter(x => x.content === source.content?.version && x.observedAt < row.traceSeq);
        const hit = origin.length === 1 ? origin[0] : null;
        clips.push({ seq: seq(row), sourceSeq: hit?.observedAt ?? null, journal: hit?.journalResult ?? null,
          path: hit?.path ?? [], history: source.historyIndex, call: source.call, reason: source.reason,
          kept: source.included, omitted: source.omitted, removed, original: source.content?.chars,
          segments: piecesForSource.map(x => seq(x)), requests: piecesForSource.map(x => lookup.get(x.modelCallId)?.q ?? null) });
      }
    }
    for (const row of pieces) {
      const v = row.fields, request = lookup.get(row.modelCallId);
      if (v.omitted?.length) rolling.push({ seq: seq(row), q: request?.q, omitted: v.omitted,
        prior: v.prior?.chars, kept: v.included, bounded: v.bounded?.chars,
        removed: reader.inspect(v.prior).hits.filter(t => v.omitted.some(([a, b]) => t.start < b && t.end > a)) });
      if (!request) continue;
      const scan = scans.get(request.q).projected;
      // A tag can be attributed solely to a proposal only when *all* its occurrences
      // in this request map inside one rendered assistant unit, with one matching
      // argument, no hit in the assistant's own text, and no unexamined input.
      for (const [label, hits] of group(scan.hits, h => h.label)) {
        if (!scan.checked.has(label)) continue;
        const candidates = hits.map(hit => {
          if (hit.index !== 0 || hit.role === 'arguments') return null;
          const span = v.spans.find(s => s.to[0] <= hit.start && s.to[1] >= hit.end);
          const src = sourceMap.get(span?.historyIndex);
          if (!src || src.role !== 'assistant' || !src.toolArgumentsIncluded) return null;
          const own = reader.scan([{ content: src.content }, ...(src.calls ?? []).map(c => ({ content: c.arguments }))]);
          if (!own.checked.has(label) || reader.tags(src.content).includes(label)) return null;
          const offset = span.from[0] + hit.start - span.to[0];
          const possible = (src.calls ?? []).filter((c, i) => {
            const range = src.argumentRanges?.[i];
            if (!range || offset < range[0] || offset + (hit.end - hit.start) > range[1]) return false;
            return reader.inspect(c.arguments).hits.some(tag => tag.label === label && tag.start === offset - range[0]);
          });
          if (possible.length !== 1) return null;
          const proposal = possible[0];
          const linked = (proposalIndex.get(proposal.call) ?? []).filter(a =>
            a.proposedVersion === proposal.arguments.version && a.seq < row.traceSeq);
          return linked.length === 1 ? linked[0] : null;
        });
        const a = candidates[0];
        if (a && candidates.every(item => item === a)) argumentOnly.push({
          label, call: a.call, proposal: a.seq, decision: a.approval, decisionSeq: a.resolved, entered: a.entered,
          disposition: a.execution, q: request.q, seq: request.seq, segmentSeq: seq(row), positions: hits.map(h => h.start),
          projectionOnly: request.origin === 'projection' || request.origin === 'blocked',
        });
      }
    }
    const before = events.filter(r => r.kind === 'journal.link' && r.traceSeq < seq(plan)
      && ['message.user', 'message.assistant', 'tool.finished'].includes(r.fields.type));
    const positions = before.length === input.durableCount
      ? new Map(before.map((r, index) => [r.traceSeq, index])) : new Map();
    const outputs = entries.filter(e => e.kind === 'context.segment' && ['summary_output', 'summary_discarded'].includes(e.fields.stage)).map(row => {
      const v = row.fields;
      const discarded = v.stage === 'summary_discarded';
      const claims = (v.claims ?? []).map(item => {
        if (item.form === 'result') return { form: item.form, range: item.range, inInput: item.inInput,
          firstLineInInput: item.firstLineInInput, outcome: item.outcome };
        const matching = discarded ? [] : actions.filter(a => a.seq < row.traceSeq && a.tool === item.tool &&
          (eq(a.proposedVersion, item.argumentsId) || (eq(a.intendedFile, item.fileVersion) && eq(a.pathId, item.path?.version))));
        const links = matching.map(a => {
          const index = positions.get(a.seq);
          const zone = index == null ? 'unresolved' : index >= input.retained?.[0] ? 'retained'
            : index >= input.prefix?.[0] ? 'prefix' : 'earlier';
          const changes = a.changes.filter(c => c.seq < row.traceSeq && eq(c.pathId, item.path?.version)
            && eq(c.after, item.fileVersion));
          return { proposal: a.seq, index, zone, approval: a.resolved < row.traceSeq ? a.approval : null,
            resolved: a.resolved < row.traceSeq ? a.resolved : null, entered: a.entered < row.traceSeq ? a.entered : null,
            changes: changes.map(c => c.seq), sameArguments: eq(a.proposedVersion, item.argumentsId) };
        });
        const effect = links.some(l => l.changes.length);
        const denied = item.adjacentResult === 'ok' && links.length && links.every(l => l.approval === 'denied' && l.entered == null);
        return { form: item.form, tool: item.tool, range: item.range, inInput: item.inInput, path: reader.tags(item.path),
          adjacentResult: item.adjacentResult, bytes: item.bytes, fileVersion: item.fileVersion, links,
          observation: effect ? 'matching_change' : denied ? 'denial_conflict' : 'unknown' };
      });
      return { seq: seq(row), q: lookup.get(row.modelCallId)?.q, segment: v.segment, quoted: v.quoted,
        detected: v.transcriptSyntax, limited: v.truncated, generated: v.generated?.version, candidate: v.candidate?.version,
        ...(discarded ? { discarded: true, reason: v.reason, chars: v.generatedChars } : {}),
        installed: !discarded && output.replaced === true && eq(v.candidate?.version, output.summary?.version),
        beforeTokens: v.generatedTokens, afterTokens: v.candidateTokens, claims };
    });
    const final = calls.at(-1);
    const evaluation = entries.find(e => e.kind === 'context.segment' && e.fields.stage === 'shrink_check');
    const ev = fields(evaluation);
    const size = evaluation ? { seq: seq(evaluation), before: ev.before, after: ev.after,
      candidate: ev.body, system: ev.projectedSummary, suffix: ev.suffix, shrinks: ev.shrinks, envelope: ev.envelope?.version,
      checks: ev.before === input.estimatedBefore && ev.after === ev.projectedSummary + ev.suffix
        && ev.shrinks === (ev.after < ev.before) && (!output.replaced || ev.shrinks && ev.after === output.after) } : null;
    summaries.push({ id, seq: seq(plan) ?? seq(entries[0]), run: plan?.runId ?? entries[0].runId,
      trigger: input.trigger, prefix: input.prefix, retained: input.retained, priorCut: input.priorCut,
      ...(pieces.some(e => e.fields.recordEnd) ? {
        recordEnds: pieces.filter(e => e.fields.recordEnd).map(e => ({ seq: seq(e),
          q: lookup.get(e.modelCallId)?.q ?? null, ...e.fields.recordEnd })),
      } : {}),
      pendingTurns: pieces.filter(e => e.fields.pendingTurn).map(e => ({
        seq: seq(e), q: lookup.get(e.modelCallId)?.q ?? null, mode: e.fields.pendingTurn })),
      cuts: pieces.flatMap(e => (e.fields.spans ?? []).filter(v => v.continues).map(v => ({
        seq: seq(e), q: lookup.get(e.modelCallId)?.q ?? null, history: v.historyIndex,
        offset: v.from?.[1], boundary: v.boundary ?? 'unknown' }))),
      previous: input.priorCheckpoint, segments: pieces.length, requests: calls.map(x => x.q), finish: final?.tries.at(-1)?.finish,
      result: output.type?.replace('compaction.', '') ?? 'unknown', replaced: output.replaced ?? null,
      terminal: seq(terminal), checkpoint: output.checkpoint, installed: reader.tags(output.summary),
      summaryVersion: output.summary?.version, outputs, size, error: output.error, reason: output.reason });
  }
  return { summaries, clips, argumentOnly, rolling };
}

function markerHistory(reader, requests, scans, clips, actions, summaries) {
  const receipts = group(actions, a => a.call);
  const history = [];
  for (const label of reader.labels) {
    const spans = [], answers = [], auxiliaryOnly = [];
    let lastMain, skipped = [];
    let seen = false;
    for (const r of requests) {
      const scan = scans.get(r.q);
      const matches = scan.hits.filter(t => t.label === label);
      const status = matches.length ? 'seen' : !scan.membership.has(label) ? 'unknown' : 'absent';
      // A summary sees a segment, not the full next answer context. A tag
      // absent in that segment can still be present in the retained tail.
      if (r.purpose === 'answer') {
        const main = answers.at(-1);
        if (main?.status === status) { main.last = r.q; main.requests++; }
        else {
          const transition = status === 'absent' && main?.status === 'seen' ? 'lost' :
            status === 'seen' && main?.status === 'absent' && answers.some(a => a.status === 'seen') ? 'restored' : status;
          answers.push({ first: r.q, last: r.q, requests: 1, status, transition, seq: r.wire ?? r.seq });
        }
        if (status === 'seen' && lastMain?.status === 'seen' && skipped.length) {
          const calls = matches.filter(m => m.role === 'tool' && m.call &&
            lastMain.matches.some(n => eq(n.call, m.call) && eq(n.version, m.version) && n.role === 'tool'));
          auxiliaryOnly.push({ before: lastMain.q, after: r.q, missing: skipped,
            sameReceipts: uniq(calls.map(m => m.call)) });
        }
        skipped = [];
        lastMain = { q: r.q, status, matches };
      } else if (status === 'absent') skipped.push(r.q);
      const previous = spans.at(-1);
      if (previous?.status === status) { previous.last = r.q; continue; }
      const source = matches.slice(0, 4).map(m => {
        const prior = (receipts.get(m.call) ?? []).filter(a => a.observedAt && a.observedAt < r.seq &&
          (a.content === m.version || a.proposedVersion === m.version));
        const from = prior.length === 1 ? prior[0] : null;
        const summary = m.role !== 'system' ? undefined : summaries.find(s => s.replaced && s.terminal < r.seq
          && eq(s.size?.envelope, m.version));
        return { role: m.role, index: m.index, at: m.start, fromSeq: from
          ? m.role === 'arguments' ? from.seq : from.observedAt : summary?.terminal ?? null,
          journal: from ? m.role === 'arguments' ? from.journal : from.journalResult : null };
      });
      const priorClips = status === 'absent' ? clips.filter(c => c.seq < r.seq && c.seq >= (previous?.seq ?? 0)
        && c.removed.some(tag => tag.label === label)).map(c => c.seq) : [];
      const transition = status === 'seen' ? (seen && previous?.status === 'absent' ? 'restored' : 'seen')
        : status === 'absent' && previous?.status === 'seen' ? 'lost' : status;
      if (status === 'seen') seen = true;
      spans.push({ first: r.q, last: r.q, seq: r.wire ?? r.seq, status, transition, source, priorClips });
    }
    history.push({ label, spans, answers, auxiliaryOnly });
  }
  return history;
}

// Attach a subsequent read to a particular cut, not just to a matching
// filename. A version lost as a tool message may still appear in the summary.
function rereadsAfterCuts(events, requests, summaries, actions) {
  const auto = summaries.filter(s => s.trigger === 'auto_budget' && s.replaced && s.terminal && s.run);
  if (!auto.length) return [];
  const history = originIndex(events).history;
  const rows = new Map(events.map(e => [seq(e), e]));
  const renders = group(events.filter(e => e.kind === 'context.segment' && e.fields.stage === 'render'), e => e.compactionId);
  const answers = requests.filter(q => q.purpose === 'answer');
  const reads = actions.filter(a => a.tool === 'read_file' && !a.child && a.originQ != null
    && a.execution === 'returned' && a.error === false && a.read?.coverage === 'whole'
    && a.call && a.content && a.originState === 'answer_matched' && a.read.exactUtf8
    && a.read.version && eq(a.pathId, a.read.pathId) && a.rawEqualsReceipt && a.observedAt);
  const byQ = group(reads, a => a.originQ);
  const byVersion = group(reads, a => key(a.pathId, a.read.version));
  const episodes = [];
  for (const s of auto) {
    const before = answers.findLast(q => q.seq < s.seq && q.run === s.run);
    const after = answers.find(q => q.seq > s.terminal && q.run === s.run);
    if (!before || !after || !['sdk','forwarded'].includes(after.origin)
      || !after.inputs.some(m => m.kind === 'summary_envelope' && m.source === s.terminal)) continue;
    const sent = fields(rows.get(after.wire));
    if (!Array.isArray(sent.messages) || sent.format !== 'chat_completions'
      || sent.messages.length !== after.inputs.length || !Array.isArray(s.prefix)) continue;
    if (sent.messages.some(m => !m.role || (m.role === 'tool' && (!m.call || !m.content?.version)))) continue;
    const calls = new Set(), versions = new Set();
    for (const m of sent.messages) if (m.role === 'tool') {
      calls.add(m.call);
      versions.add(m.content?.version);
    }
    const index = new Map();
    for (const row of renders.get(s.id) ?? []) {
      if (row.traceSeq <= s.seq || row.traceSeq >= s.terminal) continue;
      for (const source of row.fields.sources ?? []) {
        const i = source.historyIndex;
        if (source.role !== 'tool' || !Number.isSafeInteger(i) || i < s.prefix[0] || i >= s.prefix[1]) continue;
        const j = history[i];
        if (!eq(j?.fields.call, source.call) || j.fields.type !== 'tool.finished' || j.runId !== s.run
          || !eq(j.fields.content?.version, source.content?.version) || j.traceSeq >= s.seq) continue;
        index.set(j.traceSeq, index.has(j.traceSeq) ? null : { render: row.traceSeq, history: i, clipped: !!source.omitted?.length });
      }
    }
    const until = summaries.find(t => t.run === s.run && t.seq > s.terminal)?.seq ?? Infinity;
    const items = [], considered = new Set();
    for (const a of byQ.get(before.q) ?? []) {
      const at = index.get(a.observedAt);
      if (!at || calls.has(a.call) || versions.has(a.content) || considered.has(a.pathId)) continue;
      const repeat = byVersion.get(key(a.pathId, a.read.version))?.find(t => t.run === s.run
        && t.originQ >= after.q && t.entered > after.wire && t.observedAt < until);
      if (!repeat) continue;
      considered.add(a.pathId);
      items.push({ ...at, prior: a.observedAt, again: repeat.observedAt, againQ: repeat.originQ, path: a.path,
        pathId: a.pathId, bytes: a.read.bytes });
    }
    if (items.length) episodes.push({ before: before.q, after: after.q, terminal: s.terminal, summaries: s.requests,
      wire: after.wire, boundary: after.origin, items, bytes: items.reduce((n,i) => n + i.bytes, 0) });
  }
  return episodes;
}
// Look for complete read batches after an approved write batch was read back.
// This is a navigation aid. A repeated check may be intentional, and matching
// bytes cannot establish whether the work satisfies the user.
function readbackRevisits(requests, actions, events) {
  const byQ = group(actions, a => a.originQ);
  const gaps = events.filter(e => e.kind === 'capture.gap').map(seq);
  const results = [];
  for (const [run, turns] of group(requests, q => q.run)) {
    const previous = new Map();
    let state, last = 0;
    for (const q of turns) {
      if (q.purpose !== 'answer') continue;
      const batch = byQ.get(q.q) ?? [], t = q.tries.at(-1);
      const complete = t?.terminal && t?.finish === 'tool_calls' && q.delivery?.state === 'answer_matched'
        && Array.isArray(t.slots) && t.slots.length > 0 && t.slots.length === batch.length && last < q.seq
        && new Set(batch.map(a => a.call)).size === batch.length
        && batch.every(a => a.run === run && a.pathId && !a.child && a.originState === 'answer_matched'
          && a.execution === 'returned' && a.error === false && a.seq === q.delivery.assistant
          && a.call && t.slots.some(s => s.call === a.call && s.tool === a.tool)
          && a.seq < a.entered && a.entered < a.returned && a.returned < a.observedAt);
      if (!complete) { state = undefined; previous.clear(); continue; }
      const end = Math.max(...batch.map(a => a.observedAt));
      if (gaps.some(at => at > last && at <= end)) { state = undefined; previous.clear(); last = end; continue; }
      last = end;
      if (batch.every(a => a.tool === 'write_file' && a.approval === 'approved' && a.disk === 'change_observed'
        && a.changes.length === 1 && a.changes[0].match && a.changes[0].exists
        && eq(a.changes[0].after,a.intendedFile) && eq(a.pathId,a.changes[0].pathId)
        && a.entered < a.changes[0].seq && a.changes[0].seq < a.returned)
        && new Set(batch.map(a => a.pathId)).size === batch.length) {
        const writes = batch.map(a => ({ path: a.path, pathId: a.pathId, change: a.changes[0].seq,
          version: a.changes[0].after, bytes: a.changes[0].bytes }));
        for (const w of writes) previous.delete(w.pathId);
        state = { run, writeQ: q.q, writes, checkedQ: null, groups: [], streak: 0 };
        continue;
      }
      if (!batch.every(a => a.tool === 'read_file' && !a.changes.length && a.read?.coverage === 'whole'
        && eq(a.read.pathId,a.pathId) && a.read.exactUtf8 && a.read.version && a.rawEqualsReceipt)) {
        state = undefined; previous.clear(); continue;
      }
      const items = batch.map(a => {
        const prior = previous.get(a.pathId);
        const repeated = prior && prior.observedAt < a.entered && eq(prior.read.version,a.read.version);
        return { pathId: a.pathId, read: a.observedAt, prior: repeated ? prior.observedAt : null, bytes: a.read.bytes };
      });
      for (const a of batch) previous.set(a.pathId,a);
      if (!state) continue;
      let changed = false;
      for (const a of batch) {
        const w = state.writes.find(w => w.pathId === a.pathId);
        if (!w) continue;
        if (w.version !== a.read.version || w.bytes !== a.read.bytes) { changed = true; break; }
        w.read ??= a.observedAt;
      }
      if (changed) { state = undefined; continue; }
      const ready = state.checkedQ != null;
      const repeated = items.filter(i => i.prior);
      state.groups.push({ q: q.q, end, items, repeats: repeated.length });
      if (!ready && state.writes.every(w => w.read)) state.checkedQ = q.q;
      state.streak = ready && repeated.length === batch.length ? state.streak + 1 : 0;
      if (!state.trigger && state.streak === 2) {
        state.trigger = end;
        state.first = state.groups.at(-2).end;
        results.push(state);
      }
    }
  }
  return results.map(({ streak, ...s }) => {
    const lastQ = s.groups.at(-1).q;
    const interval = requests.slice(s.checkedQ, lastQ).filter(q => q.run === s.run);
    const legs = interval.flatMap(q => q.tries);
    const settled = legs.filter(t => t.state === 'settled' && t.terminal && t.usage);
    const counts = [...group(settled,t => t.source)].map(([source, tries]) => ({
      source, calls: tries.length, tokens: tries.reduce((sum,t) => sum + t.tokens,0),
    }));
    const after = s.groups.filter(g => g.q > s.checkedQ).flatMap(g => g.items);
    return { ...s, lastQ, counts, other: legs.length - settled.length, reads: after.length,
      repeats: count(after, i => i.prior != null), summaries: count(interval,q => q.purpose === 'summary') };
  });
}

// Join only serial, byte-identical write proposals in the same run. A
// rejected preparation and a human denial are distinct. Neither proves that
// retrying was unreasonable or that the model used the available response.
function repeatedBlockedWrites(actions, requests, events) {
  const rows = new Map(events.map(r => [r.traceSeq, r]));
  function sameReceipt(x, prior) {
    const wire = rows.get(x.wire);
    if (wire?.fields.format !== 'chat_completions' || !Array.isArray(wire.fields.messages)
      || wire.fields.messages.length !== x.inputs.length) return false;
    const tools = wire.fields.messages.filter(m => m.role === 'tool' && m.call === prior.call);
    return tools.length === 1 && eq(tools[0].content?.version, prior.content) && x.inputs.some(m =>
      m.kind === 'journal_position' && m.source === prior.receipt && m.call === prior.call
      && m.role === 'tool' && eq(m.version, prior.content) && wire.fields.messages[m.position] === tools[0]);
  }
  const seen = new Map(), pairs = [];
  for (const a of actions) {
    if (a.child || a.tool !== 'write_file' || a.originState !== 'answer_matched'
      || !a.proposedVersion || !a.run || !a.call || !a.originQ || !a.observedAt
      || !['not_started','denied'].includes(a.execution) || a.disk !== 'no_invocation' || a.error !== true
      || a.changes.length || a.entered != null || a.returned != null) continue;
    const prep = a.decisions.filter(d => d.stage === 'prepare' && d.outcome === 'rejected');
    const hooks = a.decisions.filter(d => d.stage === 'pre_hook');
    const denied = a.approval === 'denied' && a.resolved;
    const checks = a.decisions.filter(d => d.stage === 'validate');
    let decision, kind;
    if (checks.length === 1 && checks[0].outcome === 'rejected') {
      // Rejected before any hooks, permissions or preparation. A disabled
      // tool and invalid arguments are both possible at this boundary.
      if (a.approval || a.decisions.some(d => !['validate','delivery'].includes(d.stage))) continue;
      decision = checks[0].seq;
      kind = 'validate';
    } else {
      if (checks.length > 1 || checks.some(d => d.outcome !== 'valid')
        || hooks.length !== 1 || hooks[0].changed !== false || hooks[0].outcome !== 'allow') continue;
      if (denied ? prep.length : a.approval || prep.length !== 1) continue;
      decision = denied || prep[0].seq;
      kind = denied ? 'denied' : 'prepare';
    }
    if (!(a.seq < decision && decision < a.observedAt)) continue;
    // An error receipt alone cannot establish that a rejected proposal
    // never reached the executor. For non-human rejections that fact
    // arrives with the delivery marker, normally one event later.
    const delivered = a.decisions.filter(d => d.stage === 'delivery');
    if (delivered.length > 1 || (!denied && delivered.length !== 1)) continue;
    const confirmed = denied ? a.observedAt : Math.max(delivered[0].seq, a.observedAt);
    const detail = { q: a.originQ, call: a.call, seq: a.seq, decision, kind, receipt: a.observedAt, confirmed };
    const id = key(a.run, a.proposedVersion), prior = seen.get(id);
    const q = requests[a.originQ - 1];
    if (prior && prior.call !== a.call && prior.receipt < q?.seq && q.seq < a.seq
      && q.run === a.run && prior.q < a.originQ) {
      const direct = requests.slice(prior.q, a.originQ).filter(x => x.purpose === 'answer' && x.run === a.run
        && (x.origin === 'sdk' || x.origin === 'forwarded') && x.wire > prior.receipt && x.wire < a.seq
        && sameReceipt(x, prior))
        .map(x => ({ q: x.q, wire: x.wire, boundary: x.origin }));
      const { content, ...before } = prior;
      pairs.push({ before, after: detail, trigger: Math.max(prior.confirmed, confirmed), version: a.proposedVersion, direct });
    }
    seen.set(id, { ...detail, content: a.content });
  }
  return pairs;
}
function runTime(entries) {
  const start = entries[0], end = entries.at(-1);
  const complete = ['completed', 'failed', 'cancelled', 'interrupted'].includes(end.fields.status);
  const periods = [];
  let activeMs = 0, approvalMs = 0, unknownMs = 0;
  let clockIssue = false;
  for (let i = 1; i < entries.length; i++) {
    const from = entries[i - 1], to = entries[i];
    const ms = to.fields.at - from.fields.at;
    const status = from.fields.status;
    const sameProcess = from.processInstanceId === to.processInstanceId;
    if (!Number.isFinite(ms) || ms < 0) clockIssue = true;
    else if (!sameProcess) unknownMs += ms;
    else if (status === 'running') activeMs += ms;
    else if (status === 'awaiting_approval') approvalMs += ms;
    else unknownMs += ms;
    periods.push({ start: seq(from), end: seq(to), sameProcess, status, ms: ms >= 0 ? ms : null });
  }
  const whole = complete && start.fields.status === 'running' && periods.length > 0 && !clockIssue
    && !['approval_granted', 'approval_denied', 'approval_resolved'].includes(start.fields.reason);
  return { elapsedMs: whole ? end.fields.at - start.fields.at : null,
    activeMs: whole ? activeMs : null, approvalMs: whole ? approvalMs : null,
    unknownMs: whole ? unknownMs : null, periods, clockIssue };
}

function workload(requests, detached, actions, repeats, budgets, runs, totals, overview, partial) {
  function sum(values) { return values.reduce((a, b) => a + (b ?? 0), 0); }
  const maxRow = (items, key) => items.filter(i => Number.isFinite(i[key])).reduce((m, v) =>
    !m || m[key] < v[key] ? v : m, null);
  const attempts = requests.flatMap(q => q.tries.map(t => ({ q: q.q, purpose: q.purpose, ...t }))).concat(detached);
  const sends = attempts.flatMap(t => t.dispatches.map(d => ({ q: t.q, purpose: t.purpose, ...d })));
  const valid = attempts.filter(t => t.state === 'settled' && t.terminal === true && t.usage);
  function bySource(confirmed) {
    return ['guarded', 'official', 'replay', 'unattributed'].flatMap(source => {
      const rows = confirmed.filter(a => a.source === source);
      if (!rows.length) return [];
      const priced = rows.filter(t => t.price?.min != null && t.price?.max != null);
      return [{ source, settled: rows.length, totalTokens: sum(rows.map(t => t.tokens)),
        promptTokens: sum(rows.map(t => t.usage.promptTokens)),
        completionTokens: sum(rows.map(t => t.usage.completionTokens)),
        priced: priced.length, priceMinNanoCny: sum(priced.map(t => t.price.min)),
        priceMaxNanoCny: sum(priced.map(t => t.price.max)) }];
    });
  }
  const reading = actions.filter(a => a.tool === 'read_file' && a.entered && a.observedAt && a.error === false);
  const timings = runs.filter(r => r.elapsedMs != null);
  const readsWithKey = reading.filter(a => a.content && a.pathId && a.bytes != null);
  const purposes = ['answer', 'summary', 'memory'].map(purpose => {
    const q = requests.filter(q => q.purpose === purpose);
    const local = attempts.filter(t => t.purpose === purpose);
    const confirmed = valid.filter(t => t.purpose === purpose);
    const usable = confirmed.filter(t => t.price?.min != null && t.price?.max != null);
    return {
      purpose, requests: q.length, attempts: count(local, t => t.seq != null), dispatches: sum(local.map(t => t.dispatches.length)),
      settled: confirmed.length, totalTokens: sum(confirmed.map(t => t.tokens)),
      promptTokens: sum(confirmed.map(t => t.usage.promptTokens)),
      completionTokens: sum(confirmed.map(t => t.usage.completionTokens)),
      cachedPromptTokens: sum(confirmed.map(t => t.usage.cachedPromptTokens)),
      knownCacheCalls: count(confirmed, t => t.usage.cachedPromptTokens != null),
      reasoningTokens: sum(confirmed.map(t => t.usage.reasoningTokens)),
      knownReasoningCalls: count(confirmed, t => t.usage.reasoningTokens != null),
      priced: usable.length, priceMinNanoCny: sum(usable.map(t => t.price.min)), priceMaxNanoCny: sum(usable.map(t => t.price.max)),
      pricedReplay: count(usable, t => t.source === 'replay'), bySource: bySource(confirmed),
      summedMs: Math.round(sum(local.map(t => t.durationMs)) * 100) / 100,
      measuredAttempts: count(local, t => t.durationMs != null),
      sdkBytes: sum(local.flatMap(t => t.dispatches.map(d => d.sdkBytes))),
      observedBytes: sum(local.flatMap(t => t.dispatches.map(d => d.bytes))),
      unresolved: local.filter(t => t.unverifiedBlock || !['settled', 'notDispatched'].includes(t.state))
        .map(t => ({ q: t.q, seq: t.end ?? t.lastObservation ?? t.seq ?? t.first,
          state: t.unverifiedBlock ? 'unverified_block' : t.state, tokens: t.tokens })),
    };
  });
  const mismatches = [];
  if (!partial) for (const p of purposes) {
    const expected = overview.purposes?.[p.purpose];
    if (!expected) continue;
    for (const k of ['attempts', 'dispatches', 'settled', 'totalTokens', 'promptTokens', 'completionTokens', 'cachedPromptTokens',
      'knownCacheCalls', 'reasoningTokens', 'knownReasoningCalls', 'priced', 'priceMinNanoCny', 'priceMaxNanoCny']) {
      if (p[k] !== expected[k]) mismatches.push(p.purpose + '.' + k);
    }
  }
  if (totals.totalTokens !== sum(purposes.map(p => p.totalTokens))) mismatches.push('purposes.totalTokens');
  const peak = maxRow(sends, 'bytes');
  const reported = maxRow(valid.map(a => ({ seq: a.end, q: a.q, prompt: a.usage.promptTokens })), 'prompt');
  const pressure = maxRow(budgets, 'projected');
  const replayed = count(sends, d => d.route === 'replay');
  const runStarts = runs.map(r => r.firstAt).filter(Number.isFinite);
  const runEnds = runs.map(r => r.lastAt).filter(Number.isFinite);
  const span = timings.length && runs.length === timings.length && runStarts.length === runs.length && runEnds.length === runs.length
    ? Math.max(...runEnds) - Math.min(...runStarts) : null;
  const repeatedBytes = sum(repeats.map(r => r.bytes));
  return {
    purposes, mismatches, bySource: bySource(valid),
    localStops: attempts.filter(t => t.localStop).map(t => ({ q: t.q, ...t.localStop })),
    peakBytes: peak ? { q: peak.q, seq: peak.forwarded ?? peak.seq, bytes: peak.bytes } : null,
    peakSettledPrompt: reported, peakProjection: pressure ? { seq: pressure.seq, projected: pressure.projected,
      available: pressure.available, action: pressure.action } : null,
    dispatches: { replayed, blocked: count(sends, d => d.blocked != null), forwarded: count(sends, d => d.forwarded != null),
      measured: count(sends, d => d.bytes != null), sdkRetries: count(sends, d => d.retryOf != null),
      runtimeRetries: count(attempts, t => t.retryOfIndex != null) },
    reads: { executions: reading.length, comparable: readsWithKey.length, repeats: repeats.length,
      returnedBytes: sum(reading.map(a => a.bytes)), uniqueBytes: sum(readsWithKey.map(a => a.bytes)) - repeatedBytes,
      repeatedBytes, afterCompression: count(repeats, r => r.afterCompression) },
    runs: { windowMs: span, closed: timings.length, count: runs.length,
      runningMs: sum(timings.map(r => r.activeMs)), awaitingApprovalMs: sum(timings.map(r => r.approvalMs)),
      unclassifiedMs: sum(timings.map(r => r.unknownMs)), maxSteps: maxRow(runs, 'steps')?.steps ?? null },
  };
}

// Link an observation only to an earlier recorded change on the same path.
// Version equality, visible extent and subsequent input are independent facts.
function fileHistory(actions, restores, requests, effects) {
  const history = [];
  const owners = group(actions.flatMap(a => a.changes.map(change => ({ action: a, change }))), c => c.change.seq);
  for (const [pathId, groupActions] of group(effects, c => c.pathId)) {
    let prior;
    const versions = [];
    const ids = new Set(groupActions.map(c => c.entry).filter(Boolean));
    for (const change of groupActions.slice().sort((a, b) => a.seq - b.seq)) {
      const reads = prior ? actions.filter(a => a.tool === 'read_file' && a.pathId === pathId
        && a.entered > prior.seq && a.error === false && a.observedAt && a.observedAt < change.seq) : [];
      const matchPrevious = !prior || prior.after == null || change.before == null ? null : prior.after === change.before;
      const candidates = owners.get(change.seq) ?? [];
      const source = candidates.length === 1 ? candidates[0].action : null;
      versions.push({ seq: change.seq, originQ: source?.originQ ?? source?.rootQ ?? null,
        parentProposal: source?.parentProposal ?? null, proposal: source?.seq, approval: source?.resolved, executor: source?.entered,
        receipt: source?.observedAt, before: change.before, after: change.after, bytes: change.bytes,
        sameBytesDifferentVersion: !!prior && prior.bytes != null && prior.bytes === change.bytes && prior.after != null
          && change.after != null && prior.after !== change.after, continuous: matchPrevious, matchesProposal: source ? candidates[0].change.match : null,
        interveningReads: reads.map(a => ({ receipt: a.observedAt, nextInput: a.nextReceiptQ,
          beforeProposal: !!source && !!a.nextReceiptQ && requests[a.nextReceiptQ - 1]?.seq < source.seq })) });
      prior = change;
    }
    for (const [i, v] of versions.entries()) {
      const upper = versions[i + 1]?.seq ?? Infinity;
      v.readbacks = actions.filter(a => a.tool === 'read_file' && (a.read?.pathId ?? a.pathId) === pathId
        && a.entered > v.seq && a.returned && a.returned < upper && a.execution === 'returned').map(a => {
        const same = a.read?.version && v.after ? a.read.version === v.after : null;
        const delivered = a.error === false && a.rawEqualsReceipt === true;
        return { returned: a.returned, receipt: a.observedAt, same, coverage: a.read?.coverage ?? 'unknown',
          source: a.read?.version ?? null, receiptPreserved: delivered,
          nextInput: delivered ? a.nextReceiptQ : null, boundary: delivered ? a.nextReceiptBoundary : null,
          afterRestore: restores.some(r => r.entry && ids.has(r.entry) && r.seq > v.seq && r.seq < a.entered) };
      });
    }
    history.push({ pathId, labels: uniq(groupActions.flatMap(a => a.path)), versions,
      restores: restores.filter(r => r.entry && ids.has(r.entry)).map(r => r.seq) });
  }
  return history;
}

function accounting(events, overview, partial) {
  const byAttempt = group(events, r => r.attemptId);
  const end = events.filter(r => r.kind === 'provider.finished');
  const pending = [...byAttempt.values()].filter(rows => rows.some(r => r.kind === 'provider.attempted' || r.kind === 'usage.observed')
    && !rows.some(r => r.kind === 'provider.finished'));
  const unresolved = pending.flatMap(rows => {
    const reports = rows.filter(r => r.kind === 'usage.observed');
    const known = reports.some(r => r.fields.conflicting) ? null : reports.at(-1)?.fields.usage?.totalTokens;
    return known == null ? [] : [known];
  });
  const present = k => count(events, x => x.kind === k || x.kind === 'capture.gap' && x.fields.lostKind === k);
  const tokens = state => end.filter(r => r.fields.usageState === state)
    .reduce((n, r) => n + (r.fields.usage?.totalTokens ?? 0), 0);
  const seen = {
    modelCalls: present('model.requested'), attempts: present('provider.attempted'), dispatches: present('transport.dispatched'),
    terminals: count(end, e => e.fields.validTerminal), pending: pending.length,
    settled: count(end, e => e.fields.usageState === 'settled'),
    totalTokens: tokens('settled'), provisionalTokens: tokens('provisional') + unresolved.reduce((a, b) => a + b, 0),
  };
  const issues = partial ? [] : Object.entries(seen).filter(([k, v]) => overview.overall[k] !== v).map(([k]) => k);
  const duplicates = [], missing = [];
  for (const rows of byAttempt.values()) {
    const terminals = rows.filter(row => row.kind === 'provider.finished');
    if (terminals.length > 1) duplicates.push(...terminals.map(seq));
    if (terminals.some(row => row.fields.usageState === 'settled' && !row.fields.validTerminal)) issues.push('bad_settlement');
    if (!rows.some(r => r.kind === 'provider.attempted')) missing.push(seq(rows[0]));
  }
  return { ...seen, duplicateEnds: duplicates, missingStarts: missing, mismatches: uniq(issues) };
}

// Associate host-side control events by durable identity. An automatic turn
// can finish while its goal is still active. An answer envelope can carry blanks.
function interactions(events, actions, runs, requests, reader) {
  const entered = group(actions.filter(a => a.run && a.call && a.entered), a => key(a.run, a.call));
  const findAction = r => {
    const candidates = (entered.get(key(r.runId, r.fields.call)) ?? []).filter(a =>
      a.entered < seq(r) && (!a.returned || a.returned > seq(r)) && (a.step == null || r.step == null || a.step === r.step));
    return candidates.length === 1 ? candidates[0] : null;
  };
  const controls = events.filter(r => r.kind === 'control.changed');
  const user = group(events.filter(r => r.kind === 'journal.link' && r.fields.type === 'message.user'), r => r.runId);
  const byRun = group(runs, r => r.run);
  const report = [];
  const allGoals = controls.filter(r => ['goal', 'goal_driver', 'goal_tool'].includes(r.fields.control));
  for (const [goal, groupRows] of group(allGoals, r => r.fields.goal)) {
    const history = [], rounds = [], operations = [], driver = [];
    const entries = new Map();
    for (const r of groupRows) {
      const f = r.fields, position = seq(r);
      if (f.control === 'goal') {
        history.push({ seq: position, revision: f.revision, status: f.status, used: f.used, limit: f.limit,
          remaining: f.remaining, objective: f.objective?.version ?? null, labels: reader.tags(f.objective),
          blockers: f.blockers, progress: f.progress, evidence: f.evidence, completed: f.completed });
      } else if (f.control === 'goal_driver') {
        driver.push({ seq: position, action: f.action, run: r.runId, round: f.round, status: f.status,
          attempt: f.attempt, reason: f.reason, delayMs: f.delayMs, used: f.used, limit: f.limit });
        if (f.action === 'continuation-submitted') {
          const record = byRun.get(r.runId);
          const run = record?.length === 1 ? record[0] : null;
          const message = user.get(r.runId);
          const origin = message?.length === 1 ? message[0] : null;
          const request = requests.find(q => q.q === run?.firstQ);
          const delivered = origin && request?.inputs.some(i => i.kind === 'journal_position' && i.source === seq(origin));
          const item = { seq: position, run: r.runId, round: f.round, basis: f.basisRevision ?? null,
            promptRevision: f.revisionInPrompt ?? null,
            promptFormat: f.revisionInPrompt === null ? 'no_revision' : f.revisionInPrompt == null ? 'unknown' : 'numbered',
            user: seq(origin), origin: origin?.fields.origin ?? null, firstQ: run?.firstQ ?? null,
            lastQ: run?.lastQ ?? null, promptLinked: !!delivered, boundary: delivered ? request.origin : null,
            end: null, outcome: null, runOutcome: run?.outcome ?? null };
          rounds.push(item);
          if (r.runId) entries.set(r.runId, entries.has(r.runId) ? null : item);
        }
        if (f.action === 'round-finished') {
          const round = entries.get(r.runId);
          if (round && round.round === f.round && !round.end) {
            round.end = position;
            round.outcome = f.status;
          }
        }
      } else {
        const a = findAction(r);
        const round = entries.get(r.runId);
        operations.push({ seq: position, run: r.runId, proposal: a?.seq ?? null, call: f.call, tool: a?.tool ?? null,
          originQ: a?.originQ ?? a?.rootQ ?? null, receipt: a?.observedAt ?? null,
          nextReceiptQ: a?.nextReceiptQ ?? null, action: f.action, expected: f.expected, actual: f.revision,
          outcome: f.outcome, code: f.code, submission: round?.seq ?? null,
          matchesPromptRevision: f.expected == null || round?.promptRevision == null ? null : eq(f.expected, round.promptRevision),
          snapshot: history.findLast(s => eq(s.revision, f.revision))?.seq ?? null });
      }
    }
    const last = history.at(-1);
    const control = driver.findLast(x => x.action !== 'round-finished');
    report.push({ goal, history, driver, rounds, operations, status: last?.status ?? 'unknown',
      revision: last?.revision ?? null, finalSnapshot: last?.seq ?? null, lastSignal: control?.action ?? null,
      lastSignalAt: control?.seq ?? null, used: last?.used ?? null, limit: last?.limit ?? null,
      remaining: last?.remaining ?? null, progress: last?.progress ?? null, evidence: last?.evidence ?? null });
  }
  const questions = [];
  const allQuestions = controls.filter(r => r.fields.control === 'question' && r.fields.question);
  for (const [question, rows] of group(allQuestions, r => r.fields.question)) {
    const first = rows[0], ask = rows.filter(r => r.fields.stage === 'asked');
    const resolved = rows.filter(r => r.fields.stage === 'resolved');
    const conflict = ask.length > 1 || resolved.length > 1 ||
      rows.some(r => !eq(r.runId, first.runId) || !eq(r.fields.call, first.fields.call)) ||
      (ask.length && ask[0] !== first) || (resolved.length && resolved[0] !== rows.at(-1));
    const start = conflict ? null : ask[0], end = conflict ? null : resolved[0];
    const action = conflict ? null : findAction(first);
    const f = fields(end);
    const total = first.fields.count ?? null;
    questions.push({ question, run: first.runId, call: first.fields.call, seq: seq(first), start: seq(start), end: seq(end),
      state: conflict ? 'conflict' : !start ? 'unlinked' : !end ? 'pending' : f.action,
      count: total, submitted: f.answers ?? null, filled: f.filled ?? null, unmatched: f.unmatched ?? null,
      duplicate: f.duplicate ?? null, waitMs: f.waitMs ?? null,
      declined: rows.filter(r => r.fields.stage === 'rejected').map(r => ({ seq: seq(r), reason: r.fields.reason })),
      proposal: action?.seq ?? null, originQ: action?.originQ ?? action?.rootQ ?? null,
      receipt: action?.observedAt ?? null, nextReceiptQ: action?.nextReceiptQ ?? null,
      nextReceiptBoundary: action?.nextReceiptBoundary ?? null });
  }
  return { goals: report, questions };
}

// SQLite assigns observations.seq across traces. A full session export has
// independent counts from the trace-filtered query. Keep only numeric order
// information for a sparse session. A cursor must never consult these totals.
function sessionOrder(bundle, events, through) {
  const m = bundle.manifest;
  if (m.scope !== 'session' || through !== m.through || !events.length) return;
  const o = bundle.overview;
  if (o.schemaVersion !== 1 || o.gaps.includes('window') || m.range?.after > 0) return;
  if (o.rows !== events.length || o.firstSeq !== events[0].traceSeq || o.through !== through
    || events.at(-1).traceSeq !== through || o.dropped !== 0 || o.removed !== 0 || o.inherited) return null;
  if (o.firstSeq === 1 && o.rows === through) return;
  if (!o.traceId || o.runId !== null || o.coverage !== 'recorded' || o.gaps.length
    || !Number.isSafeInteger(o.eventBytes) || o.eventBytes <= 0 || m.range?.next != null
    || m.range && (m.range.after !== 0 || m.range.target !== through)) return null;
  let last = 0;
  const jumps = [];
  for (const row of events) {
    const n = row.traceSeq;
    if (row.traceId !== o.traceId || row.schemaVersion !== 1 || !Number.isSafeInteger(n)
      || n <= last || row.kind === 'capture.gap') return null;
    if (last && n > last + 1) jumps.push([last, n]);
    last = n;
  }
  return { firstSeq: o.firstSeq, through, rows: o.rows, eventBytes: o.eventBytes, jumps };
}

/** Every claim uses only observations up to the chosen cursor, including the version references.
 * A partial view omits later outcomes and the final overview. */
export function diagnose(bundle, through = bundle.manifest.through) {
  const partial = through < bundle.manifest.through;
  const events = partial ? bundle.events.filter(e => e.traceSeq <= through) : bundle.events;
  const relevant = partial ? new Set() : null;
  if (relevant) {
    const visit = v => {
      if (!v || typeof v !== 'object') return;
      if (v.catalog) relevant.add(v.catalog);
      if (v.version && ['positions', 'reviewed', 'truncated'].includes(v.state)) relevant.add(v.detail ?? v.version);
      for (const child of Object.values(v)) visit(child);
    };
    for (const row of events) visit(row.fields);
  }
  const reader = evidenceReader(relevant ? { evidence: bundle.evidence.filter(x => relevant.has(x.version)) } : bundle);
  const ofKind = type => events.filter(e => e.kind === type);
  const business = type => events.filter(e => e.kind === 'journal.link' && e.fields.type === type);
  const boundariesSeen = boundaryRows(events);
  const suffixOK = partial || !bundle.overview.gaps?.some(g => ['corrupt','dropped','unavailable','unsupported'].includes(g));
  const after = suffixOK && bundle.manifest.scope === 'session' ? bundle.manifest.range?.after : null;
  const offsets = windowOrigins(events, after);
  const { requests, scans, lookup, detached } = makeRequests(boundariesSeen, reader, offsets);
  const stops = suffixOK ? confirmedLocalStops(events, through) : new Map();
  for (const attempt of [...requests.flatMap(q => q.tries), ...detached]) {
    if (attempt.state !== 'notDispatched') continue;
    const stop = stops.get(attempt.end);
    // Keep the provider's issue and error verbatim. A wrapper may return
    // provider_network even though it refused the only SDK dispatch locally.
    if (stop) {
      attempt.localStop = stop;
      attempt.source = 'blocked';
    } else if (attempt.issue !== 'preflight' || attempt.dispatches.length) attempt.unverifiedBlock = true;
  }
  const hooks = hookRuns(events);
  const actions = actionsOf(events, reader, requests, scans, hooks);
  markDeniedCopies(events, requests, actions);
  const { summaries, clips, argumentOnly, rolling } = summariesOf(events, reader, requests, scans, lookup, actions);
  const markers = markerHistory(reader, requests, scans, clips, actions, summaries);
  const totals = accounting(boundariesSeen, bundle.overview, partial);
  const budgets = ofKind('context.budget').map(row => {
    const v = row.fields;
    const answer = requests.find(q => q.purpose === 'answer' && eq(q.run, row.runId) && q.step === row.step && q.seq > row.traceSeq);
    return { seq: seq(row), run: row.runId, step: row.step, stage: v.stage, action: v.action, input: v.inputTokens,
      available: v.availableInputTokens, projected: v.projectedInput, tail: v.tailTokens, opaque: v.opaqueEstimate, history: v.historyRange,
      tailCounted: v.tailCounted, memory: v.memoryTokens, headroom: v.headroom, q: answer?.q ?? null,
      ...(v.recentReads ? { recentReads: v.recentReads } : {}),
      ...(v.readProgress ? { readProgress: v.readProgress } : {}),
      ...(v.readEvidence ? { readEvidence: v.readEvidence } : {}),
      ...(v.writeReceipts ? { writeReceipts: v.writeReceipts } : {}),
      ...(v.reportGuide ? { reportOnly: true } : {}),
      ...(v.reportGuide && v.readHistory ? { readHistory: v.readHistory } : {}),
      ...(v.reportGuide && v.closingReminder ? { closingReminder: v.closingReminder } : {}),
      ...(v.activeRequest ? { active: { state: v.activeRequest.state, tokens: v.activeRequest.tokens,
        limit: v.activeRequest.limit, count: v.activeRequest.positions?.length } } : {}),
      ...(v.calibration ? { correction: v.calibration.correction, rawInput: v.calibration.rawInput,
        previousActual: v.calibration.previousActual, previousRaw: v.calibration.previousRaw,
        ...(v.calibration.previousTransient ? { previousTransient: v.calibration.previousTransient } : {}),
        previousQ: lookup.get(v.calibration.previousCallId)?.q ?? null } : {}),
      prior: v.checkpoint, window: v.contextWindowTokens, output: v.reservedOutputTokens };
  });
  const runs = [...group(business('run.status'), r => r.runId)].map(([run, entries]) => {
    const first = entries[0], last = entries.at(-1);
    const answer = requests.filter(x => x.run === run && x.purpose === 'answer');
    const q = lookup.get(last.modelCallId), attempt = q?.tries.at(-1);
    const stop = attempt?.localStop;
    const refused = stop && last.fields.status === 'failed' && last.fields.error && last.fields.error === attempt.error
      && q.run === run && last.step === q.step && stop.end < seq(last);
    return { run, start: seq(first), end: seq(last), outcome: last.fields.status, reason: last.fields.reason,
      finish: last.fields.finish, error: last.fields.error, firstAt: first.fields.at, lastAt: last.fields.at, ...runTime(entries),
      ...(refused ? { localStop: { q: q.q, ...stop } } : {}),
      firstQ: answer[0]?.q, lastQ: answer.at(-1)?.q, steps: answer.length };
  });
  const final = runs.at(-1);
  const { goals, questions } = interactions(events, actions, runs, requests, reader);
  const locations = ofKind('context.sources').filter(e => e.fields.readLocations);
  const journal = locations.length ? originIndex(events).history : [];
  function references(row) {
    const hint = row.fields.readLocations;
    if (!Array.isArray(hint?.history)) return {};
    const links = [];
    for (const pair of hint.history) {
      if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(Number.isSafeInteger)) continue;
      const [proposal,receipt] = pair.map(p => journal[p]);
      if (proposal?.fields.type !== 'message.assistant' || receipt?.fields.type !== 'tool.finished'
        || !(proposal.traceSeq < receipt.traceSeq && receipt.traceSeq < row.traceSeq)
        || receipt.fields.error !== false || !proposal.fields.calls?.some(c =>
          c.tool === 'read_file' && eq(c.call, receipt.fields.call))) continue;
      links.push({ proposal:proposal.traceSeq, receipt:receipt.traceSeq });
    }
    return { locations: { count:hint.history.length, links, range:hint.range, tokens:hint.estimatedTokens } };
  }
  const instructions = ofKind('context.sources').map(row => ({
    seq: seq(row), run: row.runId, step: row.step, markers: reader.tags(row.fields.rendered), ...references(row),
    parts: (row.fields.sources ?? []).map(s => ({ kind: s.kind, tokens: s.estimatedTokens, status: s.selection,
      range: s.range, markers: reader.tags(s.text), memory: s.memory, truncated: count(s.items ?? [], x => x.truncated) })),
  }));
  const noteControls = ofKind('control.changed').filter(r => r.fields.control === 'memory');
  const withdrawals = group(noteControls.filter(r => r.fields.action === 'note_retracted'), r => r.fields.note);
  const memoryJobs = ofKind('memory.updated').map(row => {
    const v = row.fields, request = lookup.get(row.modelCallId);
    const q = request?.purpose === 'memory' && request.seq < seq(row) && !v.localOnly ? request : null;
    const withdrawnDuring = q ? (v.notes ?? []).flatMap(id => (withdrawals.get(id) ?? [])
      .filter(e => seq(e) > q.seq && seq(e) < seq(row)).map(seq)) : [];
    return { seq: seq(row), q: q?.q ?? null, requested: q?.seq ?? null, phase: v.phase, outcome: v.outcome, report: v.report,
      cause: v.cause, previous: v.previous, removed: v.removed, changed: v.changed, sources: v.sources?.length ?? null,
      noteCount: v.noteCount, limited: v.noteCount > (v.notes?.length ?? 0), withdrawnDuring,
      localOnly: v.localOnly, inputsCurrent: v.inputsCurrent, usageState: q?.tries.at(-1)?.state, tokens: q?.tries.at(-1)?.tokens };
  });
  const duplicate = ofKind('request.duplicate').map(row => ({
    seq: seq(row), run: row.runId, source: row.fields.source,
    laterStartsInRun: count(events, x => x.traceSeq > row.traceSeq && x.runId === row.runId
      && (x.kind === 'tool.executing' || x.kind === 'provider.attempted')),
  }));
  const steering = business('steering.queued').map(r => {
    const applied = business('message.user').find(m => m.traceSeq > r.traceSeq && eq(m.fields.request, r.fields.request));
    const labels = reader.tags(r.fields.content);
    const visible = applied && requests.find(x => x.seq > applied.traceSeq && x.purpose === 'answer'
      && (x.userInput.includes(r.fields.content?.version) || labels.some(label => x.visible.includes(label))));
    return { seq: seq(r), queued: r.journalSeq, applied: applied?.journalSeq ?? null,
      appliedSeq: seq(applied), q: visible?.q ?? null, step: visible ? visible.step + 1 : null, labels };
  });
  const resume = ofKind('session.resume').map(row => ({ seq: seq(row), run: row.runId, replayed: row.fields.replayed,
    externalEffect: row.fields.externalEffect, reason: row.fields.reason }));
  const restores = ofKind('tool.effect').filter(e => e.fields.stage?.startsWith('restore_')).map(e => ({
    seq: seq(e), stage: e.fields.stage, checkpoint: e.fields.checkpoint, entry: e.fields.entry, version: e.fields.version, force: e.fields.force,
    conflicts: e.fields.conflicts?.length ?? 0, matchesOriginal: e.fields.version != null
      ? actions.some(a => a.changes.some(c => c.entry === e.fields.entry && eq(c.before, e.fields.version))) : null }));
  const counts = {
    matchedAnswers: count(requests, q => q.delivery?.state === 'answer_matched'),
    linkedProposals: count(actions, a => a.originQ != null || a.rootQ != null),
    modelProposals: count(actions, a => !a.child), programProposals: count(actions, a => a.child),
    childStarts: business('tool.subcall.started').length, childReceipts: business('tool.subcall.finished').length,
    assistant: business('message.assistant').length, proposed: actions.length, started: business('tool.started').length + business('tool.subcall.started').length,
    executed: ofKind('tool.executing').length, returned: ofKind('tool.returned').length, receipts: business('tool.finished').length + business('tool.subcall.finished').length,
    approvals: business('approval.requested').length, denied: count(actions, a => a.approval === 'denied'),
    superseded: count(actions, a => a.execution === 'superseded'), effects: count(ofKind('tool.effect'), x => x.fields.stage === 'changed'),
    recovered: count(ofKind('journal.link'), r => r.fields.source === 'recovered'), hooks: ofKind('hook.finished').length,
    reports: ofKind('usage.observed').length,
    answer: count(requests, r => r.purpose === 'answer'), summary: count(requests, r => r.purpose === 'summary'),
    memory: count(requests, r => r.purpose === 'memory'), storedCompactions: count(summaries, c => c.replaced === true),
  };
  const repeats = [], changedReads = [];
  const priorReads = new Map(), sameRequest = new Map();
  const effects = ofKind('tool.effect').filter(r => r.fields.stage === 'changed').map(r => changeDetails(r, reader));
  for (const a of actions) {
    if (a.tool !== 'read_file' || !a.pathId || !a.content || !a.entered || a.error !== false) continue;
    const key = a.pathId + '/' + a.content;
    const prior = priorReads.get(key);
    if (prior) repeats.push({ seq: a.observedAt, previous: prior.observedAt, path: a.path, bytes: a.bytes,
      version: a.content, afterCompression: summaries.some(s => s.replaced && s.terminal > prior.observedAt
        && s.terminal < a.seq), nextReceiptQ: a.nextReceiptQ });
    priorReads.set(key, a);
    if (!a.prepared || !a.observedAt) continue;
    const input = a.pathId + '/' + a.prepared;
    const old = sameRequest.get(input);
    // Never order overlapping calls or compare different ranges as revisions.
    if (old && old.observedAt < a.entered && old.content !== a.content) {
      changedReads.push({ seq: a.observedAt, previous: old.observedAt, path: a.path, pathId: a.pathId, prepared: a.prepared,
        from: old.content, to: a.content, priorQ: old.nextReceiptQ, nextQ: a.nextReceiptQ,
        changedBetween: effects.filter(c => c.pathId === a.pathId && c.seq > old.observedAt && c.seq < a.entered).map(c => c.seq) });
    }
    if (!old || old.observedAt < a.observedAt) sameRequest.set(input, a);
  }
  const load = workload(requests, detached, actions, repeats, budgets, runs, totals, bundle.overview, partial);
  const files = fileHistory(actions, restores, requests, effects);
  const anomalies = [];
  const flag = (code, where, related = []) => anomalies.push({ code, seq: where, evidence: uniq(related.filter(x => x != null)).sort((a, b) => a - b) });
  const mismatch = new Set();
  for (const q of requests) if (q.guidance?.missing.length) {
    const key = JSON.stringify([q.run, q.guidance.missing]);
    if (!mismatch.has(key)) flag('unavailable_tool_hint', q.seq, [q.guidance.source]);
    mismatch.add(key);
  }
  const revisits = readbackRevisits(requests, actions, events);
  for (const r of revisits) flag('reads_after_verified_write', r.trigger,
    [r.first, ...r.writes.flatMap(w => [w.change,w.read])]);
  const blockedWrites = repeatedBlockedWrites(actions, requests, events);
  for (const r of blockedWrites) flag('same_write_blocked_twice', r.trigger,
    [r.before.seq, r.before.decision, r.before.receipt, r.before.confirmed, r.direct[0]?.wire,
      r.after.seq, r.after.decision, r.after.receipt].filter(s => s !== r.trigger));
  const rereads = rereadsAfterCuts(events, requests, summaries, actions);
  for (const r of rereads) if (r.items.length >= 2) {
    // Don't reveal a later reread while stepping through the earlier cut.
    const firstTwo = [...r.items].sort((a,b) => a.again - b.again).slice(0,2);
    r.trigger = firstTwo[1].again;
    flag('batch_reread_after_cut', r.trigger,
      [r.terminal, r.wire, firstTwo[0].again, ...firstTwo.map(i => i.prior)]);
  }
  const continued = resumedUsers(boundariesSeen, requests, summaries);
  const shifts = memoryShifts(boundariesSeen, requests);
  for (const s of shifts) if (s.retained.length) {
    flag('memory_change_with_history', s.wire, [s.from.source, s.to.source, s.request, ...s.retained.map(m => m.source)]);
  }
  for (const c of continued) if (c.state === 'no_user_role') {
    flag('active_user_omitted', c.seq, [...c.source, c.summary, c.budget, c.request]);
  }
  for (const goal of goals) {
    for (const item of goal.operations) if (item.code === 'GOAL_REVISION_CONFLICT') {
      flag('goal_revision_conflict', item.seq, [item.submission, item.snapshot, item.proposal, item.receipt]);
    }
    for (const item of goal.driver) {
      if (item.action === 'budget-exhausted') flag('goal_budget_exhausted', item.seq, [
        goal.history.findLast(h => h.seq < item.seq)?.seq,
        goal.rounds.findLast(r => r.end && r.end < item.seq)?.end,
      ]);
      if (item.action === 'retry-scheduled') flag('goal_retry_scheduled', item.seq,
        [goal.rounds.findLast(r => r.end && r.end < item.seq)?.end]);
    }
  }
  for (const item of questions) {
    if (item.state === 'conflict' || item.state === 'unlinked') flag('unlinked_question', item.seq);
    for (const failure of item.declined) flag('question_reply_rejected', failure.seq, [item.start]);
    if (item.state !== 'answer') continue;
    if (item.unmatched || item.duplicate || item.filled === 0) flag('question_reply_mismatch', item.end, [item.start, item.receipt]);
    else if (item.filled != null && item.filled < item.count) flag('question_partly_answered', item.end, [item.start, item.receipt]);
  }
  for (const job of memoryJobs) {
    if (job.withdrawnDuring.length && job.outcome === 'stored')
      flag('memory_withdrawn_committed', job.seq, [job.requested, ...job.withdrawnDuring]);
    if (job.report === 'updated' && job.outcome !== 'stored') flag('memory_update_overstated', job.seq, [job.requested]);
    if (job.report === 'superseded') flag('memory_superseded', job.seq, [job.requested, ...job.withdrawnDuring]);
    if (job.outcome === 'failed') flag('memory_failure', job.seq, [job.requested]);
    if (!job.localOnly && !job.q) flag('unlinked_memory', job.seq);
  }
  for (const snapshot of instructions) for (const part of snapshot.parts) {
    if (!part.memory || !['stale', 'source_missing'].includes(part.memory.state)) continue;
    flag(part.memory.summarySelected ? 'stale_memory_selected' : 'stale_memory_withheld', snapshot.seq);
  }
  for (const r of changedReads) flag(r.changedBetween.length ? 'read_after_change' : 'changed_receipt', r.seq,
    [r.previous, ...r.changedBetween]);
  for (const q of requests) if (q.delivery?.state === 'answer_differs')
    flag('answer_differs', q.delivery.assistant, [q.seq, q.delivery.terminal]);
  for (const a of detached) flag('unlinked_attempt', a.first, a.events.slice(1));
  for (const file of files) for (const [i, v] of file.versions.entries()) {
    if (v.proposal == null) flag('unlinked_effect', v.seq);
    for (const r of v.readbacks) if (r.same === false && !r.afterRestore)
      flag('readback_changed', r.returned, [v.seq, r.receipt]);
    if (v.sameBytesDifferentVersion) flag('same_size_new_version', v.seq, [file.versions[i - 1].seq, v.approval]);
    if (v.continuous === false && !file.restores.some(seq => seq > file.versions[i - 1].seq && seq < v.seq))
      flag('version_discontinuity', v.seq, [file.versions[i - 1].seq]);
  }
  for (const run of runs) if (run.clockIssue) flag('clock_regression', run.end, [run.start]);
  for (const row of events) {
    const v = row.fields;
    if (row.kind === 'capture.gap') flag('capture_gap', seq(row));
    if (row.kind === 'provider.finished') {
      if (v.usageState === 'notDispatched' && !stops.has(seq(row))
        && (v.issue !== 'preflight' || v.dispatches !== 0)) flag('unverified_block', seq(row));
      if (v.issue && v.issue !== 'guard_blocked') flag('provider_' + v.issue, seq(row));
      if (v.finish === 'length') {
        flag('output_limit', seq(row));
        if (v.validTerminal === true && v.usageState === 'settled' && v.contentChars === 0
          && v.slots?.length === 0 && v.usage?.completionTokens > 0
          && v.usage.reasoningTokens === v.usage.completionTokens) flag('reasoning_only_limit', seq(row));
        if (row.purpose === 'summary') flag('incomplete_summary', seq(row));
      }
      if (v.usageState === 'conflicting') flag('usage_conflict', seq(row));
      if (v.usageState === 'missing' && v.dispatches > 0) flag('missing_usage', seq(row));
    }
  }
  for (const q of requests) for (const attempt of q.tries) {
    if (attempt.end != null) continue;
    const restart = resume.find(r => r.seq > attempt.seq && eq(r.run, q.run));
    if (restart) flag('interrupted_attempt', restart.seq,
      [q.seq, attempt.seq, attempt.lastObservation ?? attempt.dispatches.at(-1)?.header]);
  }
  for (const q of requests) for (const attempt of q.tries) for (const d of attempt.dispatches) {
    if (d.blocked) {
      const other = [d.forwarded, d.header].filter(n => n != null);
      if (!other.length) flag('local_block', d.blocked, [d.seq]);
      else {
        const trigger = Math.max(d.blocked, Math.min(...other));
        flag('conflicting_block', trigger, [d.seq, d.blocked, ...other].filter(n => n !== trigger));
      }
    }
    const f = d.forwarding;
    if (f && ['changed', 'count_changed'].includes(f.state)) {
      const expected = d.transform === 'workspace_normalized' && f.state === 'changed'
        && f.changes.every(c => c.parts.every(p => ['content', 'parts', 'proposals', 'opaque_length'].includes(p)));
      if (!expected) flag(d.transform != null ? 'forwarding_conflict' : 'forwarded_input_changed', f.after, [f.before]);
    }
    if (d.encoding?.state === 'count_changed') flag('sdk_message_count_changed', d.seq, [q.seq]);
  }
  for (const b of budgets) if (b.projected > b.available) {
    if (b.stage === 'before' && b.action === 'compact') continue;
    // A request projection is neither a rejection nor evidence of dispatch.
    // The budget decision and an observed SDK dispatch can even conflict.
    if (b.action === 'reject') flag('projected_overflow_blocked', b.seq);
    const answer = requests[b.q - 1];
    const dispatch = answer?.tries.flatMap(t => t.dispatches).find(d => d.seq > answer.seq);
    if (dispatch) flag('projected_overflow_sent', dispatch.seq, [b.seq, answer.seq]);
  }
  for (const a of actions) {
    for (const h of a.hooks) {
      if (h.event !== 'PreToolUse' || h.mode !== 'sync' || h.blocked !== false || !['timeout', 'error'].includes(h.outcome)) continue;
      const allowed = a.decisions.find(d => d.stage === 'pre_hook' && d.seq > h.end && d.outcome === 'allow');
      if (allowed) flag('pre_hook_error_continued', allowed.seq, [h.start, h.end, a.prompted, a.resolved, a.entered, ...a.changes.map(c => c.seq)]);
    }
    if (a.child && !a.parentProposal) flag('unlinked_child', a.seq, [a.entered, a.observedAt]);
    if (a.child && a.error === true && a.parentError === false)
      flag('parent_succeeded_child_error', a.parentReceipt, [a.seq, a.resolved, a.observedAt]);
    if (a.child && a.changes.length && a.parentError === true)
      flag('parent_failed_after_effect', a.parentReceipt, [a.seq, a.resolved, ...a.changes.map(c => c.seq)]);
    if (a.approval === 'denied' && a.entered) flag('denied_but_entered', a.entered, [a.resolved]);
    if (a.deniedCopies?.length) flag('denied_arguments_retained', a.deniedCopies[0].seq, [a.seq, a.resolved]);
    if (a.execution === 'threw' && a.changes.some(c => c.seq < a.returned))
      flag('changed_before_throw', a.returned, [a.entered, ...a.changes.filter(c => c.seq < a.returned).map(c => c.seq)]);
    if (a.execution === 'no_return') flag('unconfirmed_execution', a.entered, [a.observedAt]);
    if (a.returned && a.observedAt > a.returned && a.entered && a.entered < a.returned
      && Number.isFinite(a.elapsedMs) && a.elapsedMs >= 0 && Number.isFinite(a.returnToJournalMs)
      && a.returnToJournalMs > 30 && a.returnToJournalMs > a.elapsedMs * 2) {
      const delivery = a.decisions.filter(d => d.stage === 'delivery');
      if (delivery.length === 1 && delivery[0].seq > a.observedAt)
        flag('longer_wait_than_execution', delivery[0].seq, [a.entered, a.returned, a.observedAt]);
    }
    for (const [stage, choices] of group(a.decisions, d => d.stage)) {
      if (['pre_hook', 'permission', 'prepare'].includes(stage) && choices.length > 1)
        flag('repeated_' + stage, choices[1].seq, choices.map(d => d.seq));
    }
  }
  for (const h of hooks) {
    if (!h.end) flag('hook_unconfirmed', h.seq);
    if (h.stored === false) flag('hook_store_failure', h.end, [h.start]);
    if (h.mode === 'async' && (h.requestedBlock || h.outcome === 'error' || h.outcome === 'timeout'))
      flag('hook_async_observation', h.end, [h.start]);
  }
  for (const s of summaries) for (const edge of s.cuts)
    if (edge.boundary === 'scalar') flag('summary_mid_line', edge.seq, [s.seq]);
  for (const s of summaries) if (s.size && !s.size.checks) flag('summary_size_inconsistent', s.size.seq, [s.terminal]);
  for (const summary of summaries) for (const out of summary.outputs) {
    if (!out.detected) continue;
    flag('summary_transcript_syntax', out.seq);
    if (out.discarded && out.reason === 'unverified_exchange') flag('summary_exchange_refused', out.seq);
    for (const item of out.claims) {
      if (item.form !== 'call') continue;
      if (item.inInput === false) flag('summary_new_tool_line', out.seq, item.links.map(l => l.proposal));
      if (item.observation === 'denial_conflict')
        flag('summary_conflicts_with_denial', out.seq, item.links.flatMap(l => [l.proposal, l.resolved]));
    }
  }
  for (const a of argumentOnly) if (a.decision === 'denied')
    flag('denied_argument_only', a.seq, [a.proposal, a.decisionSeq, a.segmentSeq]);
  for (const c of clips) if (c.removed.length) flag('removed_before_summary', c.seq, [c.sourceSeq]);
  const gaps = partial ? ['cursor_restricted'] : [...bundle.overview.gaps];
  if (detached.length || anomalies.some(a => a.code === 'unlinked_effect' || a.code === 'unlinked_child')) gaps.push('unlinked_records');
  if (reader.warnings.size) gaps.push(...reader.warnings);
  if (load.mismatches.length || totals.mismatches.length || totals.duplicateEnds.length) gaps.push('ledger_inconsistent');
  const boundaries = ofKind('control.changed').filter(r => r.fields.control === 'runtime').map(r => ({
    seq: seq(r), process: r.processInstanceId, stage: r.fields.stage, cursor: r.fields.cursor,
    lastPosition: r.fields.lastPosition, checkpoint: r.fields.checkpoint,
  }));
  const processes = [];
  for (const r of events) if (r.processInstanceId !== processes.at(-1)?.process) {
    processes.push({ seq: seq(r), process: r.processInstanceId, run: r.runId });
  }
  const order = partial ? undefined : sessionOrder(bundle, events, through);
  return {
    version: 1, through, partial, captured: events.length, scope: bundle.manifest.scope, gaps: uniq(gaps),
    ...(order === undefined ? {} : { sessionOrder: order }),
    reviewed: reader.labels.length, inherited: ofKind('session.forked').length > 0, processes,
    outcome: final?.outcome ?? summaries.at(-1)?.result ?? 'unknown',
    runs, totals, counts, workload: load, files, resume, boundaries, duplicate, steering, budgets, instructions, goals, questions, continued, shifts, rereads, blockedWrites, revisits,
    requests, detached, actions, hooks, memoryJobs, clips, rolling, summaries, markers, argumentOnly, restores, repeats, changedReads,
    anomalies: anomalies.sort((a, b) => a.seq - b.seq),
    limitations: ['no_inference_about_private_reasoning', 'no_remote_effect_guarantee', 'no_billing_confirmation',
      ...(reader.labels.length ? [] : ['no_marker_scope']), ...(gaps.length ? ['partial_evidence'] : [])],
  };
}
