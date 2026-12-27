import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { diagnose } from './diagnose.mjs';
import { localSplits } from './local-splits.mjs';

const unit = 'utf16_code_unit';
const marker = '\n[... message continues in the next summary segment ...]\n';
const recordFooter = '\n\n[End of recorded data. Return a brief factual handoff in your own words. '
  + 'Keep exact IDs and source locations, confirmed effects, denials and unresolved questions. '
  + 'A proposal alone proves no execution. Do not continue the task, simulate actions or reproduce a tool transcript.]';
const prelude = 'private source 🍃\nsource_line,code,value\n';
const body = prelude + '812,CD202,do-not-display';
const intro = 'TOOL RESULT (ok):\n';

// The first compaction sees an intact copy of the same tool result. A later
// compaction splits it. The forwarded left input may shorten a preceding unit.
function fixture({ value = body, at = prelude.length + 1, extraCuts = [], normalize = false,
  boundary = 'forwarded', role = 'tool', recordEnd } = {}) {
  const events = [], rows = [], texts = new Map();
  let serial = 0;
  const id = () => 'h_' + (++serial).toString(16).padStart(32, '0');
  const mark = s => {
    if (!texts.has(s)) texts.set(s, id());
    return { version: texts.get(s), chars: s.length, bytes: Buffer.byteLength(s) };
  };
  function push(kind, fields, scope = {}) {
    const row = { traceSeq: events.length * 10 + 10, kind, fields, runId: 'run', step: 0, purpose: 'summary', ...scope };
    if (kind === 'journal.link') row.journalSeq = events.length + 1;
    events.push(row);
    return row;
  }
  function message(role, text) {
    const fields = { role, content: mark(text), type: 'message.' + role };
    if (role === 'tool') Object.assign(fields, { type: 'tool.finished', call: id(), error: false, tool: 'read_file' });
    return push('journal.link', fields, { purpose: 'answer' });
  }
  function plan(start, units) {
    const scope = { compactionId: id() };
    const prefix = [start, start + units.length];
    const row = push('context.compaction', { planned: true, prefix, durableCount: prefix[1] }, scope);
    const sources = units.map(({ origin, header, text }, i) => ({
      ...origin.fields, index: i, historyIndex: start + i, rendered: mark(header + text),
      reason: null, included: [[0, text.length]], omitted: [], argumentRanges: [], opaqueIncluded: false,
      contentRange: [header.length, header.length + text.length],
    }));
    const render = push('context.segment', { stage: 'render', unit, sources }, scope);
    return { scope, row, render, units, sources };
  }
  function request(plan, number, sections, shortened = false) {
    const context = { ...plan.scope, modelCallId: id() };
    const prior = number ? 'prior segment digest' : '';
    const suffix = sections[0][1] > 0 ? ' (continues a prior message)' : '';
    let text = 'Existing summary (may be bounded):\n' + prior + '\n\nConversation segment ' + (number + 1) + suffix + ':\n';
    const spans = sections.map(([index, start, stop], i) => {
      const { header, text: raw } = plan.units[index], src = header + raw, end = stop ?? src.length;
      if (i) text += '\n\n';
      const offset = text.length;
      text += src.slice(start, end);
      return { index, historyIndex: plan.sources[index].historyIndex, from: [start, end], to: [offset, text.length],
        continues: end < src.length };
    });
    if (spans.at(-1).continues) text += marker;
    const segment = push('context.segment', { stage: 'segment', unit, segment: number, spans,
      bounded: mark(prior), prior: mark(prior), omitted: [] }, context);
    if (recordEnd) {
      const asciiTokens = s => Math.ceil(s.replace(/[^\x00-\x7f]/g, '').length / 4);
      const offset = text.length, before = asciiTokens(text);
      if (recordEnd === 'guided') text += recordFooter;
      segment.fields.recordEnd = { state: recordEnd, offset, tokens: asciiTokens(text) - before };
      segment.fields.measured = 64 + asciiTokens(text);
    }
    const prompt = 'summarize';
    const req = push('model.requested', { segment: number, instructions: mark(prompt),
      messages: [{ role: 'user', content: mark(text) }] }, context);
    context.attemptId = id();
    push('provider.attempted', {}, context);
    context.dispatchId = id();
    function wire(kind, content, route, transform) {
      const messages = [{ role: 'system', content: prompt }, { role: 'user', content }];
      const body = JSON.stringify({ messages });
      const event = push(kind, { route, transform, format: 'chat_completions', bytes: Buffer.byteLength(body),
        messages: messages.map(m => ({ role: m.role, content: mark(m.content) })) }, context);
      return { event, body };
    }
    const sdk = wire('transport.dispatched', text, 'official');
    const sent = shortened ? text.replace('long-workspace', 'dir') : text;
    const selected = boundary === 'sdk' ? sdk : wire('transport.forwarded', sent,
      'guarded', shortened ? 'workspace_normalized' : 'unchanged');
    const end = push('provider.finished', { validTerminal: true, finish: 'stop', slots: [], dispatches: 1,
      output: { content: mark('prior segment digest'), calls: [] } }, context);
    const output = push('context.segment', { stage: 'summary_output', unit, segment: number,
      generated: mark('prior segment digest'), claims: [] }, context);
    const saved = { state: 'ended', inputs: [{ source: boundary, seq: selected.event.traceSeq, body: selected.body }] };
    const row = { seq: end.traceSeq, purpose: 'summary', partial: false, saved };
    rows.push(row);
    return { row, end, req, sdk: sdk.event, wire: selected.event, spans, segment, output, sent };
  }
  const header = role === 'tool' ? intro : role === 'user' ? 'USER:\n' : 'ASSISTANT:\n';
  const copy = message(role, value);
  const old = plan(0, [{ origin: copy, text: value, header }]);
  const whole = request(old, 0, [[0, 0]]);
  const before = 'long-workspace';
  const first = message('user', before), source = message(role, value);
  const current = plan(1, [{ origin: first, text: before, header: 'USER:\n' }, { origin: source, text: value, header }]);
  const cut = at + header.length;
  const left = request(current, 0, [[0, 0], [1, 0, cut]], normalize);
  let position = cut;
  const middle = extraCuts.map((next, i) => {
    const start = position;
    position = next + header.length;
    return request(current, i + 1, [[1, start, position]]);
  });
  const right = request(current, 1 + middle.length, [[1, position]]);
  push('context.segment', { stage: 'shrink_check', shrinks: true }, current.scope);
  const data = { events, manifest: { through: events.at(-1).traceSeq, scope: 'session' },
    overview: { gaps: [], overall: {} }, evidence: [] };
  const run = through => localSplits(rows, diagnose(data, through), events);
  return { run, events, data, rows, old, current, source, copy, whole, left, middle, right, at, cut };
}

test('bind both summary requests to the same complete UTF-16 source and a separate prior copy', () => {
  for (const boundary of ['sdk', 'forwarded']) {
    const { run, events, data, rows, old, current, source, copy, whole, left, right, at, cut } = fixture({ boundary });
    const link = (x, q, offset) => ({ q, seq: x.end.traceSeq, input: x.wire.traceSeq, segment: x.segment.traceSeq,
      boundary, route: boundary === 'sdk' ? 'official' : 'guarded', offset, position: 1 });
    const result = run();
    assert.deepEqual(result, { checked: 1, skipped: 0, limited: false, gaps: 0, splits: [{
      historyIndex: 2, source: source.traceSeq, render: current.render.traceSeq, offset: cut, contentOffset: at,
      role: 'tool', kind: 'number',
      left: { ...link(left, 2, left.spans[1].to[1]), text: '8' },
      right: { ...link(right, 3, right.spans[0].to[0]), text: '12,CD202' },
      reference: { ...link(whole, 1, whole.spans[0].to[0]), historyIndex: 0, source: copy.traceSeq, render: old.render.traceSeq },
    }] });
    const standalone = runInNewContext('(' + localSplits.toString() + ')', { TextEncoder });
    assert.deepEqual(JSON.parse(JSON.stringify(standalone(rows, diagnose(data), events))), result);
    assert.doesNotMatch(JSON.stringify(result), /private|do-not-display|long-workspace|segment digest|summarize/);
  }
});

test('an earlier header and later tail must both be present before inspecting two interior pieces', () => {
  for (const normalize of [false, true]) {
    const f = fixture({ at: prelude.length, extraCuts: [prelude.length + 1, prelude.length + 10], normalize });
    assert.deepEqual(f.run(f.middle[1].end.traceSeq).splits, []);
    const result = f.run(f.right.end.traceSeq);
    assert.equal(result.checked, 3);
    assert.equal(result.skipped, 0);
    assert.equal(result.splits.length, 1);
    const [hit] = result.splits;
    assert.equal(hit.left.q, 3);
    assert.equal(hit.right.q, 4);
    assert.equal(hit.left.text, '8');
    assert.equal(hit.right.text, '12,CD202');
    assert.equal(hit.coverage.first.seq, f.left.end.traceSeq);
    assert.equal(hit.coverage.last.seq, f.right.end.traceSeq);
    assert.equal(hit.coverage.count, 4);
    assert.equal(hit.contentOffset, prelude.length + 1);
    for (const row of f.rows.slice(1)) {
      const inputs = row.saved.inputs;
      delete row.saved.inputs;
      assert.deepEqual(f.run().splits, []);
      row.saved.inputs = inputs;
    }
    f.middle[1].spans[0].from[0]++;
    assert.deepEqual(f.run().splits, []);
  }
});

test('a token spanning three adjacent inputs cannot be attributed to a pair', () => {
  const f = fixture({ extraCuts: [prelude.length + 2] });
  assert.equal(f.run().checked, 2);
  assert.deepEqual(f.run().splits, []);
});

test('an explicit record end excludes only the host footer, preserving all original UTF-16 receipt coordinates', () => {
  const embedded = runInNewContext('(' + localSplits.toString() + ')', { TextEncoder });
  // Even a literal copy in the file must survive, including in legacy data.
  const value = body + recordFooter;
  for (const boundary of ['sdk', 'forwarded']) for (const recordEnd of [undefined, 'no_room', 'guided']) {
    const f = fixture({ value, boundary, recordEnd, at: prelude.length, extraCuts: [prelude.length + 1] });
    const before = JSON.stringify(f.rows);
    const args = [f.rows, diagnose(f.data), f.events, true];
    const result = localSplits(...args);
    assert.deepEqual(JSON.parse(JSON.stringify(embedded(...args))), result);
    assert.equal(result.gaps, 0);
    assert.equal(result.splits.length, 1);
    assert.equal(result.splits[0].coverage.count, 3);
    assert.equal(result.splits[0].left.offset, f.middle[0].spans[0].to[1]);
    assert.equal(result.splits[0].right.offset, f.right.spans[0].to[0]);
    assert.equal(result.receipts.length, 2);
    for (const receipt of result.receipts) {
      const reconstructed = receipt.pieces.map(p => {
        const packet = JSON.parse(f.rows[p.q - 1].saved.inputs[0].body);
        return packet.messages[p.position - 1].content.slice(p.from, p.to);
      }).join('');
      assert.equal(reconstructed, value);
    }
    assert.equal(JSON.stringify(f.rows), before);
    assert.equal(f.run(f.right.end.traceSeq - 1).splits.length, 0);
    assert.doesNotMatch(JSON.stringify(result), /recorded data|private source|do-not-display/);
  }
});

test('a forged record end or continuation must not certify even an otherwise intact adjacent cut', () => {
  for (const edit of [
    ({ left }) => { left.segment.fields.recordEnd.offset--; },
    ({ right }) => { right.segment.fields.recordEnd.offset++; },
    ({ left }) => { left.segment.fields.recordEnd.offset -= marker.length; },
    ({ right }) => { right.segment.fields.recordEnd.tokens++; },
    ({ right }) => { right.segment.fields.recordEnd.state = 'no_room'; },
    ({ left }) => { left.segment.fields.recordEnd.state = 'unknown'; },
    ({ left }) => { left.segment.fields.pendingTurn = 'guided'; },
    ({ left }) => { left.segment.fields.measured = 0; },
    ({ left }) => { delete left.segment.fields.recordEnd; },
    ({ right }) => { right.segment.fields.recordEnd = null; },
    ({ left }) => { left.spans.at(-1).to[1]++; },
    ({ middle }) => { middle[0].segment.fields.recordEnd.offset++; },
    ({ middle }) => {
      const input = middle[0].row.saved.inputs[0];
      input.body = input.body.replace('recorded data', 'recorded DATA');
    },
    ({ left }) => {
      const input = left.row.saved.inputs[0];
      input.body = input.body.replace('next summary', 'next sUmmary');
    },
    ({ right }) => {
      const input = right.row.saved.inputs[0];
      input.body = input.body.replace('tool transcript.]', 'tool transcript.]!');
    },
    ({ right }) => { right.sdk.fields.messages[1].content.chars--; },
  ]) {
    const f = fixture({ recordEnd: 'guided', extraCuts: [prelude.length + 10] });
    edit(f);
    const result = localSplits(f.rows, diagnose(f.data), f.events, true);
    assert(result.gaps > 0, String(edit));
    assert.deepEqual(result.splits, [], String(edit));
    assert(!result.receipts.some(r => r.source === f.source.traceSeq), String(edit));
  }
  for (const options of [{ role: 'user' }, { role: 'assistant' }, { normalize: true }]) {
    const f = fixture({ ...options, recordEnd: 'guided' });
    assert(f.run().gaps > 0);
    assert.deepEqual(f.run().splits, []);
  }
  const old = fixture({ recordEnd: 'no_room' });
  old.left.segment.fields.recordEnd.tokens = 1;
  assert.deepEqual(old.run().splits, []);
});

test('re-anchor a normalized tail only when the reconstructed unit matches an intact copy exactly', () => {
  const f = fixture({ normalize: true });
  const [hit] = f.run().splits;
  assert.equal(hit.left.offset, f.left.sent.length - marker.length);
  assert.notEqual(hit.left.offset, f.left.spans[1].to[1]);
  assert.equal(hit.right.offset, f.right.spans[0].to[0]);
  assert.equal(hit.reference.q, 1);
  for (const edit of [
    b => { b.rows.shift(); },
    b => { b.whole.row.partial = true; },
    b => { b.left.wire.fields.transform = 'other'; },
    b => { b.whole.row.saved.inputs[0].body = b.whole.row.saved.inputs[0].body.replace('812,CD202', '812,CD203'); },
    b => { b.left.row.saved.inputs[0].body = b.left.row.saved.inputs[0].body.replace('source_line', 'source_lime'); },
    b => { b.right.row.saved.inputs[0].body = b.right.row.saved.inputs[0].body.replace('12,CD202', '13,CD202'); },
    b => { b.old.sources[0].rendered.version = 'h_' + 'f'.repeat(32); },
  ]) {
    const b = fixture({ normalize: true });
    edit(b);
    assert.deepEqual(b.run().splits, [], String(edit));
  }
});

test('unmodified direct inputs need no prior duplicate and never rely on absence of a grant', () => {
  const f = fixture();
  delete f.whole.row.saved.inputs;
  assert.equal(f.run().splits[0].reference, null);
  delete f.left.row.saved.inputs;
  assert.deepEqual(f.run().splits, []);
  for (const r of f.rows) Object.defineProperty(r.saved, 'reasoning_content', { get() { throw Error('private channel'); } });
  assert.ok(f.run().gaps > 0);
});

test('private summaries are input-only and do not read the response channels', () => {
  const f = fixture({ normalize: true });
  for (const row of f.rows) {
    for (const key of ['reasoning_content', 'content', 'tools'])
      Object.defineProperty(row.saved, key, { get() { throw Error('unused output'); } });
  }
  assert.equal(f.run().splits.length, 1);
  const out = JSON.stringify(f.run());
  assert.ok(!out.includes('private source') && !out.includes('do-not-display'));
  for (const row of f.rows) delete row.saved.inputs;
  assert.deepEqual(f.run().splits, []);
});

test('no future request can appear before its own terminal, even when the complete local volume is present', () => {
  const f = fixture({ normalize: true });
  for (const cursor of [f.left.end.traceSeq, f.right.req.traceSeq, f.right.wire.traceSeq, f.right.end.traceSeq - 1])
    assert.deepEqual(f.run(cursor).splits, []);
  assert.equal(f.run(f.right.end.traceSeq).splits.length, 1);
  const before = JSON.stringify(f.data);
  f.run();
  assert.equal(JSON.stringify(f.data), before);
});

test('only short integer or identifier interiors are disclosed, never surrounding prose or arbitrary CSV cells', () => {
  for (const role of ['user', 'tool', 'assistant']) {
    for (const [value, at, kind, left, right] of [
      ['line 314! trailing prose', 6, 'number', '3', '14'],
      ['XX-AB102 useful detail', 5, 'identifier', 'XX-AB', '102'],
      ['row,AB1234,end', 5, 'identifier', 'A', 'B1234'],
      ['Title\n812,private data more', 7, 'number', '8', '12'],
    ]) {
      const result = fixture({ role, value, at }).run();
      assert.equal(result.splits.length, 1);
      const [split] = result.splits;
      assert.equal(split.kind, kind);
      assert.equal(split.role, role);
      assert.equal(split.left.text, left);
      assert.equal(split.right.text, right);
    }
  }
  for (const [value, at] of [
    ['foo bar', 3], ['AB123 CD234', 5], ['AB123,CD234', 6], ['abc123', 4],
    ['TooMuchProse', 3], ['1234567890123456', 8], ['abcdef1234_5678', 10],
    ['A'.repeat(30) + '323', 31], ['12345,unknown', 5],
    ['验证码 12345', 6], ['API key 1234', 9], ['PIN1234', 4], ['otp=123456', 7],
  ]) {
    const result = fixture({ value, at }).run();
    assert.equal(result.checked, 1);
    assert.deepEqual(result.splits, []);
  }
  for (const opts of [{ role: 'user' }, { role: 'assistant' }, { value: body.replace('CD202', 'PIN123') },
    { value: body.replace('source_line,code', 'private_key,code') }]) {
    const [hit] = fixture(opts).run().splits;
    assert.equal(hit.right.text, '12');
  }
});

test('duplicate attempts and signals cannot promote a single unverified boundary', () => {
  for (const select of [f => f.left.end, f => f.right.req, f => f.left.segment, f => f.right.wire,
    f => f.current.render, f => f.left.output, f => f.current.row]) {
    const f = fixture();
    const base = select(f);
    f.events.splice(f.events.indexOf(base) + 1, 0, { ...base, traceSeq: base.traceSeq + 1 });
    assert.deepEqual(f.run().splits, [], String(select));
  }
});

test('keep replays distinct and never promote SDK copies where a forward was recorded', () => {
  const replay = fixture();
  replay.right.wire.fields.route = 'replay';
  assert.deepEqual(replay.run().splits, []);
  replay.left.wire.fields.route = 'replay';
  assert.equal(replay.run().splits[0].left.route, 'replay');
  const f = fixture();
  for (const side of [f.left, f.right]) {
    const item = side.row.saved.inputs[0];
    item.source = 'sdk';
    item.seq = side.sdk.traceSeq;
  }
  assert.deepEqual(f.run().splits, []);
});

test('a misaligned, non-adjacent, clipped, replaced or multiply mapped source has no proof', () => {
  for (const edit of [
    b => { b.left.spans[1].from[1]--; },
    b => { b.left.spans[1].continues = false; },
    b => { b.right.spans[0].from[0]++; },
    b => { b.right.spans[0].to[1]--; },
    b => { b.right.spans[0].historyIndex--; },
    b => { b.right.spans[0].index--; },
    b => { b.left.spans[0].to[0]++; },
    b => { b.current.row.fields.durableCount--; },
    b => { b.current.sources[1].contentRange[0]++; },
    b => { b.current.sources[1].omitted = [[0, 8]]; },
    b => { b.current.sources[1].reason = 'maxToolResultChars'; },
    b => { b.current.sources[1].argumentRanges = [[20, 44]]; },
    b => { b.current.sources[1].call = 'other'; },
    b => { b.current.sources[1].error = true; },
    b => { b.current.render.runId = 'other'; },
    b => { b.current.row.runId = 'other'; },
    b => { b.current.row.traceId = 'other'; },
    b => { b.source.traceId = 'other'; },
    b => { b.current.sources[1].rendered.bytes++; },
    b => { b.current.sources.push({ ...b.current.sources[1] }); },
    b => { b.source.fields.content = { ...b.source.fields.content, version: 'other' }; },
    b => { b.left.output.fields.generated.version = 'other'; },
    b => { b.left.end.fields.output.content.bytes++; },
    b => { b.left.segment.fields.unit = 'bytes'; },
    b => { b.right.segment.fields.bounded.version = 'h_' + '7'.repeat(32); },
    b => { b.right.segment.fields.omitted = [[0, 8]]; },
    b => { b.right.segment.fields.reason = 'rolling_budget'; },
    b => { b.right.req.fields.segment++; },
    b => { b.right.req.compactionId = b.old.scope.compactionId; },
    b => { b.left.segment.modelCallId = b.right.segment.modelCallId; },
    b => { b.right.output.traceSeq = b.right.end.traceSeq; },
    b => { b.data.overview.gaps.push('unavailable'); },
  ]) {
    const b = fixture();
    edit(b);
    assert.deepEqual(b.run().splits, [], String(edit));
  }
});

test('reject incomplete or ambiguous companions, altered framing and orphaned protocol boundaries', () => {
  for (const edit of [
    b => { b.rows.splice(1, 1); },
    b => { b.rows.push(b.right.row); },
    b => { b.right.row.purpose = 'answer'; },
    b => { b.right.row.partial = true; },
    b => { b.right.row.saved.state = 'interrupted'; },
    b => { b.right.row.saved.inputs.push(b.right.row.saved.inputs[0]); },
    b => { b.right.row.saved.inputs[0].source = 'sdk'; },
    b => { b.right.row.saved.inputs[0].seq = b.left.wire.traceSeq; },
    b => { b.right.row.saved.inputs[0].body = '{}'; },
    b => { b.left.row.saved.inputs[0].body = b.left.row.saved.inputs[0].body.replace('next summary', 'nExt summary'); },
    b => { b.right.row.saved.inputs[0].body = b.right.row.saved.inputs[0].body.replace('prior message', 'other message'); },
    b => { b.left.row.saved.inputs[0].body = b.left.row.saved.inputs[0].body.replace('TOOL RESULT', 'TOOL RESULX'); },
    b => { b.left.wire.fields.bytes++; },
    b => { b.left.wire.fields.messages[1].role = 'system'; },
    b => { b.left.sdk.fields.messages[1].content.version = 'other'; },
    b => { b.left.end.fields.validTerminal = false; },
    b => { b.left.end.fields.slots = [{ index: 0 }]; },
    b => { b.left.end.fields.dispatches = 2; },
    b => { b.left.end.fields.slotsTruncated = true; },
    b => { b.right.end.fields.finish = 'length'; },
    b => { b.right.wire.attemptId = 'other'; },
    b => { b.right.wire.dispatchId = 'other'; },
    b => { b.left.wire.runId = 'other'; },
    b => { b.left.wire.traceId = 'other'; },
    b => { b.right.wire.compactionId = 'other'; },
  ]) {
    const b = fixture();
    edit(b);
    assert.deepEqual(b.run().splits, [], String(edit));
  }
});

test('an oversized input stops the scan explicitly and does not emit an unverified fragment', () => {
  const f = fixture();
  f.right.row.saved.inputs[0].body = ' '.repeat(2 * 1024 * 1024 + 1);
  const result = f.run();
  assert.ok(result.limited);
  assert.deepEqual(result.splits, []);
});
