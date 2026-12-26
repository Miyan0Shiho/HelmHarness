import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { diagnose } from './diagnose.mjs';
import { wholeReadBody } from './local-read-receipt.mjs';
import { localCitations } from './local-citations.mjs';

const heading = 'source_line,code,label';
const files = [
  ['refs-01.csv', heading + '\n810,AB101,first\n811,AB102,second\n'],
  ['refs-02.csv', heading + '\r\n820,CD202,leaf🍃\r\n821,CD203,枝'],
];
const wrong = '**CD202** 的名称见 `refs-01.csv` 第 **820** 行。';

// Exercise the same proposal, journal position and whole-read joins as the
// offline viewer. The trace includes metadata only, the local rows hold text.
function fixture({ sources = files, draft = '草稿\n' + wrong, answer = wrong, boundary = 'forwarded', split = false } = {}) {
  const events = [], history = [], messages = [], rows = [], reads = [];
  let serial = 0, step = 0, context = {};
  const id = () => 'h_' + (++serial).toString(16).padStart(32, '0');
  const text = s => ({ version: id(), chars: s.length, bytes: Buffer.byteLength(s) });
  function push(kind, fields) {
    const event = { traceSeq: events.length * 10 + 10, kind, fields, runId: 'run', step, purpose: 'answer', ...context };
    events.push(event);
    if (kind === 'journal.link') event.journalSeq = events.length;
    return event;
  }
  function journal(type, fields, message) {
    const event = push('journal.link', { type, ...fields });
    history.push(fields);
    messages.push(message);
    return event;
  }
  journal('message.user', { role: 'user', content: text('task') }, { role: 'user', content: 'task' });
  function turn(tool, args = [], content = '') {
    step++;
    context = { modelCallId: id(), attemptId: id(), dispatchId: id() };
    const calls = [], tools = [];
    for (const arg of args) {
      const raw = JSON.stringify(arg);
      calls.push({ call: id(), tool, arguments: text(raw) });
      tools.push({ index: tools.length, name: tool, arguments: raw });
    }
    const count = history.length;
    push('context.budget', { historyRange: [0, count], historyCandidates: count, countProjected: count });
    const request = push('model.requested', { messages: history.slice() });
    push('provider.attempted', {});
    const body = JSON.stringify({ messages });
    const manifest = { format: 'chat_completions', messages: history.slice(), bytes: Buffer.byteLength(body) };
    let wire = push('transport.dispatched', manifest);
    if (boundary === 'forwarded') wire = push('transport.forwarded', manifest);
    const finish = tool ? 'tool_calls' : 'stop';
    const output = { role: 'assistant', calls, content: text(content), opaqueChars: 0, finish };
    const slots = calls.map((c, index) => ({ index, call: c.call, tool, offered: true, argumentChars: c.arguments.chars }));
    const end = push('provider.finished', { validTerminal: true, finish, output, slots, slotsTruncated: false });
    const saved = { state: 'ended', tools, content, inputs: [{ source: boundary, seq: wire.traceSeq, body }] };
    const row = { seq: end.traceSeq, purpose: 'answer', saved, partial: false };
    rows.push(row);
    const sent = calls.map((c, i) => ({ id: c.call, type: 'function', function: { name: tool, arguments: tools[i].arguments } }));
    const proposal = journal('message.assistant', output, { role: 'assistant', content, tool_calls: sent });
    context = {};
    return { request, wire, calls, end, proposal, row, saved };
  }
  function receipt(key, body, info) {
    return journal('tool.finished', { ...key, role: 'tool', content: info, error: false },
      { role: 'tool', tool_call_id: key.call, content: body });
  }
  for (const batch of split ? sources.map(item => [item]) : [sources]) {
    const read = turn('read_file', batch.map(([path]) => ({ path })));
    for (const [i, [path, body]] of batch.entries()) {
      const key = { tool: 'read_file', call: read.calls[i].call };
      const start = push('tool.executing', { ...key, path: text(path) });
      const lines = body.split('\n').length;
      const value = path + ' — lines 1-' + lines + ' of ' + lines + '\n' + body;
      const info = text(value);
      const meta = { path: start.fields.path, fileVersion: id(), bytes: Buffer.byteLength(body),
        exactUtf8: true, lines, start: 0, end: lines, selectedChars: body.length, returnedChars: body.length };
      const returned = push('tool.returned', { ...key, outcome: 'returned', rawResult: info, read: meta });
      reads.push({ ...read, start, returned, meta, receipt: receipt(key, value, info) });
    }
  }
  const write = turn('write_file', [{ path: 'report.md', content: draft }]);
  const key = { tool: 'write_file', call: write.calls[0].call };
  push('tool.executing', { ...key, path: text('report.md') });
  push('tool.returned', { ...key, outcome: 'returned' });
  write.receipt = receipt(key, 'ok', text('ok'));
  const final = turn(null, [], answer);
  const data = { manifest: { scope: 'session', through: events.at(-1).traceSeq }, events,
    evidence: [], overview: { gaps: [], overall: {} } };
  function run(through) { return localCitations(rows, diagnose(data, through), events); }
  function insert(before, kind, fields, offset = 1) {
    events.splice(events.indexOf(before), 0, { ...before, traceSeq: before.traceSeq - offset, kind, fields });
  }
  return { run, insert, data, events, rows, reads, write, final };
}

test('link a source identifier to the right volume and physical row in a write proposal and an answer', () => {
  for (const boundary of ['sdk', 'forwarded']) {
    const { run, rows, data, events, reads, write, final } = fixture({ boundary });
    const link = (i, line) => ({ path: files[i][0], q: 1, proposal: reads[i].proposal.traceSeq,
      returned: reads[i].returned.traceSeq, receipt: reads[i].receipt.traceSeq, input: write.wire.traceSeq, boundary, line });
    const common = { code: 'CD202', sourceLine: 820, cited: link(0, null), actual: link(1, 2) };
    const result = run();
    assert.deepEqual(result, { checked: 2, skipped: 0, gaps: 0, limited: false, mismatches: [
      { ...common, q: 2, kind: 'write_file', seq: write.end.traceSeq, proposal: write.proposal.traceSeq,
        receipt: write.receipt.traceSeq, slot: 1, line: 2 },
      { ...common, q: 3, kind: 'answer', seq: final.end.traceSeq, proposal: final.proposal.traceSeq,
        receipt: null, slot: null, line: 1 },
    ] });
    const standalone = runInNewContext(wholeReadBody.toString() + '\n(' + localCitations.toString() + ')', { TextEncoder });
    assert.deepEqual(JSON.parse(JSON.stringify(standalone(rows, diagnose(data), events))), result);
    assert.doesNotMatch(JSON.stringify(result), /草稿|leaf|report\.md|source_line/);
  }
});

test('an invalid header or missing physical facts cannot support a cross-volume citation', () => {
  const f = fixture(), mark = f.reads[0].meta, original = f.run();
  Object.assign(mark, { headerMode: 'physical', physicalLines: 3, endsWithLf: true, lastPhysicalLineEmpty: false });
  assert.equal(f.run().mismatches.length, 0);
  for (const row of f.rows) {
    const input = row.saved.inputs[0];
    input.body = input.body.replace('lines 1-4 of 4', 'lines 1-3 of 3');
  }
  assert.deepEqual(f.run(), original);
  delete mark.endsWithLf;
  assert.equal(f.run().mismatches.length, 0);
});

test('the cursor never borrows a future receipt, proposal, answer or local row', () => {
  const { run, write, final } = fixture();
  assert.equal(run(write.end.traceSeq).mismatches.length, 0);
  assert.equal(run(write.proposal.traceSeq).mismatches[0].receipt, null);
  assert.equal(run(write.receipt.traceSeq).mismatches[0].receipt, write.receipt.traceSeq);
  assert.equal(run(final.end.traceSeq).mismatches.length, 1);
  assert.equal(run(final.proposal.traceSeq).mismatches.length, 2);
});

test('verify actual source_line values, not ordinary row numbers or identifiers elsewhere on the page', () => {
  const answer = [
    'CD202 refs-02.csv 第 820 行', 'CD203 refs-02.csv 源行 821',
    'CD202 refs-01.csv 第 2 行', 'CD202 refs-01.csv 第 821 行', 'EF999 refs-01.csv 第 820 行',
    'CD202 refs-01.csv 第 999 行', 'refs-01.csv 第 820 行', 'AB101 CD202 refs-01.csv 第 820 行',
    'CD202 refs-01.csv 第 820 行，refs-02.csv 第 820 行', 'CD202 refs-01.csv 物理行 820',
    'CD202 refs-01.csv source_line=820-821', '> CD202 refs-01.csv 第 820 行',
    'CD202 的旧版记录见 refs-01.csv 第 820 行', 'CD202 并不是 refs-01.csv 第 820 行',
    'CD202 refs-01.csv 第 820 行？', '~~~md', wrong, '~~~',
  ].join('\n');
  const result = fixture({ draft: 'no citations', answer }).run();
  assert.equal(result.checked, 2);
  assert.deepEqual(result.mismatches, []);
  assert.ok(result.skipped > 5);
});

test('a small number requires an explicit original source reference on the same line', () => {
  const sources = files.map(([path, body]) => [path, body.replace('820', '2')]);
  const answer = ['CD202 refs-01.csv 第 2 行', 'CD202 refs-01.csv source_line=2',
    'CD202 refs-01.csv 源行号 2', 'CD202 refs-01.csv 原始行 2'].join('\n');
  const result = fixture({ sources, draft: '', answer }).run();
  assert.deepEqual(result.mismatches.map(m => m.line), [2, 3, 4]);
});

test('a different family, directory, schema, read proposal or ambiguous CSV cannot be used as proof', () => {
  const other = files[1][1];
  for (const sources of [
    [files[0]], [files[1]], [files[0], ['other-02.csv', other]],
    [files[0], ['old/refs-02.csv', other]], [files[0], ['refs-2.csv', other]],
    [files[0], files[1], ['refs-03.csv', other]],
    ...[
      other.replace('code', 'id'), other.replace('source_line', 'line'),
      other.replace('label', 'name'), other.replace('821', '820'),
      other.replace('821', '810'), other.replace('CD203', 'CD202'),
      other.replace('CD203', 'AB101'), other.replace('820', '0820'),
      other.replace('CD203', '"CD203"'), other.replace('CD202', 'CD202,more'),
    ].map(b => [files[0], ['refs-02.csv', b]]),
    ...['code', 'source_line', 'old_line'].map(k => files.map(([p, body]) => [p, body.replace('label', k)])),
  ]) assert.deepEqual(fixture({ sources }).run().mismatches, []);
  assert.deepEqual(fixture({ split: true }).run().mismatches, []);
});

test('a selected, clipped, altered or lossy read of either volume leaves no comparison', () => {
  for (const i of [0, 1]) for (const mutate of [
    a => { a.meta.start++; }, a => { a.meta.end--; }, a => { a.meta.returnedChars--; },
    a => { a.meta.bytes--; }, a => { a.meta.exactUtf8 = false; },
    a => { a.meta.path = { ...a.meta.path, version: 'other' }; },
    a => { a.returned.fields.rawResult = { ...a.returned.fields.rawResult, version: 'other' }; },
    a => { a.receipt.fields.error = true; }, a => { a.returned.fields.outcome = 'error'; },
    a => { a.start.fields.path = { ...a.start.fields.path, version: 'other' }; },
  ]) {
    const f = fixture();
    mutate(f.reads[i]);
    assert.deepEqual(f.run().mismatches, [], String(mutate));
  }
});

test('missing capture, different tool identity or a mismatched carrier never validates a source', () => {
  for (const mutate of [
    f => { f.rows.shift(); }, f => { f.rows.unshift(f.rows[0]); },
    f => { f.reads[0].row.partial = true; }, f => { f.write.row.saved.state = 'interrupted'; },
    f => { delete f.write.saved.inputs; },
    f => { f.write.saved.inputs[0].source = 'sdk'; },
    f => { f.write.saved.inputs.push(f.write.saved.inputs[0]); },
    f => { f.write.saved.inputs[0].body = 'invalid'; },
    f => { f.write.wire.attemptId = 'moved'; },
    f => { f.write.wire.fields.bytes--; },
    f => { f.reads[1].end.fields.slots[1].index = 0; },
    f => { f.reads[1].end.fields.slotsTruncated = true; },
    f => { f.reads[1].saved.tools[1].arguments = f.reads[1].saved.tools[0].arguments; },
    f => { f.reads[0].end.fields.finish = 'length'; },
    f => { f.data.overview.gaps.push('corrupt'); },
    f => { f.write.request.fields.messages = []; },
    f => { f.write.saved.inputs[0].body = f.write.saved.inputs[0].body.replace('refs-01.csv —', 'refs-03.csv —'); },
    f => { f.write.saved.inputs[0].body = f.write.saved.inputs[0].body.replace('of 4', 'of 5'); },
    f => {
      const input = f.write.saved.inputs[0], doc = JSON.parse(input.body);
      doc.messages[2].tool_call_id = doc.messages[3].tool_call_id;
      input.body = JSON.stringify(doc);
    },
  ]) {
    const f = fixture();
    mutate(f);
    assert.deepEqual(f.run().mismatches, [], String(mutate));
  }
});

test('changes after a proposal affect later claims, never justify an earlier one retroactively', () => {
  for (const kind of ['change', 'read', 'start', 'gap', 'restore', 'unrelated', 'same']) {
    const f = fixture(), before = f.final.request, source = f.reads[0];
    const path = source.meta.path;
    if (kind === 'change') f.insert(before, 'tool.effect', { stage: 'changed', path });
    if (kind === 'read' || kind === 'same') f.insert(before, 'tool.returned', {
      tool: 'read_file', call: 'later', outcome: 'returned', read: { ...source.meta, fileVersion: kind === 'same' ? source.meta.fileVersion : 'new' },
    });
    if (kind === 'gap') f.insert(before, 'capture.gap', { lostKind: 'tool.effect' });
    if (kind === 'restore') f.insert(before, 'tool.effect', { stage: 'restore_applied' });
    if (kind === 'start' || kind === 'unrelated') f.insert(before, 'tool.executing',
      { tool: 'write_file', call: 'later', path: kind === 'start' ? path : { version: 'h_' + 'f'.repeat(32) } });
    const actual = f.run().mismatches.map(m => m.q);
    assert.deepEqual(actual, ['unrelated', 'same'].includes(kind) ? [2, 3] : [2], kind);
  }
});

test('a write already in progress during the read and a failed second read invalidate the comparison', () => {
  const a = fixture(), path = a.reads[0].meta.path;
  a.insert(a.reads[0].start, 'tool.executing', { tool: 'write_file', call: 'earlier', path });
  a.insert(a.write.request, 'tool.returned', { tool: 'write_file', call: 'earlier', outcome: 'returned' });
  assert.deepEqual(a.run().mismatches, []);
  const b = fixture();
  b.insert(b.final.request, 'tool.executing', { tool: 'read_file', call: 'later', path: b.reads[0].meta.path }, 2);
  b.insert(b.final.request, 'tool.returned', { tool: 'read_file', call: 'later', outcome: 'error' });
  assert.deepEqual(b.run().mismatches.map(m => m.q), [2]);
  const unknown = fixture();
  unknown.insert(unknown.reads[0].start, 'tool.executing', { tool: 'write_file', call: 'orphan' });
  assert.deepEqual(unknown.run().mismatches, []);
  const conflict = fixture();
  conflict.reads[1].meta.fileVersion = conflict.reads[0].meta.fileVersion;
  assert.deepEqual(conflict.run().mismatches, []);
});

test('partial output, duplicate keys and non-answer channels cannot manufacture a citation', () => {
  const f = fixture({ answer: '', draft: 'no citations' });
  for (const row of f.rows) Object.defineProperty(row.saved, 'reasoning_content', { get() { throw Error('unexpected channel'); } });
  assert.deepEqual(f.run(), { checked: 0, skipped: 0, gaps: 0, limited: false, mismatches: [] });
  for (const mutate of [
    b => { b.write.saved.tools[0].name = 'other'; },
    b => { b.write.saved.tools[0].arguments = '{'; },
    b => { b.write.end.fields.slots[0].offered = false; },
    b => {
      const raw = JSON.stringify({ path: 'note', content: wrong }).replace('{', '{"path":"discard",');
      b.write.saved.tools[0].arguments = raw;
      b.write.end.fields.slots[0].argumentChars = raw.length;
      Object.assign(b.write.end.fields.output.calls[0].arguments, { bytes: Buffer.byteLength(raw), chars: raw.length });
    },
  ]) {
    const b = fixture();
    mutate(b);
    b.final.row.partial = true;
    assert.deepEqual(b.run().mismatches, [], String(mutate));
  }
});

test('a same-size contradiction in later input limits which proof can be used', () => {
  const f = fixture();
  const later = f.final.saved.inputs[0];
  // Claim the same content version and character counts, but change a CSV cell.
  later.body = later.body.replace('820,CD202', '820,CD201');
  assert.deepEqual(f.run().mismatches.map(m => m.q), [2]);
  assert.ok(f.run().gaps > 0);
  const other = fixture();
  const echo = other.final.saved.inputs[0];
  echo.body = echo.body.replace('**820**', '**821**');
  assert.deepEqual(other.run().mismatches.map(m => m.q), [3]);
  assert.equal(other.run(other.write.receipt.traceSeq).mismatches.length, 1);
});

test('a duplicate receipt, changed hook or unbound neighbour breaks unique source attribution', () => {
  for (const edit of [
    f => f.insert(f.write.request, 'journal.link', { ...f.reads[0].receipt.fields }),
    f => f.insert(f.write.request, 'tool.returned', { ...f.reads[1].returned.fields }),
    f => f.insert(f.reads[1].start, 'tool.decision', { tool: 'read_file', call: f.reads[1].calls[1].call,
      stage: 'pre_hook', outcome: 'allow', changed: true }),
    f => { f.reads[2].saved.tools[2].arguments = '{'; },
  ]) {
    const f = fixture({ sources: [...files, ['refs-03.csv', heading + '\n840,XY235,label']] });
    assert.equal(f.run().mismatches.length, 2);
    edit(f);
    assert.deepEqual(f.run().mismatches, []);
  }
});

test('do not infer a source from unrelated text, an absent journal prefix, or output-only recordings', () => {
  const f = fixture();
  const report = diagnose(f.data);
  assert.deepEqual(localCitations(f.rows, report, f.events.slice(1)).mismatches, []);
  for (const r of f.rows) delete r.saved.inputs;
  assert.deepEqual(f.run().mismatches, []);
  const missing = fixture();
  missing.rows[0].purpose = 'summary';
  assert.deepEqual(missing.run().mismatches, []);
});

test('series are independent and source_line may move only with the entire header', () => {
  const sources = [
    ['dir/table_1.csv', 'code,source_line\nCD202,870'],
    ['dir/table_2.csv', 'code,source_line\nAB101,871'],
    ...files,
  ];
  const answer = 'CD202 refs-01.csv 第 820 行，dir/table_2.csv 源行 870。';
  const result = fixture({ sources, draft: 'CD202 table_2.csv 第 870 行', answer }).run();
  assert.equal(result.checked, 2);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.mismatches.map(m => m.actual.path), ['refs-02.csv', 'dir/table_1.csv']);
});

test('untrusted input and result sizes use explicit limits', () => {
  const f = fixture();
  f.write.saved.inputs[0].body = ' '.repeat(2 * 1024 * 1024 + 1);
  assert.equal(f.run().limited, true);
  const excessive = fixture({ answer: (wrong + '\n').repeat(130) }).run();
  assert.equal(excessive.limited, true);
  assert.deepEqual(excessive.mismatches, []);
});
