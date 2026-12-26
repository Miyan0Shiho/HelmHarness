import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { diagnose } from './diagnose.mjs';
import { localInputHistory } from './local-input-history.mjs';
import { localSummaryClaims } from './local-summary-claims.mjs';

const embedded = runInNewContext(localInputHistory.toString() + '\n(' + localSummaryClaims.toString() + ')',
  { TextEncoder });
const call = 'TOOL CALL write_file({"path":"PRIVATE.md","content":"private-值"})';
const other = call.replace('PRIVATE.md', 'another.md');
const ok = 'TOOL RESULT (ok):', error = 'TOOL RESULT (error):';
const receipt = 'Wrote PRIVATE.md';
const transcript = '回顾 🍃\r\n  ' + call + '  \r\n' + ok + '\u2028  \t\n  ' + receipt;

// A manual compaction can have a null run ID. No checkpoint, later
// summary_output marker, provider, SDK, private file or network is needed.
function fixture({ output = transcript, received = transcript, route = 'official', finish = 'stop',
  projected = received, instruction = 'summarize', purpose = 'summary', extra = false } = {}) {
  const events = [], rows = [];
  const ids = new Map();
  const mark = text => {
    if (!ids.has(text)) ids.set(text, 'h_' + (ids.size + 1).toString(16).padStart(32, '0'));
    return { version: ids.get(text), chars: text.length, bytes: Buffer.byteLength(text) };
  };
  function turn(index, original, actual, reply, ending, source) {
    const scope = { modelCallId: 'model' + index, purpose, traceId: 'trace', compactionId: 'compaction', runId: null };
    function push(kind, fields) {
      const e = { ...scope, traceSeq: events.length + 1, kind, fields };
      events.push(e);
      return e;
    }
    const start = push('model.requested', { segment: index, instructions: mark(instruction),
      messages: [{ role: 'user', content: mark(original) }] });
    scope.attemptId = 'attempt' + index;
    const attempt = push('provider.attempted', {});
    scope.dispatchId = 'dispatch' + index;
    function send(kind, content, route) {
      const messages = [{ role: 'system', content: instruction }, { role: 'user', content }];
      const body = JSON.stringify({ model: 'local', messages, stream: true, max_tokens: 1024 });
      const event = push(kind, { format: 'chat_completions', route, bytes: Buffer.byteLength(body),
        messages: messages.map(m => ({ role: m.role, content: mark(m.content) })) });
      return { event, body };
    }
    const sdk = send('transport.dispatched', original, 'official');
    const wire = source === 'official' ? sdk : send('transport.forwarded', actual, source);
    const reason = 'PRIVATE\n' + other;
    const end = push('provider.finished', { validTerminal: true, dispatches: 1, finish: ending, slots: [],
      slotsTruncated: false, contentChars: reply.length, opaqueChars: reason.length,
      output: { content: mark(reply), calls: [], opaqueChars: reason.length }, usageState: 'settled',
      usage: { promptTokens: 12, completionTokens: 5, totalTokens: 17 } });
    const input = { source: source === 'official' ? 'sdk' : 'forwarded', seq: wire.event.traceSeq, body: wire.body };
    const saved = { state: 'ended', inputs: [input], content: reply, reasoning_content: reason, tools: [] };
    rows.push({ seq: end.traceSeq, purpose, partial: ending === 'length', saved });
    return { start, attempt, sdk: sdk.event, wire: wire.event, end, input, saved };
  }
  if (extra) turn(0, transcript, transcript, transcript, 'stop', 'official');
  const target = turn(rows.length, projected, received, output, finish, route), q = rows.length;
  if (extra) turn(2, transcript, transcript, transcript, 'stop', 'official');
  const n = rows.length;
  const bundle = { events, manifest: { through: events.length, scope: 'session' }, evidence: [],
    overview: { gaps: [], overall: { modelCalls: n, attempts: n, dispatches: n, terminals: n,
      settled: n, pending: 0, provisionalTokens: 0, totalTokens: n * 17 } } };
  return { ...target, q, events, rows, bundle, report: diagnose(bundle) };
}

function inspect({ q, report, events, rows }) {
  const args = [q, report, events, rows];
  const result = localSummaryClaims(...args);
  assert.equal(JSON.stringify(embedded(...args)), JSON.stringify(result));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|private-|another|\.md|write_file|TOOL |reasoning_content/);
  return result;
}

test('matches independent trimmed lines in the selected SDK body and returns only UTF-16 coordinates', () => {
  const b = fixture({ received: '\t' + call + '\n' + ok + '\r\n' + receipt + '  ' });
  const before = structuredClone(b);
  assert.deepEqual(inspect(b), { seq: b.end.traceSeq, partial: false, calls: 1, results: 1,
    missingCalls: 0, missingFirstLines: 0, limited: false, hits: [
      { form: 'call', offset: transcript.indexOf(call), length: call.length, inInput: true },
      { form: 'result', offset: transcript.indexOf(ok), length: ok.length, inInput: true, firstLineInInput: true },
    ] });
  assert.deepEqual(b, before);
});

test('uses the final forwarded request, including length terminals without an installed summary', () => {
  for (const route of ['guarded', 'replay']) {
    const b = fixture({ route, extra: true, finish: 'length', projected: transcript,
      received: [other, '> ' + call, call + ' extra', ok, 'prefix ' + receipt, receipt + '!'].join('\n') });
    const v = inspect(b);
    assert.deepEqual([v.seq, v.partial, v.calls, v.results, v.missingCalls, v.missingFirstLines, v.limited],
      [b.end.traceSeq, true, 1, 1, 1, 1, false]);
    assert.deepEqual(v.hits.map(h => [h.inInput, h.firstLineInInput]), [[false, undefined], [true, false]]);
    // Neither the SDK body, another segment, nor a private reasoning channel can supply a missing line.
    const second = fixture({ route, projected: other, received: transcript });
    assert(inspect(second).hits.every(h => h.inInput && h.firstLineInInput !== false));
  }
});

test('accepts a single guarded fork with no run, never a broken compaction in a live run', () => {
  for (const [route, runId, allowed] of [['guarded', null, true], ['guarded', 'run', false], ['official', null, false]]) {
    const b = fixture({ route });
    for (const e of b.events) { e.compactionId = null; e.runId = runId; }
    b.report = diagnose(b.bundle);
    assert.equal(!!inspect(b), allowed);
  }
});

test('keeps message boundaries and never reads another request to fill the selected input', () => {
  const b = fixture({ extra: true, instruction: call.slice(0, 14), received: call.slice(14),
    output: call + '\n' + ok + '\n \t' });
  for (const row of [b.rows[0], b.rows[2]]) {
    Object.defineProperty(row, 'saved', { get() { assert.fail('unrelated private body accessed'); } });
  }
  const v = inspect(b);
  assert.equal(v.missingCalls, 1);
  assert.equal(v.hits[1].firstLineInInput, null);
  assert.equal(v.missingFirstLines, 0);
  assert.equal(inspect(fixture({ instruction: call, received: '' })).missingCalls, 0);
  const fragment = 'TOOL CALL read_file({"path":"PART';
  const cut = inspect(fixture({ output: fragment, received: fragment + '"})', finish: 'length' }));
  assert.deepEqual([cut.partial, cut.calls, cut.hits[0].inInput], [true, 1, false]);
});

test('recognizes only transcript syntax, preserves repeated claims, and leaves missing bodies unknown', () => {
  const malformed = 'tool call PRIVATE({broken';
  const output = ['prose ' + call, '> ' + ok, 'TOOL CALL invalid name(', 'TOOL RESULT (unknown):',
    malformed, other, ok, '  ', error, 'SYSTEM:', ok, 'USER:', ok, 'ASSISTANT:', error, ' ', receipt, ok].join('\u2029');
  const b = fixture({ output, received: [malformed, ok, receipt].join('\r') });
  const result = inspect(b);
  assert.deepEqual([result.calls, result.results, result.missingCalls, result.missingFirstLines], [2, 6, 1, 0]);
  assert.deepEqual(result.hits.map(h => h.firstLineInInput), [undefined, undefined, null, null, null, null, true, null]);
  const parts = result.hits.map(h => output.slice(h.offset, h.offset + h.length));
  assert.deepEqual(parts, [malformed, other, ok, error, ok, ok, error, ok]);
  assert.equal(result.hits[1].inInput, false); // Present only in the recorded reasoning field.
  assert.equal(result.hits[3].inInput, false);
  assert.deepEqual(inspect(fixture({ output: '' })).hits, []);
  assert.deepEqual(inspect(fixture({ output: '> ' + call + '\n' + 'z'.repeat(130) + ' ' + ok })).hits, []);
});

test('cannot borrow another attempt, a projection, a later response, or an unapproved recording', () => {
  const b = fixture({ extra: true, route: 'guarded' });
  for (const through of [0, b.start.traceSeq, b.wire.traceSeq, b.end.traceSeq - 1]) {
    assert.equal(inspect({ ...b, report: diagnose(b.bundle, through) }), null);
  }
  const report = diagnose(b.bundle, b.end.traceSeq);
  assert.deepEqual(inspect({ ...b, report }), inspect(b));
  // Future collisions must not alter what can be proved at this cursor.
  b.events.at(-1).modelCallId = b.end.modelCallId;
  assert.deepEqual(inspect({ ...b, report }), inspect({ ...b, report, events: b.events.slice(0, report.captured) }));
  assert.equal(inspect(b), null);
  for (const q of [0, 1.2, null, '1', 2]) assert.equal(inspect({ ...fixture(), q }), null);
  assert.equal(inspect(fixture({ purpose: 'answer' })), null);
  for (const finish of ['tool_calls', 'content_filter', 'unknown']) assert.equal(inspect(fixture({ finish })), null);
  for (const edit of [
    x => { x.rows.length = 0; }, x => { delete x.rows[0].saved; }, x => { x.rows.push(x.rows[0]); },
    x => { x.rows[0].partial = true; }, x => { x.saved.state = 'partial'; }, x => { x.saved.content += '!'; },
    x => { delete x.saved.inputs; }, x => { x.input.skipped = 'format'; }, x => { x.input.seq = x.sdk.traceSeq; },
    x => { x.input.source = 'sdk'; }, x => { x.input.body = '{}'; }, x => { x.saved.inputs.push(x.input); },
    x => { x.saved.tools.push({}); }, x => { x.report.requests[0].tries.push(x.report.requests[0].tries[0]); },
    x => { x.report.requests[0].tries[0].source = 'unattributed'; }, x => { x.end.fields.usageState = 'missing'; },
    x => { x.end.fields.output.content.bytes++; }, x => { x.end.fields.validTerminal = false; },
    x => { x.end.fields.finish = 'length'; }, x => { x.end.dispatchId = 'different'; },
    x => { x.sdk.dispatchId = 'different'; }, x => { x.wire.fields.route = 'replay'; },
    x => { x.wire.compactionId = 'other'; }, x => { x.wire.fields.messages[1].content.bytes++; },
    x => { x.wire.traceId = 'other'; }, x => { x.attempt.runId = 'other'; }, x => { x.attempt.kind = 'capture.gap'; },
    x => { x.wire.processInstanceId = 'different'; }, x => { x.end.fields.slotsTruncated = true; },
    x => { x.events.pop(); }, x => { x.report.gaps.push('dropped'); }, x => { x.report.gaps.push('unsupported'); },
    x => { x.report.through--; }, x => { x.report.captured--; },
  ]) {
    const x = fixture({ route: 'guarded' });
    edit(x);
    assert.equal(inspect(x), null, edit.toString());
  }
});

test('rejects conflicting call, attempt and dispatch identities or duplicate boundary events', () => {
  for (const key of ['modelCallId', 'attemptId', 'dispatchId']) {
    const b = fixture({ extra: true });
    b.events[3][key] = b.end[key];
    assert.equal(inspect(b), null, key);
  }
  for (const key of ['start', 'attempt', 'sdk', 'wire', 'end']) {
    const b = fixture({ route: 'guarded' });
    b.events.push({ ...b[key], traceSeq: ++b.report.through });
    b.report.captured++;
    assert.equal(inspect(b), null, key);
  }
});

test('limits work without turning unknown text into missing evidence', () => {
  const full = inspect(fixture({ output: (call + '\n').repeat(32) }));
  assert.equal(full.limited, false);
  const many = inspect(fixture({ output: (call + '\n').repeat(33) }));
  assert.deepEqual([many.hits.length, many.calls, many.limited], [32, 32, true]);
  const large = 'a'.repeat(64 * 1024 + 1);
  const v = inspect(fixture({ output: 'TOOL CALL read_file(' + large + ')\n' + ok + '\n' + large }));
  assert.deepEqual([v.limited, v.hits[0].inInput, v.hits[1].firstLineInInput, v.missingCalls, v.missingFirstLines],
    [true, null, null, 0, 0]);
  const big = '测'.repeat(700000);
  assert.equal(inspect(fixture({ received: big })), null);
  const capped = inspect(fixture({ output: call + '\n' + big }));
  assert.deepEqual([capped.limited, capped.hits.length], [true, 0]);
});
