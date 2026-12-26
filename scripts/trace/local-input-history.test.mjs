import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { inputHistoryRange, localInputHistory } from './local-input-history.mjs';

function fixture() {
  const events = [], rows = [], requests = [];
  const tool = id => ({ role: 'tool', content: '原始回执 é\r\n下一行', tool_call_id: id });
  const a = { role: 'assistant', content: null, reasoning_content: 'old' };
  const b = { role: 'assistant', content: null, reasoning_content: 'new' };
  const user = { role: 'user', content: '原始回执 é\r\n下一行' };
  const empty = { role: 'tool', content: '' };
  const system = { role: 'system', content: 'not shown' };
  const add = (messages, source = 'sdk', replay = false) => {
    const q = requests.length + 1, seq = 10 * q, end = seq + 3, wire = seq + 2;
    const forwarded = source === 'forwarded';
    const base = { modelCallId: 'm' + q, attemptId: 'a' + q, dispatchId: 'd' + q, purpose: 'answer' };
    const body = JSON.stringify({ messages, model: 'local' });
    const fields = {
      format: 'chat_completions', bytes: Buffer.byteLength(body),
      messages: messages.map(m => ({
        role: m.role, opaqueChars: m.reasoning_content?.length ?? 0,
        content: m.content == null ? undefined : { chars: m.content.length, bytes: Buffer.byteLength(m.content) },
      })),
    };
    const usage = { promptTokens: 128, completionTokens: 5, totalTokens: 133, cachedPromptTokens: q % 2 ? 64 : null };
    events.push({ ...base, traceSeq: seq, kind: 'model.requested', fields: {} },
      { ...base, traceSeq: wire, kind: forwarded ? 'transport.forwarded' : 'transport.dispatched', fields },
      { ...base, traceSeq: end, kind: 'provider.finished', fields: { validTerminal: true } });
    rows.push({ seq: end, purpose: 'answer', saved: { state: 'ended', inputs: [{ seq: wire, source, body }] } });
    requests.push({ q, seq, purpose: 'answer', wire, origin: source, tries: [{
      id: base.attemptId, source: replay ? 'replay' : 'official', terminal: true, state: 'settled', end, usage,
      dispatches: [{ id: base.dispatchId, seq: forwarded ? wire - 1 : wire, forwarded: forwarded ? wire : null }],
    }] });
  };
  add([system, tool('1'), tool('1'), a, empty]);
  add([system, tool('1'), tool('2'), b, user]);
  add([system, tool('2'), b], 'forwarded', true);
  add([system, tool('2'), b], 'forwarded');
  const report = { captured: events.length, gaps: [], through: events.at(-1).traceSeq, requests };
  return { rows, events, report };
}

const inspect = ({ rows, events, report }) => localInputHistory(rows, report, events);

test('compare all message fields, separate tool content and prevent same-request and cross-boundary matches', () => {
  const b = fixture(), snapshot = structuredClone(b);
  const scan = inspect(b);
  assert.deepEqual(b, snapshot);
  assert.equal(scan.skipped.length, 0);
  assert.equal(scan.records.length, 4);
  const [one, two, three, four] = scan.records;
  assert.equal(one.repeated, 0);
  assert.equal(one.tools, 2);
  assert.equal(one.repeatedTools, 0);
  assert.equal(two.repeated, 2);
  const messages = JSON.parse(b.rows[1].saved.inputs[0].body).messages;
  const countBytes = ms => ms.reduce((a, m) => a + Buffer.byteLength(JSON.stringify(m)), 0);
  assert.equal(two.bytes, countBytes(messages));
  assert.equal(two.repeatedBytes, countBytes(messages.slice(0, 2)));
  assert.equal(two.repeatedTools, 2);
  assert.equal(two.exactTools, 1);
  assert.equal(two.examples[0].from.position, 3);
  assert.equal(two.examples[1].to.position, 3);
  assert.equal(three.repeated, 0);
  assert.equal(four.repeated, 3);
  assert.equal(four.examples[0].from.q, 3);
  assert.doesNotMatch(JSON.stringify(scan), /原始回执|not shown|old|new/);
  const embedded = runInNewContext('(' + localInputHistory.toString() + ')', { TextEncoder });
  assert.equal(JSON.stringify(embedded(b.rows, b.report, b.events)), JSON.stringify(scan));
});

test('only the selected range contributes to totals, but earlier replayed messages remain valid references', () => {
  const scan = inspect(fixture());
  const w = inputHistoryRange(scan, 3, 4);
  assert.equal(w.data.length, 1);
  assert.equal(w.replay, 1);
  assert.equal(w.prompt, 128);
  assert.equal(w.total, 133);
  assert.equal(w.cached, null);
  assert.equal(w.cachedCalls, 0);
  assert.equal(w.repeatedBytes, w.bytes);
  const withReplay = inputHistoryRange(scan, 3, 4, true);
  assert.equal(withReplay.data.length, 2);
  assert.equal(withReplay.total, 266);
  assert.equal(withReplay.cached, 64);
  assert.equal(withReplay.cachedCalls, 1);
  assert.equal(withReplay.repeated, 3);
  assert.deepEqual(withReplay.peak, { q: 3, prompt: 128 });
  for (const [from, to] of [[0, 2], [3, 2], [2, 3.1], [1, NaN]]) assert.equal(inputHistoryRange(scan, from, to), null);
});

test('missing, unverified or malformed rows do not seed future matches, including late failure within a candidate', () => {
  for (const edit of [
    b => { b.rows[0].saved.inputs = []; },
    b => { b.rows[0].saved.inputs[0].seq++; },
    b => { b.rows[0].saved.inputs[0].body += ' '; b.events[1].fields.bytes++; },
    b => { b.rows[0].saved.inputs[0].body = '{'; b.events[1].fields.bytes = 1; },
    b => { b.events[1].fields.messages.at(-1).content.bytes = 200; },
    b => { b.events[1].fields.messages[3].opaqueChars = 2; },
    b => { b.events[2].fields.validTerminal = false; },
    b => { b.report.requests[0].tries.push(b.report.requests[0].tries[0]); },
    b => { b.report.requests[0].tries[0].dispatches[0].blocked = 6; },
    b => { b.report.requests[0].tries[0].state = 'provisional'; },
    b => { b.report.requests[0].tries[0].source = 'unattributed'; },
    b => { b.report.requests[0].tries[0].usage.totalTokens = 134; },
    b => { b.events[1].dispatchId = 'wrong'; },
    b => { b.events[2].attemptId = 'wrong'; },
  ]) {
    const b = fixture();
    edit(b);
    const scan = inspect(b);
    assert.equal(scan.records.length, 3, edit.toString());
    assert.equal(scan.skipped[0].q, 1);
    assert.equal(scan.records[0].repeated, 0);
    assert.equal(scan.records[0].repeatedTools, 0);
  }
});

function receiptFixture() {
  const b = fixture();
  const [first, second] = b.report.requests;
  const read = (observedAt, call) => ({
    run: 'R', tool: 'read_file', seq: 1, entered: observedAt - 2, returned: observedAt - 1,
    observedAt, journalResult: 100 + observedAt, error: false, execution: 'returned', call,
    read: { coverage: 'whole', version: 'v', exactUtf8: true, pathId: 'p', bytes: 3 },
    content: 'receipt', pathId: 'p', rawEqualsReceipt: true,
  });
  const old = read(4, 'a'), again = read(18, 'b');
  again.seq = 14;
  const input = b.rows[0].saved.inputs[0];
  const v = JSON.parse(input.body);
  v.messages[1].tool_call_id = '0';
  input.body = JSON.stringify(v);
  b.report.actions = [old, again];
  for (const a of b.report.actions) b.events.push({
    traceSeq: a.observedAt, kind: 'journal.link', runId: a.run, journalSeq: a.journalResult,
    fields: { type: 'tool.finished', call: a.call, content: { version: a.content }, error: a.error },
  });
  b.events.sort((a, b) => a.traceSeq - b.traceSeq);
  b.report.captured = b.events.length;
  // A tool message can share its text with other receipts. Only the
  // identified ledger entries at these exact positions are comparable.
  for (const [q, pairs] of [[first, [[2, old]]], [second, [[1, old], [2, again]]]]) {
    const wire = b.events.find(e => e.traceSeq === q.wire);
    q.inputs = wire.fields.messages.map(() => ({}));
    for (const [i, a] of pairs) {
      const m = wire.fields.messages[i];
      m.call = a.call;
      m.content.version = a.content;
      q.inputs[i] = { call: a.call, kind: 'journal_position', role: 'tool', version: a.content,
        source: a.observedAt, journal: a.journalResult, position: i };
    }
  }
  return b;
}

test('a repeated receipt, a second read and another error may have identical text', () => {
  const b = receiptFixture();
  const later = b.report.actions[1];
  const row = b.events.find(e => e.traceSeq === later.observedAt);
  const info = x => inspect(x).records[1];
  const result = info(b);
  assert.deepEqual([result.repeatedTools, result.exactTools, result.carried, result.distinct, result.readAgain],
    [2, 1, 1, 1, 1]);
  assert.deepEqual(result.examples.map(v => v.match), ['same', 'read']);
  for (const edit of [
    x => { x.report.requests[1].inputs[2].source++; },
    x => { x.report.requests[1].inputs[2].journal++; },
    x => { x.report.requests[1].inputs[2].version = 'other'; },
    x => { x.report.actions[1].execution = 'id_reused'; },
    x => { x.report.actions.push(x.report.actions[1]); },
    x => { x.events.find(e => e.traceSeq === x.report.actions[1].observedAt).fields.error = true; },
    x => {
      const input = x.rows[1].saved.inputs[0];
      const v = JSON.parse(input.body);
      v.messages[1].tool_call_id = '2';
      input.body = JSON.stringify(v);
    },
    x => { x.events.find(e => e.traceSeq === x.report.requests[1].wire).fields.messages[1].call = 'b'; },
  ]) {
    const altered = structuredClone(b);
    edit(altered);
    assert.equal(info(altered).examples[1].match, 'unknown', edit.toString());
    assert.equal(info(altered).repeatedTools, 2);
  }
  for (const change of [{ version: 'v2' }, { exactUtf8: false }, { coverage: 'selection' }, { bytes: 4 }]) {
    const altered = structuredClone(b);
    Object.assign(altered.report.actions[1].read, change);
    assert.equal(info(altered).examples[1].match, 'other');
  }
  row.fields.error = later.error = true;
  assert.equal(info(b).examples[1].match, 'error');
  assert.equal(info(b).errors, 1);
  assert.equal(info(b).readAgain, 0);
});

test('a visible capture gap stops comparison even if a restricted cursor omits it from the overview', () => {
  const b = fixture();
  b.events.splice(3, 0, { kind: 'capture.gap', traceSeq: 14, fields: { lostKind: 'tool.effect' } });
  b.report.requests.length = 1;
  Object.assign(b.report, { through: 13, captured: 3, gaps: ['cursor_restricted'] });
  assert.equal(inspect(b).records.length, 1);
  Object.assign(b.report, { through: 14, captured: 4 });
  const invalid = inspect(b);
  assert.equal(invalid.incomplete, true);
  assert.deepEqual(invalid.records, []);
});

test('honour the cursor and fail closed on conflicting anchors, gaps and size limits', () => {
  const prefix = fixture();
  prefix.report.requests.length = 1;
  prefix.report.through = prefix.events[2].traceSeq;
  prefix.report.captured = 3;
  const s = inspect(prefix);
  prefix.rows.length = 1;
  prefix.events.length = 3;
  assert.deepEqual(s, inspect(prefix));
  assert.equal(s.records.length, 1);
  for (const edit of [
    b => b.rows.push(b.rows[1]),
    b => b.events.splice(2, 1),
    b => b.report.gaps.push('dropped'),
    b => { b.report.requests[1].q = 4; },
    b => { b.report.captured = 150000; },
    b => { b.rows.at(-1).saved.inputs[0].body = 'x'.repeat(2 * 1024 * 1024 + 1); },
  ]) {
    const b = fixture();
    edit(b);
    const invalid = inspect(b);
    assert.equal(invalid.incomplete, true);
    assert.deepEqual(invalid.records, []);
    assert.equal(inputHistoryRange(invalid, 1, 4), null);
  }
});
