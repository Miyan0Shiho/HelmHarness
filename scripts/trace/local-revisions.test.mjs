import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { diagnose } from './diagnose.mjs';
import { wholeReadBody } from './local-read-receipt.mjs';
import { localRevisions } from './local-revisions.mjs';

const drafts = ['🍃 AB12 FAIL\r\nCD90 签署\nAB12 again\nEF62 撤回', 'AB12 PASS\nCD90 签署\r\n🔍 新增 GH76'];

// Build actual trace shapes, then use the normal analyser including its
// journal-position, execution and read-coverage checks. Raw strings stay local.
function fixture(texts = drafts, { read = true, approval = 'ask', source = 'sdk' } = {}) {
  const path = '文档/记录.md', events = [], rows = [], history = [], messages = [], writes = [];
  let serial = 0, step = 0, version = null, scope = {};
  const ref = () => 'h_' + (++serial).toString(16).padStart(32, '0');
  const text = s => ({ version: ref(), chars: s.length, bytes: Buffer.byteLength(s) });
  const pathInfo = text(path);
  function push(kind, fields) {
    const event = { traceSeq: events.length * 3 + 2, runId: 'r', step, purpose: 'answer', kind, fields, ...scope };
    events.push(event);
    if (kind === 'journal.link') event.journalSeq = events.length;
    return event;
  }
  function journal(type, fields, message) {
    const event = push('journal.link', { type, ...fields });
    if (message) { history.push(fields); messages.push(message); }
    return event;
  }
  journal('message.user', { role: 'user', content: text('request') }, { role: 'user', content: 'request' });
  function turn(tool, args) {
    step++;
    const call = ref(), raw = JSON.stringify(args);
    scope = { modelCallId: ref(), attemptId: ref(), dispatchId: ref() };
    const body = JSON.stringify({ messages });
    const count = history.length;
    push('context.budget', { historyRange: [0, count], countProjected: count, historyCandidates: count });
    push('model.requested', { messages: history.slice() });
    push('provider.attempted', {});
    const manifest = { format: 'chat_completions', bytes: Buffer.byteLength(body), messages: history.slice() };
    let wire = push('transport.dispatched', manifest);
    if (source === 'forwarded') wire = push('transport.forwarded', manifest);
    const output = { role: 'assistant', finish: tool ? 'tool_calls' : 'stop', opaqueChars: 0, content: text(''),
      calls: tool ? [{ call, tool, arguments: text(raw) }] : [] };
    const end = push('provider.finished', { output, validTerminal: true, finish: output.finish, opaqueChars: 0, slotsTruncated: false,
      slots: tool ? [{ index: 0, call, tool, offered: true, argumentChars: raw.length }] : [] });
    const saved = { state: 'ended', inputs: [{ source, seq: wire.traceSeq, body }],
      tools: tool ? [{ name: tool, arguments: raw, index: 0 }] : [] };
    const row = { seq: end.traceSeq, purpose: 'answer', partial: false, saved };
    rows.push(row);
    const sent = { role: 'assistant', content: '', tool_calls: tool ? [{ id: call, function: { name: tool, arguments: raw } }] : [] };
    journal('message.assistant', output, sent);
    scope = {};
    return { tool, call, row, end, wire };
  }
  function receipt(meta, value, error = false) {
    return journal('tool.finished', { ...meta, role: 'tool', content: value.info, error },
      { role: 'tool', tool_call_id: meta.call, content: value.body });
  }
  for (const body of texts) {
    const args = { path, content: body }, plan = turn('write_file', args);
    const meta = { tool: plan.tool, call: plan.call };
    const input = text(JSON.stringify(args)), proposed = ref(), size = Buffer.byteLength(body);
    const ask = approval === 'ask' ? ref() : null;
    push('tool.decision', { ...meta, stage: 'permission', outcome: approval });
    push('tool.decision', { ...meta, stage: 'prepare', outcome: 'ready', input });
    if (ask) {
      journal('approval.requested', { ...meta, approval: ask, input });
      plan.decision = journal('approval.resolved', { approval: ask, decision: 'approved' });
    }
    plan.start = push('tool.executing', { ...meta, approval: ask, path: pathInfo, effective: input, prepared: input,
      proposedVersion: proposed, proposedBytes: size });
    push('tool.effect', { ...meta, stage: 'before', targets: [{ path: pathInfo, version }] });
    plan.change = push('tool.effect', { ...meta, stage: 'changed', source: 'direct', entry: ref(), path: pathInfo, bytes: size,
      afterExists: true, beforeVersion: version, afterVersion: proposed, observed: text(body) });
    version = proposed;
    push('tool.returned', { ...meta, outcome: 'returned' });
    plan.receipt = receipt(meta, { body: 'ok', info: text('ok') });
    writes.push(plan);
    if (read) {
      const next = turn('read_file', { path });
      const key = { tool: next.tool, call: next.call }, lines = body.split('\n').length;
      const content = path + ' — lines 1-' + lines + ' of ' + lines + '\n' + body;
      const info = text(content);
      push('tool.executing', { ...key, path: pathInfo });
      plan.readback = push('tool.returned', { ...key, outcome: 'returned', rawResult: info,
        read: { fileVersion: version, path: pathInfo, bytes: size, exactUtf8: true, lines, start: 0, end: lines,
          selectedChars: body.length, returnedChars: body.length } });
      receipt(key, { body: content, info });
    }
  }
  turn();
  const through = events.at(-1).traceSeq;
  const data = { manifest: { through, scope: 'session' }, events, evidence: [], overview: { gaps: [], overall: {} } };
  function run(cursor = through) { return localRevisions(rows, diagnose(data, cursor), events); }
  return { data, rows, events, writes, run };
}

test('the private viewer can inject the standalone function and compare two checked UTF-8 full reads', () => {
  const { run, writes, rows, events, data } = fixture();
  const result = run();
  assert.equal(result.covered, 2);
  assert.equal(result.skipped, 0);
  assert.equal(result.gaps, 0);
  assert.equal(result.pairs.length, 1);
  const pair = result.pairs[0];
  assert.deepEqual(pair.removed, ['EF62']);
  assert.deepEqual(pair.added, ['GH76']);
  assert.deepEqual(pair.changed, ['AB12']);
  for (const [i, v] of [pair.before, pair.after].entries()) {
    assert.deepEqual(v, { q: i * 2 + 1, slot: 1, seq: writes[i].row.seq, bytes: Buffer.byteLength(drafts[i]),
      effect: writes[i].change.traceSeq, receipt: writes[i].receipt.traceSeq, readback: writes[i].readback.traceSeq,
      input: rows[2 * i + 2].saved.inputs[0].seq, boundary: 'sdk' });
  }
  assert.ok(!JSON.stringify(result).includes('FAIL'));
  assert.ok(!JSON.stringify(diagnose(data)).includes(pair.path));
  const inject = runInNewContext(wholeReadBody.toString() + '\n(' + localRevisions.toString() + ')', { TextEncoder });
  assert.deepEqual(JSON.parse(JSON.stringify(inject(rows, diagnose(data), events))), result);
});

test('a final blank line is present in both the proposed content and the physical readback', () => {
  const f = fixture(['AB12\r\n\r\n', 'CD34']);
  const original = f.run(), mark = f.writes[0].readback.fields.read;
  assert.equal(original.pairs.length, 1);
  Object.assign(mark, { headerMode: 'physical', physicalLines: 2, endsWithLf: true, lastPhysicalLineEmpty: true });
  assert.deepEqual(f.run().pairs, []);
  for (const row of f.rows) {
    const input = row.saved.inputs[0];
    input.body = input.body.replace('lines 1-3 of 3', 'lines 1-2 of 2');
  }
  assert.deepEqual(f.run(), original);
  mark.lastPhysicalLineEmpty = false;
  assert.deepEqual(f.run().pairs, []);
});

test('never look past the cursor, even with a complete local volume supplied', () => {
  const { run, writes, rows } = fixture(undefined, { source: 'forwarded' });
  const [, b] = writes;
  assert.equal(run(b.change.traceSeq).pairs.length, 0);
  const prior = run(b.receipt.traceSeq).pairs[0];
  assert.equal(prior.before.boundary, 'forwarded');
  assert.equal(prior.after.input, null);
  assert.equal(prior.after.readback, null);
  assert.equal(run(b.readback.traceSeq).pairs[0].after.readback, b.readback.traceSeq);
  assert.equal(run(rows.at(-1).seq - 1).pairs[0].after.input, null);
  assert.equal(run().pairs[0].after.boundary, 'forwarded');
});

test('an explicitly allowed effect can be compared without asserting a readback', () => {
  const { run } = fixture(undefined, { approval: 'allow', read: false });
  const pair = run().pairs[0];
  assert.equal(pair.before.readback, null);
  assert.equal(pair.after.input, null);
  assert.equal(pair.after.boundary, null);
});

test('single-letter rule codes survive CSV comparison without treating ordinal numbers as rules', () => {
  const { run } = fixture(['A006,NAME\nE501,-\nQ1 R23','A006,RENAMED\nF405,-\nQ2 R24']);
  const [pair] = run().pairs;
  assert.deepEqual(pair.removed, ['E501']);
  assert.deepEqual(pair.added, ['F405']);
  assert.deepEqual(pair.changed, ['A006']);
});

test('count all lines for repeated identifiers and never interpret their semantics', () => {
  const { run } = fixture([
    'AB12 here\nCD90 YES\nZZ33 moved\nAB12 also\nKQ70 same\nKQ70 same\nLIFT-XY43\nAB12_other',
    'AB12 also\r\nCD90 NO\r\nKQ70 same\r\nLIFT-XY43\r\nZZ33 moved',
  ]);
  const pair = run().pairs[0];
  assert.deepEqual(pair.removed, []);
  assert.deepEqual(pair.added, []);
  assert.deepEqual(pair.changed, ['AB12', 'CD90', 'KQ70']);
});

test('an absent recording, output-only session, partial response or conflicting source never qualifies', () => {
  for (const mutate of [
    a => { a.row.saved = null; },
    a => { delete a.row.saved.inputs; },
    a => { a.row.partial = true; },
    a => { a.row.saved.state = 'interrupted'; },
    a => { a.row.saved.inputs.push(a.row.saved.inputs[0]); },
    a => { a.row.saved.inputs[0].seq = a.row.seq; },
    a => { a.row.saved.inputs[0].source = 'forwarded'; },
    a => { a.row.saved.inputs[0].body = '{'; },
    a => { a.end.fields.finish = 'length'; },
    a => { a.end.fields.slots.push(a.end.fields.slots[0]); },
    a => { a.end.fields.slotsTruncated = true; },
    a => { a.row.saved.tools[0].index++; },
    a => { a.row.saved.tools.push({ ...a.row.saved.tools[0] }); },
    a => { a.wire.attemptId = 'unrelated'; },
  ]) {
    const f = fixture();
    mutate(f.writes[0]);
    assert.equal(f.run().pairs.length, 0, String(mutate));
    assert.ok(f.run().gaps >= 1, String(mutate));
  }
});

test('denied writes are skipped, changed approvals, hooks and contradictory effects invalidate evidence', () => {
  const denied = fixture();
  const [a] = denied.writes;
  a.decision.fields.decision = 'denied';
  denied.events.splice(denied.events.indexOf(a.start), 4);
  a.receipt.fields.error = true;
  assert.equal(denied.run().skipped, 1);
  assert.deepEqual(denied.run().pairs, []);
  for (const mutate of [
    p => { p.decision.fields.decision = 'denied'; },
    p => { p.start.fields.approval = 'other'; },
    p => { p.start.fields.proposedVersion = 'other'; },
    p => { p.start.fields.prepared = { ...p.start.fields.prepared, version: 'other' }; },
    p => { p.start.fields.proposedBytes++; },
    p => { p.change.fields.afterExists = false; },
    p => { p.change.fields.afterVersion = 'other'; },
    p => { p.change.fields.path = { ...p.change.fields.path, version: 'other' }; },
    p => { p.change.fields.observed.chars--; },
    p => { p.change.fields.bytes++; },
    p => { p.receipt.fields.error = true; },
    (p, f) => { f.events.find(e => e.fields.call === p.call && e.fields.stage === 'prepare').fields.changed = true; },
  ]) {
    const f = fixture();
    mutate(f.writes[0], f);
    assert.deepEqual(f.run().pairs, [], String(mutate));
  }
});

test('a different file version, untrusted protocol structure or contradictory carried text breaks corroboration', () => {
  for (const mutate of [
    f => { f.writes[0].readback.fields.read.fileVersion = 'other'; },
    f => { f.writes[0].readback.fields.read.bytes--; },
    // All these edits keep the same UTF-8 and UTF-16 lengths.
    f => { const m = f.rows[2].saved.inputs[0]; m.body = m.body.replaceAll('AB12', 'AB11'); },
    f => { const m = f.rows[1].saved.inputs[0]; m.body = m.body.replace('AB12', 'AB18'); },
    f => { const t = f.rows[0].saved.tools[0]; t.arguments = t.arguments.replace('AB12', 'AB11'); },
  ]) {
    const f = fixture();
    mutate(f);
    assert.deepEqual(f.run().pairs, [], String(mutate));
  }
  const f = fixture();
  f.writes[0].readback.fields.read.returnedChars--;
  assert.equal(f.run().pairs[0].before.readback, null);
});

test('never join across an intervening writer, restore, overlapping start or missing evidence', () => {
  for (const mutate of [
    f => { f.writes[1].change.fields.beforeVersion = 'other'; },
    f => { f.data.overview.gaps.push('corrupt'); },
    (f, insert) => insert('capture.gap', { lostKind: 'tool.effect' }),
    (f, insert) => insert('tool.executing', { ...f.writes[1].start.fields, call: 'unlinked' }),
    (f, insert) => insert('tool.effect', { ...f.writes[0].change.fields, call: 'unlinked', tool: 'other' }),
    (f, insert) => insert('tool.effect', { stage: 'restore_applied', entry: f.writes[0].change.fields.entry }),
  ]) {
    const f = fixture();
    const insert = (kind, fields) => {
      const row = f.writes[1].start;
      f.events.splice(f.events.indexOf(row), 0, { ...row, kind, fields, traceSeq: row.traceSeq - 1 });
    };
    mutate(f, insert);
    assert.deepEqual(f.run().pairs, [], String(mutate));
  }
  const missing = fixture(['AB12', 'CD23', 'EF34']);
  missing.rows[2].saved = null;
  assert.equal(missing.run().covered, 2);
  assert.equal(missing.run().pairs.length, 0);
});

test('duplicate keys, pseudo-arguments, extra fields and unpaired surrogates are rejected', () => {
  const f = fixture(['AB12 "quoted":\t\\😊', drafts[1]], { read: false });
  assert.deepEqual(f.run().pairs[0].changed, ['AB12']);
  for (const raw of [
    '{"path":"a","content":""',
    '{"path":"a","content":true}',
    '{"path":"a","content":"b","other":0}',
    '{"path":"a","content":"","__proto__":{"something":true}}',
    '{"\\u0070ath":"a","path":"文档/记录.md","content":"x"}',
    '{"content":"","content":"x","path":"文档/记录.md"}',
    '{"path":"a","content":"\\ud834"}',
    '{"path":"../a","content":"AB12"}',
  ]) {
    const { writes, run } = fixture();
    const { end, row } = writes[0];
    row.saved.tools[0].arguments = raw;
    end.fields.slots[0].argumentChars = raw.length;
    Object.assign(end.fields.output.calls[0].arguments, { chars: raw.length, bytes: Buffer.byteLength(raw) });
    assert.deepEqual(run().pairs, []);
  }
  assert.equal(Object.prototype.something, undefined);
});

test('missing scope, duplicate terminal or replayed attempt never fills a missing proposal', () => {
  const { data, events, rows, writes, run } = fixture();
  const report = diagnose(data);
  assert.deepEqual(localRevisions(rows, report, events.slice(2)).pairs, []);
  assert.deepEqual(localRevisions(rows.slice(1), report, events).pairs, []);
  assert.deepEqual(localRevisions([rows[0], ...rows], report, events).pairs, []);
  writes[0].row.seq = writes[1].row.seq;
  assert.deepEqual(run().pairs, []);
});

test('show an explicit cap instead of turning unscanned content into removed identifiers', () => {
  const many = Array.from({ length: 133 }, (_, i) => 'ID' + i).join('\n');
  const { pairs } = fixture([many, 'ID132']).run();
  assert.equal(pairs[0].removed.length, 128);
  assert.ok(pairs[0].limited);
  assert.ok(!pairs[0].removed.includes('ID132'));
  const report = fixture(['TAG22', 'TAG22 '.repeat(8193)], { read: false }).run();
  assert.equal(report.limited, true);
  assert.deepEqual(report.pairs, []);
});

test('a second resolution, return, target snapshot or receipt prevents a unique join', () => {
  for (const select of [
    f => f.writes[1].decision,
    f => f.events.find(e => e.kind === 'tool.returned' && e.fields.tool === 'write_file'),
    f => f.events.find(e => e.fields.stage === 'before'),
    f => f.writes[0].receipt,
  ]) {
    const f = fixture();
    const e = select(f);
    const fields = e.fields.type === 'approval.resolved' ? { ...e.fields, decision: 'denied' } : e.fields;
    f.events.splice(f.events.indexOf(e) + 1, 0, { ...e, fields, traceSeq: e.traceSeq + 1 });
    assert.deepEqual(f.run().pairs, [], String(select));
  }
});

test('a concurrent writer can begin before the first effect, and the unrelated path stays out of scope', () => {
  for (const samePath of [false, true]) {
    const f = fixture();
    const start = f.writes[0].start;
    const path = samePath ? start.fields.path : { version: 'h_' + 'f'.repeat(32) };
    f.events.splice(f.events.indexOf(start), 0, { ...start, traceSeq: start.traceSeq - 1,
      fields: { ...start.fields, call: 'h_' + 'e'.repeat(32), path } });
    assert.equal(f.run().pairs.length, samePath ? 0 : 1);
  }
});
