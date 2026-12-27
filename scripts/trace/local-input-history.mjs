import { confirmedLocalStops } from './diagnose.mjs';

/**
 * On-demand in a private recording only. Bytes here are compact JSON of
 * individual messages. They are neither billed tokens nor unique facts.
 * Keep message keys only for this call. Return counts and coordinates.
 */
export function localInputHistory(rows, report, current) {
  const blank = () => ({ records: [], skipped: [], limited: false, incomplete: false });
  const result = blank();
  const limit = () => { throw Error('limit'); };
  const broken = () => { throw Error('invalid'); };
  const bytes = new TextEncoder();
  const size = text => bytes.encode(text).length;
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  const own = (map, key, value) => { if (map.has(key)) broken(); map.set(key, value); };
  const events = new Map(), saved = new Map();
  const groups = new Map();
  let remaining = 32 * 1024 * 1024, messagesLeft = 131072;

  // Equal text is a candidate. A concrete history position, call and
  // matching version are needed to identify an actual tool receipt.
  const actions = new Map();
  function receiptAt(q, i, raw, unique) {
    const m = q.inputs?.[i], a = actions.get(m?.source);
    if (!a || a.child || a.execution === 'id_reused' || !a.call || !a.content || !a.run
      || typeof a.error !== 'boolean' || !valid(m?.journal) || m.journal !== a.journalResult
      || m.kind !== 'journal_position' || m.position !== i || m.role !== 'tool'
      || q.inputs.length !== events.get(q.wire).fields.messages.length
      || m.call !== a.call || m.version !== a.content || raw.call !== m.call
      || unique.get(raw.call) !== 1 || raw.content?.version !== m.version
      || !(a.seq < a.observedAt && a.observedAt < q.seq)) return null;
    const entry = events.get(m.source);
    if (entry?.kind !== 'journal.link' || entry.journalSeq !== m.journal
      || entry.runId !== a.run || entry.fields.type !== 'tool.finished'
      || entry.fields.call !== m.call || entry.fields.error !== a.error
      || entry.fields.content?.version !== m.version) return null;
    return m.source;
  }
  function relation(record, source, point) {
    const before = actions.get(source.receipt), after = actions.get(point.receipt);
    if (!before || !after) return 'unknown';
    if (source.receipt === point.receipt) { record.carried++; return 'same'; }
    record.distinct++;
    if (after.error === true) { record.errors++; return 'error'; }
    const wholeRead = a => a.tool === 'read_file' && a.execution === 'returned' && a.error === false
      && a.read?.coverage === 'whole' && a.read.exactUtf8 === true && a.pathId && a.read.pathId === a.pathId && a.read.version
      && a.rawEqualsReceipt && a.entered && a.entered < a.returned && a.returned < a.observedAt;
    if (wholeRead(before) && wholeRead(after) && before.observedAt < after.entered
      && before.pathId === after.pathId && before.read.version === after.read.version
      && valid(before.read.bytes) && before.read.bytes === after.read.bytes) {
      record.readAgain++;
      return 'read';
    }
    return 'other';
  }

  // This is evidence of a controlled local forward only. It never
  // establishes remote acceptance, a usable response or settled usage.
  let edges;
  function failedForward(q, t, route, start, wire, end) {
    if (q.origin !== 'forwarded' || !['guarded','replay'].includes(t.source)
      || t.terminal !== false || !['missing','provisional'].includes(t.state)
      || !route?.id || route.route !== t.source || wire?.fields.route !== t.source
      || end?.fields.validTerminal !== false || end.fields.usageState !== t.state
      || !t.issue || t.issue !== end.fields.issue || end.fields.dispatches !== 1 || end.fields.blocks !== 0
      || !q.run || !start?.modelCallId || !(q.seq < t.seq && t.seq < route.seq && route.seq < q.wire)) return;
    const attempt = events.get(t.seq), sent = events.get(route.seq);
    const header = events.get(route.header), failure = events.get(route.failure?.seq);
    if (attempt?.kind !== 'provider.attempted' || sent?.kind !== 'transport.dispatched'
      || attempt.attemptId !== t.id || sent.dispatchId !== route.id || route.forwarded !== q.wire
      || sent.fields.bytes !== route.sdkBytes || wire.fields.bytes !== route.bytes
      || !valid(route.bytes) || !valid(route.sdkBytes) || end.fields.status !== route.status) return;
    if (route.header != null) {
      if (header?.kind !== 'transport.headers' || !(q.wire < route.header && route.header < t.end)
        || !valid(route.status) || header.fields.status !== route.status) return;
    }
    if (route.failure != null && (failure?.kind !== 'transport.failure'
      || !((route.header ?? q.wire) < route.failure.seq && route.failure.seq < t.end))) return;
    if (!header && !failure) return;
    if (!edges) {
      edges = new Map();
      for (const e of events.values()) {
        if (!e.modelCallId || !['model.requested','provider.attempted','transport.dispatched',
          'transport.forwarded','transport.blocked','transport.headers','transport.failure','provider.finished'].includes(e.kind)) continue;
        if (!edges.has(e.modelCallId)) edges.set(e.modelCallId, []);
        edges.get(e.modelCallId).push(e);
      }
    }
    const chain = [start, attempt, sent, wire, header, failure, end].filter(Boolean);
    const observed = edges.get(start.modelCallId);
    if (observed?.length !== chain.length || chain.some((e,i) => observed[i] !== e
      || e.runId !== q.run || e.step !== q.step || e.purpose !== q.purpose
      || i > 0 && e.attemptId !== t.id || i > 1 && e.dispatchId !== route.id)) return;
    return { q:q.q, end:t.end, wire:q.wire, purpose:q.purpose, boundary:q.origin, replay:t.source === 'replay',
      state:t.state, header:header?.traceSeq ?? null, failure:failure?.traceSeq ?? null };
  }
  function sameShape(m, v) {
    return v && m && v.role === m.role && ['system','user','assistant','tool'].includes(m.role)
      && (m.reasoning_content == null || typeof m.reasoning_content === 'string')
      && (m.reasoning_content?.length ?? 0) === (v.opaqueChars ?? 0)
      && (m.content == null ? m.role === 'assistant' && v.content == null
        : typeof m.content === 'string' && m.content.length === v.content?.chars && size(m.content) === v.content.bytes);
  }

  function inspect(q, t) {
    const [route] = t.dispatches;
    const start = events.get(q.seq), end = events.get(t.end), wire = events.get(q.wire);
    const row = saved.get(t.end), value = row?.saved;
    const settled = t.terminal === true && t.state === 'settled' && end?.fields.validTerminal === true;
    const unconfirmed = !settled && failedForward(q, t, route, start, wire, end);
    if ((!settled && !unconfirmed)
      || t.dispatches.length !== 1 || route.blocked
      || !['official', 'guarded', 'replay'].includes(t.source)
      || start?.kind !== 'model.requested' || end?.kind !== 'provider.finished'
      || !end.modelCallId || end.modelCallId !== start.modelCallId || end.purpose !== q.purpose
      || !wire || wire.fields.format !== 'chat_completions' || !Array.isArray(wire.fields.messages)
      || wire.modelCallId !== end.modelCallId || wire.attemptId !== t.id || !t.id || end.attemptId !== t.id
      || !end.dispatchId || wire.dispatchId !== end.dispatchId || route.id !== wire.dispatchId
      || !['sdk', 'forwarded'].includes(q.origin)
      || !(q.seq < q.wire && q.wire < t.end && t.end <= report.through)
      || (q.origin === 'sdk' ? wire.kind !== 'transport.dispatched' || route.seq !== q.wire
        : wire.kind !== 'transport.forwarded' || route.forwarded !== q.wire)) return 'boundary';
    if (!value || row.purpose !== q.purpose || value.state !== (unconfirmed ? 'failed' : 'ended') || value.inputs?.length !== 1) return 'recording';
    const [input] = value.inputs;
    if (input.seq !== q.wire || input.source !== q.origin || typeof input.body !== 'string') return 'recording';
    if (input.body.length > 2 * 1024 * 1024) limit();
    const length = size(input.body);
    if (length > 2 * 1024 * 1024 || (remaining -= length) < 0) limit();
    if (length !== wire.fields.bytes) return 'format';
    let request;
    try { request = JSON.parse(input.body); } catch { return 'format'; }
    const messages = request?.messages;
    if (!Array.isArray(messages) || !messages.length || messages.length !== wire.fields.messages.length
      || JSON.stringify(request) !== input.body) return 'format';
    if ((messagesLeft -= messages.length) < 0) limit();
    if (unconfirmed) {
      if (messages.some((m,i) => !sameShape(m, wire.fields.messages[i]))) return 'format';
      // Do not touch any seen/receipt map or copy a provisional count.
      return { q:q.q, why:'boundary', unconfirmed };
    }
    const usage = t.usage;
    if (!valid(usage?.promptTokens) || !valid(usage?.completionTokens)
      || usage.totalTokens !== usage.promptTokens + usage.completionTokens) return 'usage';
    const cache = usage.cachedPromptTokens;
    const record = {
      q: q.q, end: t.end, wire: q.wire, purpose: q.purpose, boundary: q.origin,
      replay: t.source === 'replay', prompt: usage.promptTokens, total: usage.totalTokens,
      cached: valid(cache) && cache <= usage.promptTokens ? cache : null,
      messages: messages.length, bytes: 0, repeated: 0, repeatedBytes: 0,
      tools: 0, repeatedTools: 0, exactTools: 0,
      carried: 0, distinct: 0, errors: 0, readAgain: 0, examples: [], receipts: [],
    };
    // Don't mix observed SDK dispatches and controlled forwards.
    if (!groups.has(q.origin)) groups.set(q.origin, { seen: new Map(), receipts: new Map() });
    const { seen, receipts } = groups.get(q.origin);
    const pending = [], unique = new Map(), rawIds = new Map();
    for (const m of messages) if (m?.role === 'tool' && m.tool_call_id)
      rawIds.set(m.tool_call_id, (rawIds.get(m.tool_call_id) ?? 0) + 1);
    for (const v of wire.fields.messages) if (v?.role === 'tool' && v.call) unique.set(v.call, (unique.get(v.call) ?? 0) + 1);
    for (const [i, m] of messages.entries()) {
      const v = wire.fields.messages[i];
      if (!sameShape(m,v)) return 'format';
      const full = JSON.stringify(m), n = size(full);
      const previous = seen.get(full);
      record.bytes += n;
      if (previous) { record.repeated++; record.repeatedBytes += n; }
      const point = { q: q.q, position: i + 1, wire: q.wire };
      const receipt = m.role === 'tool' && m.content ? m.content : null;
      if (receipt !== null) {
        record.tools++;
        point.receipt = typeof m.tool_call_id === 'string' && rawIds.get(m.tool_call_id) === 1
          ? receiptAt(q, i, v, unique) : null;
        if (point.receipt) record.receipts.push(point);
        const source = previous ?? receipts.get(receipt);
        if (source) {
          record.repeatedTools++;
          if (previous) record.exactTools++;
          const match = relation(record, source, point);
          if (record.examples.length < 8) {
            record.examples.push({ from: source, to: point, whole: !!previous, match });
          }
        }
      }
      pending.push({ full, point, receipt });
    }
    // A same-request duplicate is not a match to an earlier request.
    // A rejected candidate can never seed a later result.
    for (const { full, point, receipt } of pending) {
      seen.set(full, point);
      if (receipt !== null) receipts.set(receipt, point);
    }
    result.records.push(record);
    return null;
  }

  try {
    if (!valid(report.through) || !valid(report.captured)
      || report.gaps.some(g => ['corrupt', 'dropped', 'unavailable'].includes(g))) broken();
    if (report.captured > 131072 || report.requests.length > 8192) limit();
    let last = 0;
    for (const e of current) {
      if (e.traceSeq > report.through) continue;
      if (e.kind === 'capture.gap' || !valid(e.traceSeq) || e.traceSeq <= last) broken();
      last = e.traceSeq;
      own(events, last, e);
      if (events.size > 131072) limit();
    }
    if (events.size !== report.captured) broken();
    for (const row of rows) {
      if (row.seq > report.through) continue;
      if (saved.size >= 8192) limit();
      own(saved, row.seq, row);
    }
    if (report.actions?.length > 8192) limit();
    for (const a of report.actions ?? []) if (a.observedAt && events.has(a.observedAt)) {
      actions.set(a.observedAt, actions.has(a.observedAt) ? null : a);
    }
    let latest = 0, stops;
    for (const [i, q] of report.requests.entries()) {
      if (q.q !== i + 1 || !valid(q.seq) || q.seq > report.through) broken();
      if (!['answer', 'summary'].includes(q.purpose)) continue;
      // Keep all non-comparable rows in skipped for older range consumers.
      // A verified local refusal belongs neither to input reuse nor to gaps.
      const [t] = q.tries;
      if (t?.localStop) {
        stops ??= confirmedLocalStops([...events.values()], report.through);
        const block = stops.get(t.end), route = t.dispatches[0], row = saved.get(t.end), data = row?.saved;
        if (block && Object.entries(block).every(([k, v]) => t.localStop[k] === v)
          && q.tries.length === 1 && t.dispatches.length === 1 && q.origin === 'blocked'
          && t.state === 'notDispatched' && t.issue === 'guard_blocked' && t.terminal === false && !t.usage
          && events.get(q.seq).purpose === q.purpose && events.get(q.seq).step === q.step && events.get(q.seq).runId === q.run
          && block.request === q.seq && block.attempt === t.seq && block.wire === q.wire && route.seq === q.wire
          && block.stop === route.blocked && block.reason === route.reason && !route.header && !route.forwarded
          && events.get(t.end).attemptId === t.id && events.get(q.wire).dispatchId === route.id
          && row?.purpose === q.purpose && data?.state === 'failed' && data.inputs === undefined
          && data.content === '' && data.reasoning_content === '' && Array.isArray(data.tools) && !data.tools.length) {
          result.skipped.push({ q: q.q, why: 'blocked', ...block });
          continue;
        }
      }
      const why = q.tries.length !== 1 ? 'attempt' : inspect(q, q.tries[0]);
      if (why) result.skipped.push(typeof why === 'string' ? { q: q.q, why } : why);
      else {
        // Request and response orders must agree. A row finishing late
        // cannot serve as an earlier input to another request.
        if (latest >= q.seq) broken();
        latest = q.tries[0].end;
      }
    }
    return result;
  } catch (e) {
    return { ...blank(), incomplete: true, limited: e?.message === 'limit' };
  }
}

/** Select the counting window only after matching against the earlier
 * page, including any explicitly replayed prefix on the same boundary. */
export function inputHistoryRange(history, first, last, includeReplay = false) {
  if (history.incomplete || !Number.isSafeInteger(first) || !Number.isSafeInteger(last)
    || first < 1 || last < first) return null;
  const inRange = r => first <= r.q && r.q <= last;
  const visible = history.records.filter(inRange);
  const data = visible.filter(r => includeReplay || !r.replay);
  const sum = key => data.reduce((n, v) => n + v[key], 0);
  const max = data.reduce((best, r) => !best || r.prompt > best.prompt ? r : best, null);
  const cachedCalls = data.filter(r => r.cached != null).length;
  return {
    data, first, last, skipped: history.skipped.filter(inRange), replay: visible.filter(r => r.replay).length,
    prompt: sum('prompt'), total: sum('total'), cached: cachedCalls ? sum('cached') : null, cachedCalls,
    peak: max ? { q: max.q, prompt: max.prompt } : null,
    messages: sum('messages'), bytes: sum('bytes'), repeated: sum('repeated'), repeatedBytes: sum('repeatedBytes'),
    tools: sum('tools'), repeatedTools: sum('repeatedTools'), exactTools: sum('exactTools'),
    carried: sum('carried'), distinct: sum('distinct'), errors: sum('errors'), readAgain: sum('readAgain'),
  };
}
