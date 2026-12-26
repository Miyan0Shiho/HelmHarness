import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { asLines, readExport, sha, verify } from './format.mjs';
import { diagnose } from './diagnose.mjs';
import { build, frameWindow, snapshot, page } from './view.mjs';

const ref = n => 'h_' + n.toString(16).padStart(32, '0');
const catalog = { version: ref(1), markers: [{ label: 'CHECK', chars: 5, literalId: ref(2) }], tags: [] };
const detail = { version: ref(3), contentVersion: ref(4), tags: [{ label: 'CHECK', start: 0, end: 5 }] };
const hit = { version: ref(4), catalog: ref(1), chars: 5, state: 'positions', detail: ref(3) };
const miss = { version: ref(5), catalog: ref(1), chars: 10, state: 'redacted' };
function sample(inputs = [hit, miss, hit], evidence = [catalog, detail]) {
  const events = inputs.map((content, i) => ({
    traceSeq: 3 * i + 1, traceId: ref(10), eventId: ref(i + 20), schemaVersion: 1,
    step: i, purpose: 'answer', runId: ref(11), kind: 'model.requested', modelCallId: ref(100 + i),
    fields: { messages: [{ role: 'user', content }] },
  }));
  const through = events.at(-1).traceSeq;
  const overview = { traceId: ref(10), through, rows: events.length, gaps: [], schemaVersion: 1, overall: {
    modelCalls: events.length, attempts: 0, dispatches: 0, terminals: 0, pending: 0,
    settled: 0, totalTokens: 0, provisionalTokens: 0,
  } };
  const text = JSON.stringify({ overview, events, evidence });
  return { manifest: { format: 'helmharness-trace', schemaVersion: 1, through, scope: 'session',
    includesRawProtocol: false, untrustedData: true, size: Buffer.byteLength(text), sha256: sha(text) }, overview, events, evidence };
}

test('a paid length finish can be all reasoning, or an unusable partial summary, even with valid usage', () => {
  const b = sample([hit, hit]);
  const row = b.events[1];
  row.kind = 'provider.finished';
  row.purpose = 'summary';
  row.fields = { validTerminal: true, finish: 'length', usageState: 'settled',
    usage: { promptTokens: 123, completionTokens: 2048, totalTokens: 2171, reasoningTokens: 2048 },
    contentChars: 0, slots: [] };
  const codes = cursor => diagnose(b, cursor).anomalies.map(a => a.code);
  assert.deepEqual(codes(1), []);
  assert.deepEqual(codes(), ['output_limit', 'reasoning_only_limit', 'incomplete_summary']);
  row.fields.contentChars = 42;
  row.fields.usage.reasoningTokens = 1117;
  assert.deepEqual(codes(), ['output_limit', 'incomplete_summary']);
  row.fields.contentChars = 0;
  row.fields.usage.reasoningTokens = 2048;
  row.fields.usageState = 'provisional';
  row.purpose = 'answer';
  assert.deepEqual(codes(), ['output_limit']);
});

test('JSONL round trip preserves the original digest, missing pages and tampered fields fail closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hh-reader-'));
  try {
    const bundle = sample(), path = join(dir, 'a.jsonl');
    const lines = asLines(bundle);
    writeFileSync(path, lines);
    assert.deepEqual(readExport(path).bundle, bundle);
    writeFileSync(path, lines.split('\n').filter((_, i) => i !== 2).join('\n'));
    assert.throws(() => readExport(path), /INTEGRITY/);
    const tampered = sample();
    tampered.events[0].traceSeq = 2;
    assert.throws(() => verify(tampered), /INTEGRITY/);
    const bad = sample();
    bad.events[2].traceSeq = 1;
    const { overview, events, evidence } = bad;
    bad.manifest.sha256 = sha(JSON.stringify({ overview, events, evidence }));
    assert.throws(() => verify(bad), /UNORDERED/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a non-contiguous global cursor is valid and forward-only analysis cannot see a future recovery', () => {
  const bundle = sample();
  verify(bundle);
  const all = diagnose(bundle);
  assert.deepEqual(all.gaps, []);
  assert.deepEqual(all.markers[0].spans.map(span => span.transition), ['seen', 'lost', 'restored']);
  const limited = diagnose(bundle, 4);
  assert.equal(limited.partial, true);
  assert.equal(limited.totals.modelCalls, 2);
  assert.equal(limited.markers[0].spans.at(-1).transition, 'lost');
  assert.equal(limited.requests.length, 2);
  assert.equal(diagnose(bundle, 0).markers.length, 0);
});

test('legacy entries with identical versions keep each occurrence within its own grant', async () => {
  const { inspect } = await import('./inspect.mjs');
  const common = { version: ref(8), chars: 5 };
  const none = { ...common, state: 'not_captured' };
  const allow = { ...common, state: 'reviewed', catalog: ref(1) };
  const positions = { ...allow, state: 'positions' };
  const suppressed = { ...common, state: 'redacted', catalog: ref(1) };
  const proof = { version: ref(8), publicText: 'CHECK', tags: detail.tags };
  for (const pair of [[none, allow], [allow, none]]) {
    const b = sample([...pair, suppressed, miss], [catalog, proof]);
    verify(b);
    const r = diagnose(b);
    const index = pair.indexOf(none);
    assert.deepEqual(r.requests[index].visible, []);
    assert.deepEqual(r.requests[index].unavailable, ['CHECK']);
    assert.deepEqual(r.requests[1 - index].visible, ['CHECK']);
    assert.deepEqual(r.requests[2].visible, []);
    assert.deepEqual(r.requests[2].unavailable, []);
    assert.deepEqual(diagnose(b, 1).requests[0].visible, r.requests[0].visible);
    assert.equal(snapshot(b, 1).data.evidence.some(e => e.publicText), index === 1);
  }
  const mixed = sample([positions, allow], [catalog, proof]);
  assert.deepEqual(diagnose(mixed, 1).requests[0].visible, ['CHECK']);
  const before = snapshot(mixed, 1).data.evidence.find(e => e.version === common.version);
  assert.deepEqual(inspect(mixed, ['s1']).blocks[0].value.evidence.at(-1), before);
  assert.equal(inspect(mixed, ['s4']).blocks[0].value.evidence.at(-1).publicText, 'CHECK');
  assert.deepEqual(before.tags, detail.tags);
  assert.equal(before.publicText, undefined);
  assert.equal(snapshot(mixed).data.evidence.at(-1).publicText, 'CHECK');
  const malformed = sample([{ ...hit, state: 'not_captured' }, { ...hit, state: 'reviewed' }],
    [catalog, { ...detail, publicText: 'CHECK' }]);
  assert.equal(snapshot(malformed, 1).data.evidence.some(e => e.publicText), false);
  assert.deepEqual(diagnose(malformed).requests[0].visible, []);
});

test('unreviewed, expired, clipped or redefined labels never imply absence', () => {
  const unreviewed = { version: ref(6), state: 'not_captured', chars: 12 };
  const clipped = { ...hit, state: 'truncated', detail: ref(7) };
  const data = sample([hit, unreviewed, clipped], [catalog, detail,
    { version: ref(7), contentVersion: hit.version, tags: [], clipped: true }]);
  assert.deepEqual(diagnose(data).markers[0].spans.map(s => s.status), ['seen', 'unknown']);
  assert.equal(diagnose(sample([miss], [])).reviewed, 0);
  const redefined = sample([hit, miss], [catalog, detail,
    { ...catalog, version: ref(9), markers: [{ ...catalog.markers[0], literalId: ref(8) }] }]);
  assert.ok(diagnose(redefined).gaps.includes('redefined_marker'));
  assert.equal(diagnose(redefined).reviewed, 0);
  assert.equal(diagnose(sample([hit], [catalog])).markers[0].spans[0].status, 'unknown');
});

test('a full presence pass can prove absence while clipped ranges still remain partial', () => {
  const clipped = { ...hit, state: 'truncated', detail: ref(7) };
  const index = { ...catalog, markers: [...catalog.markers, { label: 'MISS', chars: 5, literalId: ref(90) }] };
  const entry = { ...detail, version: ref(7), clipped: true };
  const a = diagnose(sample([clipped], [index, entry]));
  const b = diagnose(sample([clipped], [index, { ...entry, completePresence: true }]));
  assert.deepEqual(a.requests[0].unavailable, ['MISS']);
  assert.deepEqual(b.requests[0].unavailable, []);
  assert.ok(b.gaps.includes('position_limit'));
  assert.equal(b.markers[1].spans[0].status, 'absent');
});

test('changing tool labels or approval events cannot fabricate an executed change', () => {
  const a = diagnose(sample());
  assert.equal(a.counts.executed, 0);
  assert.equal(a.counts.effects, 0);
  const b = sample();
  b.events[0].fields = { type: 'message.assistant', calls: [{ call: 'c', tool: 'write_file', arguments: hit }] };
  b.events[1].fields = { type: 'approval.requested', call: 'c', approval: 'a' };
  b.events[2].fields = { type: 'approval.resolved', approval: 'a', decision: 'approved' };
  for (const row of b.events) row.kind = 'journal.link';
  const report = diagnose(b);
  assert.equal(report.actions[0].approval, 'approved');
  assert.equal(report.actions[0].execution, 'unknown');
  assert.equal(report.actions[0].disk, 'unknown');
  assert.ok(report.gaps.includes('ledger_inconsistent'));
});

test('an exact receipt match needs no plaintext or markers and never crosses a call ID', () => {
  const receipt = { version: ref(41), state: 'not_captured', chars: 30, bytes: 30 };
  const b = sample([miss, miss, miss, miss, miss], []);
  const [proposal, prepare, result, wrong, correct] = b.events;
  for (const event of [proposal, result]) event.kind = 'journal.link';
  proposal.fields = { type: 'message.assistant', calls: [{ call: ref(40), tool: 'read_file', arguments: miss }] };
  prepare.kind = 'tool.decision';
  prepare.fields = { stage: 'prepare', path: miss, call: ref(40) };
  result.fields = { type: 'tool.finished', role: 'tool', call: ref(40), error: false, content: receipt };
  wrong.fields.messages = [{ role: 'tool', call: ref(42), content: receipt }];
  correct.fields.messages = [{ role: 'tool', call: ref(40), content: receipt }];
  const a = diagnose(b).actions[0];
  assert.equal(a.nextReceiptQ, 2);
  assert.equal(a.nextReceiptBoundary, 'projection');
  assert.equal(a.nextMatchedMarkerQ, null);
  assert.equal(a.pathSource, 'prepared');
  assert.equal(a.disk, 'unknown');
  assert.equal(diagnose(b, wrong.traceSeq).actions[0].nextReceiptQ, null);
});

function transformedError() {
  const b = sample(Array(7).fill(miss), []);
  const [proposal, receipt, budget, request, attempted, sdk, forwarded] = b.events;
  const call = ref(71), content = { version: ref(73), bytes: 109, chars: 109 };
  proposal.kind = 'journal.link';
  proposal.fields = { type: 'message.assistant', role: 'assistant', calls: [{ call, tool: 'read_file', arguments: miss }] };
  receipt.kind = 'journal.link';
  receipt.fields = { type: 'tool.finished', role: 'tool', call, content, error: true };
  budget.kind = 'context.budget';
  budget.step = request.step;
  budget.fields = { historyRange: [1,2], historyCandidates: 2, countProjected: 1 };
  request.fields.messages = [{ role: 'tool', call, content }];
  attempted.kind = 'provider.attempted';
  sdk.kind = 'transport.dispatched';
  forwarded.kind = 'transport.forwarded';
  for (const e of [attempted, sdk, forwarded]) {
    e.modelCallId = request.modelCallId;
    e.attemptId = ref(76);
  }
  for (const e of [sdk, forwarded]) {
    e.dispatchId = ref(77);
    e.fields = { format: 'chat_completions', messages: [{ role: 'tool', call, content: e === sdk
      ? content : { version: ref(74), chars: 49, bytes: 49 } }] };
  }
  forwarded.fields.transform = 'workspace_normalized';
  return b;
}

test('a forwarded error with changed text keeps its SDK match without becoming an exact delivery', () => {
  const b = transformedError(), [, , , , , sdk, forwarded] = b.events;
  const at = n => diagnose(b, n).actions[0];
  assert.equal(at(sdk.traceSeq).nextReceiptBoundary, 'sdk');
  assert.equal(at(sdk.traceSeq).transformedReceipt, null);
  assert.equal(at().nextReceiptQ, null);
  assert.deepEqual(at().transformedReceipt, { q: 1, position: 0, sdk: sdk.traceSeq, forwarded: forwarded.traceSeq,
    transform: 'workspace_normalized', originalBytes: 109, sentBytes: 49 });
  forwarded.fields.messages = sdk.fields.messages;
  assert.equal(at().nextReceiptBoundary, 'forwarded');
  assert.equal(at().transformedReceipt, null);
});

test('a changed receipt needs a stable history position and an unambiguous pair of manifests', () => {
  for (const change of [
    rows => { rows[2].fields.historyCandidates = 3; }, rows => { rows[6].fields.messages[0].call = ref(123); },
    rows => { rows[5].fields.messages[0].content = hit; }, rows => { rows[6].attemptId = ref(120); },
    rows => { rows[6].fields.messages.unshift({ role: 'user', content: hit }); },
    rows => { rows[6].fields.messages[0].role = 'assistant'; }, rows => { rows[6].dispatchId = ref(123); },
  ]) {
    const b = transformedError();
    change(b.events);
    assert.equal(diagnose(b).actions[0].transformedReceipt, null);
  }
});

test('prefix files physically omit outcomes, full identifiers, later labels, future excerpts and unrelated records', () => {
  const future = { version: ref(61), catalog: ref(62), chars: 11, detail: ref(63), state: 'reviewed' };
  const items = [catalog, detail,
    { version: ref(62), markers: [{ label: 'AFTER', chars: 5, literalId: ref(64) }], tags: [] },
    { version: ref(63), contentVersion: ref(61), tags: [], publicText: 'AFTER VALUE' },
    { version: ref(65), contentVersion: ref(66), tags: [], publicText: 'UNUSED' },
  ];
  const b = sample([hit, miss, future], items);
  const dir = mkdtempSync(join(tmpdir(), 'hh-cut-'));
  try {
    const file = join(dir, 'input.json');
    const partial = join(dir, 'early');
    const full = join(dir, 'full');
    const src = JSON.stringify(b);
    writeFileSync(file, src);
    build(file, partial, 4);
    build(file, full);
    assert.deepEqual(readdirSync(partial).sort(), ['files.json', 'index.html', 'report.json']);
    assert.deepEqual(readExport(join(full, 'events.jsonl')).bundle, b);
    const get = (folder, name) => readFileSync(join(folder, name), 'utf8');
    const frame = folder => JSON.parse(Buffer.from(get(folder, 'index.html')
      .match(/<script id="packet"[^>]*>([^<]+)<\/script>/)[1], 'base64').toString());
    assert.equal(frame(full).data.evidence.length, 4);
    assert.equal(frame(partial).data.evidence.length, 2);
    assert.deepEqual(frame(partial).data.overview, {});
    assert.deepEqual(JSON.parse(get(partial, 'report.json')), JSON.parse(JSON.stringify(diagnose(b, 4))));
    for (const text of [get(partial, 'files.json'), get(partial, 'report.json'), JSON.stringify(frame(partial))]) {
      for (const hidden of ['AFTER', 'UNUSED', ref(61), ref(65), b.events[2].eventId, sha(src), b.manifest.sha256])
        assert.equal(text.includes(hidden), false);
    }
    // Replacing only the last answer must not change *any* byte of the partial result.
    const other = sample([hit, miss, miss], items.slice(0, 2));
    writeFileSync(file, JSON.stringify(other));
    const second = join(dir, 'other');
    build(file, second, 4);
    for (const name of readdirSync(partial)) assert.equal(get(partial, name), get(second, name));
    assert.throws(() => build(file, partial), /EEXIST/);
    assert.throws(() => snapshot(b, -1), /INVALID_CURSOR/);
    assert.throws(() => snapshot(b, 100), /INVALID_CURSOR/);
    assert.equal(snapshot(b, 0).data.evidence.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('HTML compiles untrusted content as inert data and authorises only the local script and style by hash', () => {
  const payload = '</script><img src=https://invalid.example/ onerror=alert(0)>';
  const b = sample([{ ...hit, state: 'reviewed' }], [catalog, { ...detail, publicText: payload }]);
  const html = page(snapshot(b));
  assert.ok(html.includes("connect-src 'none'"));
  assert.ok(!html.includes(payload));
  assert.ok(!html.includes('unsafe-inline'));
  const hash = text => Buffer.from(sha(text), 'hex').toString('base64');
  for (const m of html.matchAll(/<(script|style)>([\s\S]*?)<\/\1>/g))
    assert.ok(html.includes(m[1] + "-src 'sha256-" + hash(m[2]) + "'"));
  assert.equal((html.match(/<script/g) ?? []).length, 2);
});

test('only private pages embed the input material checks', () => {
  const frame = snapshot(sample());
  const ordinary = page(frame), chooser = page(), privatePage = page({ ...frame, local: {} });
  for (const name of ['localSplits', 'localSplitTrail', 'localTables', 'localCitations', 'localInputHistory', 'inputHistoryRange', 'localReadDestinations', 'readDestinationRange']) {
    const token = 'function ' + name + '(';
    assert.ok(privatePage.includes(token));
    assert.ok(!ordinary.includes(token) && !chooser.includes(token));
  }
});

test('same marker set with a different first message never becomes a verified forwarding match', () => {
  const b = sample([hit, hit, hit, hit]);
  const [r, a, d, f] = b.events;
  for (const e of [a, d, f]) { e.modelCallId = r.modelCallId; e.attemptId = ref(72); }
  a.kind = 'provider.attempted';
  d.kind = 'transport.dispatched';
  f.kind = 'transport.forwarded';
  for (const e of [d, f]) {
    e.fields.format = 'chat_completions';
    e.dispatchId = ref(71);
    e.fields.bytes = 700;
    e.fields.messages.unshift({ role: 'system', content: miss });
  }
  r.fields.instructions = miss;
  f.fields.transform = 'unchanged';
  f.fields.messages[0] = { role: 'system', content: { ...miss, version: ref(73) } };
  const observed = diagnose(b);
  const sent = observed.requests[0].tries[0].dispatches[0];
  assert.equal(sent.matchedMarkers, true);
  assert.equal(sent.encoding.state, 'same_observed');
  assert.deepEqual(sent.forwarding.changes, [{ index: 0, role: 'system', parts: ['content'] }]);
  assert.equal(observed.anomalies[0].code, 'forwarding_conflict');
  assert.deepEqual(diagnose(b, d.traceSeq).anomalies, []);
  f.fields.transform = 'workspace_normalized';
  assert.deepEqual(diagnose(b).anomalies, []);
  f.fields.messages.pop();
  assert.equal(diagnose(b).requests[0].tries[0].dispatches[0].forwarding.state, 'count_changed');
  assert.equal(diagnose(b).anomalies[0].code, 'forwarding_conflict');
});

function memoryTimeline() {
  const b = sample(Array(7).fill(hit));
  const [first, before, old, source, budget, answer, sent] = b.events;
  const previous = { role: 'assistant', content: hit, opaqueChars: 51 };
  for (const [injection, q, text] of [[first, before, hit], [source, answer, miss]]) {
    injection.kind = 'context.sources';
    injection.step = q.step;
    injection.fields = { rendered: text, sources: [{ kind: 'memory', selection: 'included', text,
      memory: { selectedNotes: 1, summarySelected: false } }] };
    q.fields.instructions = text;
    q.fields.nonBlankInstructions = true;
  }
  old.kind = 'journal.link';
  old.fields = { type: 'message.assistant', ...previous };
  budget.kind = 'context.budget';
  budget.step = answer.step;
  budget.fields = { historyRange: [0, 1], historyCandidates: 1, countProjected: 1 };
  answer.fields.messages = [previous];
  sent.kind = 'transport.dispatched';
  sent.modelCallId = answer.modelCallId;
  sent.fields = { format: 'chat_completions', messages: [{ role: 'system', content: miss }, { ...previous }] };
  return b;
}

test('an aggregate memory change points to retained historical opaque fields only after dispatch', () => {
  const b = memoryTimeline();
  const [first,, old, source,, answer, sent] = b.events;
  const shifts = cursor => diagnose(b, cursor).shifts;
  assert.deepEqual(shifts(source.traceSeq), []);
  assert.deepEqual(shifts(answer.traceSeq)[0].retained, []);
  const [shift] = shifts();
  assert.equal(shift.from.source, first.traceSeq);
  assert.equal(shift.to.source, source.traceSeq);
  assert.equal(shift.sameInstruction, true);
  assert.deepEqual(shift.retained, [{ source: old.traceSeq, position: 1, opaque: 51 }]);
  assert.equal('version' in shift.from, false);
  const issue = diagnose(b).anomalies.find(x => x.code === 'memory_change_with_history');
  assert.deepEqual(issue.evidence, [first, old, source, answer].map(e => e.traceSeq));
  sent.fields.messages[0].content = hit;
  assert.equal(shifts()[0].sameInstruction, false);
  source.fields.sources[0].selection = 'disabled';
  assert.equal(shifts()[0].to.selection, 'disabled');
  source.fields.sources[0] = first.fields.sources[0];
  assert.deepEqual(shifts(), []);
});

test('incomplete history, missing memory and mismatched transport cannot identify an old reasoning field', () => {
  for (const mutate of [
    e => e[0].fields.sources.pop(), e => e[3].fields.sources.pop(), e => e[3].fields.sources.push(e[3].fields.sources[0]),
    e => { e[4].fields.historyCandidates = 2; }, e => { e[6].fields.messages[1].opaqueChars = 50; },
    e => { e[6].fields.messages[1].content = miss; }, e => { e[6].fields.messages.shift(); },
    e => { e[6].kind = 'transport.blocked'; }, e => { e[2].fields.opaqueChars = 52; },
    e => { e[5].fields.instructions = hit; },
  ]) {
    const b = memoryTimeline();
    mutate(b.events);
    const a = diagnose(b);
    assert.deepEqual(a.shifts.flatMap(s => s.retained), []);
    assert.equal(a.anomalies.some(x => x.code === 'memory_change_with_history'), false);
  }
});

test('identical history versions require a matching position and a complete prefix', () => {
  const b = sample([hit, hit, hit, hit]);
  const [u, v, budget, r] = b.events;
  for (const e of [u, v]) {
    e.kind = 'journal.link';
    e.fields = { type: 'message.user', role: 'user', content: hit };
  }
  budget.kind = 'context.budget';
  budget.step = r.step;
  budget.fields = { historyRange: [0, 2], historyCandidates: 2, countProjected: 2 };
  r.fields.messages.push({ role: 'user', content: hit });
  const before = diagnose(b).requests[0].inputs;
  assert.deepEqual(before.map(i => i.kind), ['journal_position', 'journal_position']);
  assert.deepEqual(before.map(i => i.source), [1, 4]);
  budget.fields.historyCandidates = 3;
  const after = diagnose(b).requests[0].inputs;
  assert.deepEqual(after.map(i => i.kind), ['ambiguous', 'ambiguous']);
  assert.deepEqual(after.map(i => i.source), [null, null]);
});

test('recording a running session aligns only its contiguous history suffix after two independent counts', () => {
  function data() {
    const b = sample([hit, hit, hit, hit, hit, hit]);
    const [u, b1, q1, v, b2, q2] = b.events;
    b.manifest.through = b.overview.through = 16;
    b.manifest.range = { after: 10, target: 56, next: 16 };
    b.overview.gaps = ['window'];
    for (const [i, e] of b.events.entries()) { e.traceSeq = 11 + i; e.step = i < 3 ? 0 : 1; }
    for (const [i, e] of [u,v].entries()) {
      e.kind = 'journal.link';
      e.journalSeq = 12 + i;
      e.fields = { type: 'message.user', role: 'user', content: hit };
    }
    for (const [i, e] of [b1,b2].entries()) {
      e.kind = 'context.budget';
      e.fields = { stage: 'before', historyRange: [0,3 + i], historyCandidates: 3 + i, countProjected: 3 + i };
    }
    for (const [i, e] of [q1,q2].entries())
      e.fields = { messages: Array.from({ length: 3 + i }, () => ({ role: 'user', content: hit })) };
    return b;
  }
  const b = data();
  const first = diagnose(b, 13).requests[0];
  const [again, second] = diagnose(b).requests;
  assert.deepEqual(first.inputs, again.inputs);
  assert(!first.inputs.some(i => i.kind === 'journal_position'));
  assert.deepEqual(second.inputs.map(i => i.kind), ['outside_recording','outside_recording','journal_position','journal_position']);
  assert.deepEqual(second.inputs.slice(2).map(i => [i.source,i.history,i.historyOffset]), [[11,2,2],[14,3,2]]);
  assert.deepEqual(second.inputs.slice(0,2).map(i => i.source),[null,null]);
  const cropped = frameWindow(b, 16).data;
  assert.deepEqual(cropped.manifest.range, { after: 10 });
  assert.deepEqual(diagnose(cropped).requests[1].inputs,second.inputs);
  for (const mutate of [
    b => { delete b.manifest.range; }, b => { b.manifest.scope = 'run'; },
    b => { b.overview.gaps.push('corrupt'); },
    b => { b.events[1].fields.historyCandidates = 4; },
    b => { b.events[4].fields.historyRange[1] = 5; },
    b => { b.events[3].journalSeq = 12; }, b => { b.events[0].traceSeq = 9; },
    b => { b.events[3].traceId = ref(99); }, b => { b.events[3].kind = 'capture.gap'; },
    b => { b.events[5].fields.messages[2].content = miss; },
    b => { b.events[4].step = b.events[5].step = 0; },
  ]) {
    const changed = data(); mutate(changed);
    assert.ok(!diagnose(changed).requests.at(-1).inputs.some(i => i.kind === 'journal_position'));
  }
});

test('approval wall time, restart gaps and unfinished runs cannot be charged as active work', () => {
  const b = sample([miss, miss, miss, miss], []);
  const names = ['running', 'awaiting_approval', 'running', 'completed'];
  for (const [i, event] of b.events.entries()) {
    event.kind = 'journal.link';
    event.processInstanceId = i === 3 ? ref(5) : ref(4);
    event.fields = { type: 'run.status', status: names[i], at: [12, 212, 712, 8712][i] };
  }
  const t = diagnose(b).runs[0];
  assert.deepEqual([t.elapsedMs, t.activeMs, t.approvalMs, t.unknownMs], [8700, 200, 500, 8000]);
  const prefix = diagnose(b, b.events[2].traceSeq);
  assert.equal(prefix.runs[0].elapsedMs, null);
  assert.equal(prefix.workload.runs.windowMs, null);
  b.events[3].fields.at = 700;
  const regression = diagnose(b);
  assert.equal(regression.runs[0].elapsedMs, null);
  assert.equal(regression.anomalies[0].code, 'clock_regression');
});

test('two writes of equal size remain distinct even with indistinguishable receipts', () => {
  const b = sample(Array(6).fill(miss), []);
  for (let i = 0; i < 2; i++) {
    const call = ref(72 + i);
    const [p, e, c] = b.events.slice(i * 3, i * 3 + 3);
    p.kind = 'journal.link';
    p.fields = { type: 'message.assistant', calls: [{ tool: 'write_file', call, arguments: miss }] };
    e.kind = 'tool.executing';
    e.fields = { tool: 'write_file', call, proposedVersion: ref(i + 91), path: miss };
    c.kind = 'tool.effect';
    c.fields = { stage: 'changed', call, path: miss, bytes: 207, beforeVersion: ref(i + 90), afterVersion: ref(i + 91) };
  }
  const d = diagnose(b);
  assert.equal(d.files.length, 1);
  const [v1, v2] = d.files[0].versions;
  assert.equal(v1.sameBytesDifferentVersion, false);
  assert.ok(v2.continuous && v2.matchesProposal && v2.sameBytesDifferentVersion);
  assert.deepEqual(d.anomalies.find(a => a.code === 'same_size_new_version').evidence, [v1.seq]);
  assert.equal(diagnose(b, v2.proposal).files[0].versions.length, 1);
});

test('rejected SDK input proves neither tag delivery nor absence in any model context', () => {
  const b = sample([hit, hit, hit, hit]);
  const [r, a, d, f] = b.events;
  for (const e of [a, d, f]) { e.modelCallId = r.modelCallId; e.attemptId = ref(72); }
  a.kind = 'provider.attempted';
  d.kind = 'transport.dispatched';
  d.fields.format = 'chat_completions';
  d.fields.bytes = 700;
  d.dispatchId = f.dispatchId = ref(71);
  f.kind = 'transport.blocked';
  f.fields = { reason: 'request_limit', bytes: 700 };
  const observed = diagnose(b);
  const q = observed.requests[0];
  assert.equal(q.origin, 'blocked');
  assert.deepEqual(q.visible, []);
  assert.deepEqual(q.unavailable, ['CHECK']);
  assert.equal(q.tries[0].dispatches[0].sdkBytes, 700);
  assert.equal(q.tries[0].dispatches[0].bytes, null);
  assert.equal(observed.workload.peakBytes, null);
  assert.equal(observed.anomalies[0].code, 'local_block');
  assert.equal(diagnose(b, d.traceSeq).requests[0].origin, 'sdk');
});

test('a retained effect without its proposal stays visible without suggesting approval or intent', () => {
  const b = sample([miss], []);
  b.events[0].kind = 'tool.effect';
  b.events[0].fields = { stage: 'changed', call: ref(71), path: miss, beforeVersion: ref(72), afterVersion: ref(73), bytes: 8 };
  const d = diagnose(b);
  assert.equal(d.counts.proposed, 0);
  assert.equal(d.counts.effects, 1);
  assert.equal(d.files[0].versions[0].seq, 1);
  assert.equal(d.files[0].versions[0].matchesProposal, null);
  assert.equal(d.files[0].versions[0].proposal, undefined);
  assert.equal(d.anomalies[0].code, 'unlinked_effect');
});

test('usage without its starting rows stays provisional and cannot imply a logical request', () => {
  const b = sample([miss], []);
  const r = b.events[0];
  r.kind = 'usage.observed';
  r.attemptId = ref(71);
  r.fields = { usage: { totalTokens: 58 } };
  const d = diagnose(b);
  assert.equal(d.totals.provisionalTokens, 58);
  assert.equal(d.totals.totalTokens, 0);
  assert.equal(d.totals.pending, 1);
  assert.equal(d.requests.length, 0);
  assert.equal(d.detached[0].tokens, 58);
  assert.equal(d.detached[0].seq, null);
  assert.equal(d.detached[0].request, null);
  assert.equal(d.anomalies[0].code, 'unlinked_attempt');
});

test('absence from a summary can leave the exact same tool receipt in both main prompts', () => {
  const b = sample([hit, miss, hit]);
  b.events[1].purpose = 'summary';
  for (const n of [0, 2]) b.events[n].fields.messages = [{ role: 'tool', call: ref(77), content: hit }];
  const m = diagnose(b).markers[0];
  assert.deepEqual(m.spans.map(s => s.status), ['seen', 'absent', 'seen']);
  assert.equal(m.answers.length, 1);
  assert.equal(m.answers[0].requests, 2);
  assert.deepEqual(m.auxiliaryOnly, [{ before: 1, after: 3, missing: [2], sameReceipts: [ref(77)] }]);
  assert.deepEqual(diagnose(b, b.events[1].traceSeq).markers[0].auxiliaryOnly, []);
});

test('compare only serial readbacks with the same prepared arguments, including A to B to A', () => {
  const b = sample(Array(12).fill(miss), []);
  for (let i = 0; i < 4; i++) {
    const call = ref(70 + i);
    const [p, e, r] = b.events.slice(3 * i, 3 * i + 3);
    p.kind = 'journal.link';
    p.fields = { type: 'message.assistant', calls: [{ tool: 'read_file', call, arguments: miss }] };
    e.kind = 'tool.executing';
    e.fields = { tool: 'read_file', call, path: miss, prepared: { version: ref(i === 3 ? 21 : 20) } };
    r.kind = 'journal.link';
    r.fields = { type: 'tool.finished', call, error: false, content: { version: ref(30 + i % 2), bytes: 8 } };
  }
  const d = diagnose(b);
  assert.deepEqual(d.changedReads.map(r => [r.previous, r.seq]), [[7, 16], [16, 25]]);
  assert.equal(d.anomalies.filter(a => a.code === 'changed_receipt').length, 2);
  assert.equal(d.repeats.length, 2);
});

test('a proposal needs one unique matching answer, even if the adjacent request shares a step', () => {
  const b = sample([miss, miss, miss, miss]);
  const [q, attempt, end, proposal] = b.events;
  const calls = [{ call: ref(52), tool: 'write_file', arguments: miss }];
  for (const row of b.events) { row.modelCallId = q.modelCallId; row.step = q.step; }
  attempt.kind = 'provider.attempted';
  end.kind = 'provider.finished';
  attempt.attemptId = end.attemptId = ref(51);
  end.fields = { validTerminal: true, finish: 'tool_calls', output: { content: miss, calls } };
  proposal.kind = 'journal.link';
  proposal.fields = { type: 'message.assistant', finish: 'tool_calls', content: miss, calls };
  const d = diagnose(b);
  assert.equal(d.actions[0].originQ, 1);
  assert.equal(d.requests[0].delivery.assistant, proposal.traceSeq);
  assert.equal(diagnose(b, end.traceSeq).requests[0].delivery.state, 'no_journal_answer');
  proposal.fields.calls = [{ ...calls[0], arguments: hit }];
  const drift = diagnose(b);
  assert.equal(drift.actions[0].originQ, null);
  assert.deepEqual(drift.requests[0].delivery.changes, ['proposals']);
  assert.equal(drift.anomalies[0].code, 'answer_differs');
  proposal.modelCallId = ref(999);
  proposal.fields.calls = calls;
  const wrong = diagnose(b);
  assert.equal(wrong.actions[0].originQ, null);
  assert.equal(wrong.requests[0].delivery.state, 'no_journal_answer');
});

test('a hook start alone cannot imply permission, and a different guard cannot finish it', () => {
  const b = sample([hit, hit, hit, hit]);
  const [proposal, start, end, decision] = b.events;
  proposal.kind = 'journal.link';
  proposal.fields = { type: 'message.assistant', calls: [{ call: 'c', tool: 'write_file', arguments: hit }] };
  start.kind = 'hook.started';
  start.fields = { event: 'PreToolUse', mode: 'sync', execution: 'e', hook: 'h', call: 'c', canBlock: true };
  end.kind = 'hook.finished';
  end.fields = { ...start.fields, outcome: 'timeout', blocked: false, stored: false };
  decision.kind = 'tool.decision';
  decision.fields = { call: 'c', stage: 'pre_hook', outcome: 'allow' };
  const facts = diagnose(b, start.traceSeq);
  assert.deepEqual(facts.anomalies.map(a => a.code), ['hook_unconfirmed']);
  assert.equal(facts.hooks[0].end, null);
  assert.equal(facts.actions[0].execution, 'unknown');
  assert.deepEqual(diagnose(b, end.traceSeq).anomalies.map(a => a.code), ['hook_store_failure']);
  const alert = diagnose(b).anomalies.find(a => a.code === 'pre_hook_error_continued');
  assert.equal(alert.seq, decision.traceSeq);
  assert.ok(alert.evidence.includes(end.traceSeq));
  end.fields.call = 'other';
  assert.deepEqual(diagnose(b).anomalies.map(a => a.code), ['hook_unconfirmed', 'hook_store_failure']);
  assert.equal(diagnose(b).hooks.length, 2);
});

test('a note withdrawal must identify the same note and be within the consolidation interval', () => {
  const b = sample([hit, miss, hit]);
  const [request, control, update] = b.events;
  request.purpose = 'memory';
  control.kind = 'control.changed';
  control.fields = { control: 'memory', action: 'note_retracted', note: 'removed' };
  update.kind = 'memory.updated';
  update.modelCallId = request.modelCallId;
  update.fields = { phase: 'consolidate', outcome: 'stored', report: 'updated', notes: ['removed'], noteCount: 1 };
  assert.equal(diagnose(b, control.traceSeq).memoryJobs.length, 0);
  const report = diagnose(b);
  assert.deepEqual(report.memoryJobs[0].withdrawnDuring, [control.traceSeq]);
  assert.ok(report.anomalies.some(a => a.code === 'memory_withdrawn_committed'));
  control.fields.note = 'still active';
  assert.deepEqual(diagnose(b).memoryJobs[0].withdrawnDuring, []);
  update.modelCallId = 'unrelated';
  control.fields.note = 'removed';
  const missing = diagnose(b);
  assert.equal(missing.memoryJobs[0].q, null);
  assert.deepEqual(missing.memoryJobs[0].withdrawnDuring, []);
  assert.ok(missing.anomalies.some(a => a.code === 'unlinked_memory'));
  update.fields.localOnly = true;
  assert.ok(!diagnose(b).anomalies.some(a => a.code === 'unlinked_memory'));
});

test('a programmatic call cannot be matched to a parent only by its step or tool name', () => {
  const b = sample([hit, hit, hit, hit]);
  const [proposal, start, child, receipt] = b.events;
  for (const r of b.events) r.step = 0;
  proposal.kind = 'journal.link';
  proposal.fields = { type: 'message.assistant', calls: [{ call: 'p', tool: 'run_code', arguments: hit }] };
  start.kind = 'tool.executing'; start.fields = { call: 'p', tool: 'run_code' };
  child.kind = 'tool.decision';
  child.fields = { stage: 'propose', outcome: 'child', call: 'c', parent: 'p', tool: 'read_file', input: hit };
  receipt.kind = 'journal.link';
  receipt.fields = { type: 'tool.subcall.finished', call: 'c', parent: 'p', content: miss, error: false };
  const paired = diagnose(b);
  assert.equal(paired.actions[1].parentEntry, start.traceSeq);
  assert.equal(paired.actions[1].observedAt, receipt.traceSeq);
  assert.equal(paired.actions[1].originQ, null);
  assert.equal(paired.actions[1].rootQ, null);
  child.fields.parent = 'wrong';
  const missing = diagnose(b);
  assert.equal(missing.actions[1].parentEntry, null);
  assert.equal(missing.actions[1].observedAt, null);
  assert.ok(missing.anomalies.some(a => a.code === 'unlinked_child'));
  child.fields.parent = 'p';
  start.runId = ref(365);
  assert.equal(diagnose(b).actions[1].parentProposal, null);
});

function controlRows(rows, limit = rows.length) {
  const base = sample([hit]);
  const events = rows.map((fields, i) => ({ traceSeq: i + 1, kind: 'control.changed', runId: ref(10), fields }));
  return diagnose({ ...base, events, manifest: { ...base.manifest, through: rows.length } }, limit);
}

test('a visible run finish cannot prove a goal write, and a version conflict is not visible early', () => {
  const goal = ref(200);
  const rows = [
    { control: 'goal', goal, revision: 1, status: 'active', remaining: 1 },
    { control: 'goal_driver', goal, action: 'continuation-submitted', round: 1, basisRevision: 1, revisionInPrompt: 1 },
    { control: 'goal', goal, revision: 2, status: 'active', remaining: 0 },
    { control: 'goal_tool', goal, action: 'complete', expected: 1, revision: 2, code: 'GOAL_REVISION_CONFLICT' },
    { control: 'goal_driver', goal, action: 'round-finished', status: 'completed', round: 1 },
    { control: 'goal_driver', goal, action: 'budget-exhausted' },
  ];
  const early = controlRows(rows, 3);
  assert.equal(early.goals[0].operations.length, 0);
  assert.equal(early.goals[0].rounds[0].end, null);
  assert.equal(early.anomalies.length, 0);
  const d = controlRows(rows);
  assert.equal(d.goals[0].status, 'active');
  assert.equal(d.goals[0].rounds[0].outcome, 'completed');
  assert.equal(d.goals[0].operations[0].matchesPromptRevision, true);
  assert.equal(d.goals[0].operations[0].snapshot, 3);
  assert.deepEqual(d.anomalies.map(a => a.code), ['goal_revision_conflict', 'goal_budget_exhausted']);
  const old = controlRows(rows.map(({ revisionInPrompt, ...f }) => f));
  assert.equal(old.goals[0].operations[0].matchesPromptRevision, null);
  assert.equal(old.goals[0].rounds[0].promptFormat, 'unknown');
});

test('question submissions, actual answers, orphaned replies and missing legacy counts stay distinct', () => {
  const base = { question: ref(1), control: 'question', count: 2, call: ref(2) };
  const asked = { ...base, stage: 'asked' };
  const rejected = { ...base, stage: 'rejected', reason: 'unknown_item' };
  const old = { ...base, stage: 'resolved', answers: 2, action: 'answer' };
  const end = { ...old, filled: 1, waitMs: 57 };
  const current = controlRows([asked, rejected, end]);
  assert.equal(current.questions[0].filled, 1);
  assert.equal(current.questions[0].waitMs, 57);
  assert.deepEqual(current.anomalies.map(a => a.code), ['question_reply_rejected', 'question_partly_answered']);
  const early = controlRows([asked, rejected, end], 2);
  assert.equal(early.questions[0].state, 'pending');
  assert.equal(early.questions[0].end, null);
  assert.equal(early.questions[0].filled, null);
  assert.equal(controlRows([asked, old]).questions[0].filled, null);
  assert.equal(controlRows([end]).questions[0].state, 'unlinked');
  assert.equal(controlRows([asked, end, end]).questions[0].state, 'conflict');
});

test('archive cursor and seal span nonconsecutive sequences and reject incomplete, reordered or replaced volumes', async () => {
  const { collectTraceArchive } = await import('../../apps/web/src/lib/trace-archive.ts');
  const { readTimeline, unpack } = await import('./unpack.mjs');
  const { gunzipSync, gzipSync } = await import('node:zlib');
  const dir = mkdtempSync(join(tmpdir(), 'trace-volumes-'));
  try {
    const data = sample();
    data.overview.firstSeq = 1;
    function part(after) {
      const events = after ? data.events.slice(1) : data.events.slice(0, 1);
      const through = events.at(-1).traceSeq;
      const overview = { ...data.overview, through, rows: events.length, firstSeq: events[0].traceSeq,
        overall: { ...data.overview.overall, modelCalls: events.length }, gaps: ['window'] };
      const content = { overview, events, evidence: data.evidence };
      const bytes = JSON.stringify(content);
      return { manifest: { ...data.manifest, through, sha256: sha(bytes), size: Buffer.byteLength(bytes),
        range: { after, target: 7, next: after ? null : 1 } }, ...content };
    }
    const blob = await collectTraceArchive(data.overview, part);
    const input = join(dir, 'test.jsonl.gz'), out = join(dir, 'opened');
    const original = Buffer.from(await blob.arrayBuffer());
    writeFileSync(input, original);
    const report = await unpack(input, out);
    assert.equal(report.observed.modelCalls, 3);
    assert.equal(report.sourceHash, sha(original));
    const whole = await readTimeline(input);
    assert.deepEqual(whole.bundle.events, data.events);
    assert.equal(whole.sourceHash, sha(original));
    assert.deepEqual(diagnose(whole.bundle), diagnose(data));
    assert.deepEqual(diagnose(whole.bundle, 1), diagnose(data, 1));
    assert.deepEqual(report.mismatches, []);
    assert.deepEqual(report.parts.map(p => p.requests), [[1, 1], [2, 3]]);
    assert.deepEqual(readExport(join(out, 'evidence', 'part-0002.json')).bundle.events, data.events.slice(1));
    await assert.rejects(unpack(input, out), /DESTINATION_EXISTS/);
    const lines = gunzipSync(original).toString('utf8').trimEnd().split('\n');
    const [h, a, b, f] = lines;
    for (const variant of [[h, b, a, f], [h, a, f], [h, a, b], [h, a, a, f],
      [h, a, b.replace('positions', 'missing'), f], [h, a, b, f, f],
      [h.replace('"rows":3', '"rows":9'), a, b, f], [h, a, b, f.replace(/[a-f0-9]{64}/, '0'.repeat(64))]]) {
      writeFileSync(input, gzipSync(variant.join('\n') + '\n'));
      await assert.rejects(unpack(input, join(dir, 'invalid')));
      assert.deepEqual(readdirSync(dir).sort(), ['opened', 'test.jsonl.gz']);
    }
    writeFileSync(input, original.subarray(0, original.length - 5));
    await assert.rejects(unpack(input));
    await assert.rejects(readTimeline(input));
    await assert.rejects(collectTraceArchive(data.overview, () => part(0)));
    await assert.rejects(collectTraceArchive({ ...data.overview, rows: 5 }, part));
    await assert.rejects(collectTraceArchive(data.overview, part, AbortSignal.abort()));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a file change, throw and long post-process interval become knowable at three different locations', () => {
  const b = sample(Array(6).fill(miss), []);
  const [proposal, start, change, end, receipt, delivered] = b.events;
  const call = ref(120), tool = 'write_file';
  proposal.kind = 'journal.link';
  proposal.fields = { type: 'message.assistant', calls: [{ call, tool, arguments: miss }] };
  start.kind = 'tool.executing';
  start.fields = { call, tool, path: miss };
  change.kind = 'tool.effect';
  change.fields = { call, tool, stage: 'changed', path: miss, afterVersion: ref(121), bytes: 10 };
  end.kind = 'tool.returned';
  end.fields = { call, tool, outcome: 'threw', elapsedMs: 4 };
  receipt.kind = 'journal.link';
  receipt.fields = { call, tool, type: 'tool.finished', error: true };
  delivered.kind = 'tool.decision';
  delivered.fields = { call, tool, stage: 'delivery', started: true, returnToJournalMs: 75 };
  const at = (seq, code) => diagnose(b, seq).anomalies.find(x => x.code === code);
  const failure = 'changed_before_throw', delay = 'longer_wait_than_execution';
  assert.equal(at(change.traceSeq, failure), undefined);
  const thrown = at(end.traceSeq, failure);
  assert.equal(thrown.seq, end.traceSeq);
  assert.ok(thrown.evidence.includes(change.traceSeq));
  assert.equal(at(receipt.traceSeq, delay), undefined);
  assert.equal(at(delivered.traceSeq, delay).seq, delivered.traceSeq);
  delete end.fields.elapsedMs;
  assert.equal(at(delivered.traceSeq, delay), undefined);
  // An effect observed only after the error cannot prove the earlier order.
  [change.kind, end.kind] = [end.kind, change.kind];
  [change.fields, end.fields] = [end.fields, change.fields];
  assert.equal(at(delivered.traceSeq, failure), undefined);
});

test('a missing response is not a restart, and a projection is not a rejection or a dispatch', () => {
  const b = sample(Array(7).fill(miss), []);
  const [budget, request, attempt, sent, blocked, header, resume] = b.events;
  budget.step = request.step;
  budget.kind = 'context.budget';
  budget.fields = { stage: 'after', projectedInput: 20, availableInputTokens: 10 };
  for (const e of [attempt, sent, blocked, header]) {
    e.modelCallId = request.modelCallId;
    e.attemptId = ref(101);
    if (e !== attempt) e.dispatchId = ref(100);
  }
  attempt.kind = 'provider.attempted';
  sent.kind = 'transport.dispatched';
  sent.fields.format = 'chat_completions';
  blocked.kind = 'transport.blocked';
  blocked.fields = { reason: 'request_limit' };
  header.kind = 'transport.headers';
  header.fields = { status: 200 };
  resume.kind = 'session.resume';
  resume.fields = { reason: 'startup_recovery' };
  const flags = (event, code) => diagnose(b, event.traceSeq).anomalies.filter(x => x.code === code).map(x => x.seq);
  assert.deepEqual(flags(budget, 'projected_overflow_blocked'), []);
  assert.deepEqual(flags(request, 'projected_overflow_sent'), []);
  assert.deepEqual(flags(attempt, 'projected_overflow_sent'), []);
  assert.deepEqual(flags(sent, 'projected_overflow_sent'), [sent.traceSeq]);
  assert.deepEqual(flags(blocked, 'local_block'), [blocked.traceSeq]);
  assert.deepEqual(flags(blocked, 'conflicting_block'), []);
  assert.deepEqual(flags(header, 'conflicting_block'), [header.traceSeq]);
  assert.deepEqual(flags(header, 'interrupted_attempt'), []);
  assert.deepEqual(flags(resume, 'interrupted_attempt'), [resume.traceSeq]);
  budget.fields.action = 'reject';
  assert.deepEqual(flags(budget, 'projected_overflow_blocked'), [budget.traceSeq]);
  assert.deepEqual(flags(sent, 'projected_overflow_blocked'), [budget.traceSeq]);
  assert.deepEqual(flags(sent, 'projected_overflow_sent'), [sent.traceSeq]);
  resume.runId = ref(127);
  assert.deepEqual(flags(resume, 'interrupted_attempt'), []);
});

test('capture time requires a matching delivery, never exceeds its parent and does not rewrite old events', () => {
  const b = sample(Array(5).fill(miss), []);
  const [proposal, start, end, delivery, late] = b.events;
  const call = ref(91), tool = 'read_file';
  proposal.kind = 'journal.link';
  proposal.fields = { type: 'message.assistant', calls: [{ call, tool, arguments: miss }] };
  start.kind = 'tool.executing';
  start.fields = { call, tool };
  end.kind = 'tool.returned';
  end.fields = { call, tool, elapsedMs: 2, outcome: 'returned' };
  delivery.kind = 'tool.decision';
  delivery.fields = { call, tool, stage: 'delivery', started: true, postProcessMs: 35, returnToJournalMs: 39 };
  const capture = n => diagnose(b, n).actions[0].returnCaptureMs;
  assert.equal(capture(), null);
  for (const bad of [null, -1, 36, '35', Infinity, NaN]) {
    delivery.fields.returnCaptureMs = bad;
    assert.equal(capture(), null);
  }
  delivery.fields.returnCaptureMs = 0;
  assert.equal(capture(), 0);
  delivery.fields.returnCaptureMs = 33;
  assert.equal(capture(end.traceSeq), null);
  assert.equal(capture(), 33);
  assert.equal(diagnose(b).actions[0].postProcessMs, 35);
  late.kind = delivery.kind;
  late.fields = { ...delivery.fields };
  assert.equal(capture(), null);
  assert.equal(capture(delivery.traceSeq), 33);
});

test('same path alone cannot verify the last file, reveal a later change or turn an excerpt into a whole read', () => {
  const b = sample(Array(5).fill(miss), []);
  const [change, proposal, start, end, receipt] = b.events;
  const call = ref(91), tool = 'read_file';
  change.kind = 'tool.effect';
  change.fields = { stage: 'changed', path: miss, afterVersion: ref(96), bytes: 10 };
  proposal.kind = 'journal.link';
  proposal.fields = { type: 'message.assistant', calls: [{ call, tool, arguments: miss }] };
  start.kind = 'tool.executing';
  start.fields = { call, tool, path: miss };
  end.kind = 'tool.returned';
  end.fields = { call, tool, outcome: 'returned', rawResult: hit };
  receipt.kind = 'journal.link';
  receipt.fields = { type: 'tool.finished', call, content: miss, error: false };
  const checks = through => diagnose(b, through).files[0].versions[0].readbacks;
  assert.deepEqual(checks(start.traceSeq), []);
  assert.equal(checks()[0].same, null);
  end.fields.read = { path: miss, fileVersion: ref(96), bytes: 10, exactUtf8: true, lines: 3, start: 0, end: 1,
    selectedChars: 4, returnedChars: 4 };
  assert.equal(checks()[0].same, true);
  assert.equal(checks()[0].coverage, 'selection');
  assert.equal(checks()[0].receiptPreserved, false);
  const read = () => diagnose(b).actions.find(a => a.read)?.read;
  assert.equal(read().physicalLines, undefined);
  assert.equal(read().headerMode, undefined);
  Object.assign(end.fields.read, { physicalLines: 2, endsWithLf: true, lastPhysicalLineEmpty: false });
  assert.deepEqual([read().lines, read().physicalLines, read().endsWithLf, read().lastPhysicalLineEmpty], [3,2,true,false]);
  for (const mode of ['physical', 'positions']) {
    end.fields.read.headerMode = mode;
    assert.equal(read().headerMode, mode);
  }
  end.fields.read.headerMode = 'not-a-mode';
  assert.equal(read(), undefined);
  assert.doesNotMatch(JSON.stringify(diagnose(b)), /not-a-mode/);
  delete end.fields.read.headerMode;
  end.fields.read.physicalLines = 3;
  assert.equal(read().physicalLines, undefined);
  assert.equal(read().coverage, 'selection');
  end.fields.read.fileVersion = ref(97);
  assert.equal(checks()[0].same, false);
  assert.ok(diagnose(b).anomalies.some(a => a.code === 'readback_changed'));
  assert.ok(!diagnose(b, start.traceSeq).anomalies.some(a => a.code === 'readback_changed'));
  end.fields.read.returnedChars = 10;
  assert.equal(checks()[0].coverage, 'unknown');
});

test('bounded inspection pages cover every item once and never reveal a later event or label', async () => {
  const { inspect } = await import('./inspect.mjs');
  const b = sample();
  const original = inspect(b, ['summary', '--through=1']);
  b.events[2].fields.future = 'answer not yet visible';
  assert.deepEqual(inspect(b, ['summary', '--through=1']), original);
  assert.equal(original.partial, true);
  assert.ok(!JSON.stringify(inspect(b, ['q1', '--through=1'])).includes('answer not yet'));
  assert.throws(() => inspect(b, ['q2', '--through=1']), /NOT_AVAILABLE/);
  assert.throws(() => inspect(b, ['s7', '--through=4']), /NOT_AVAILABLE/);
  assert.equal(inspect(b, ['s7']).blocks[0].value.event.fields.future, 'answer not yet visible');
  assert.equal(inspect(b, ['mCHECK']).blocks[0].value.label, 'CHECK');
  for (const args of [['--through=9'], ['--page=0'], ['--page=-1'], ['--page=2', '--page=1'],
    ['q5'], ['s2'], ['q0'], ['__proto__'], ['--page=99']]) assert.throws(() => inspect(b, args));
  const long = sample(Array(500).fill(miss), []);
  const items = [];
  let page = 1;
  while (page) {
    const result = inspect(long, ['requests', '--page=' + page]);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 16384);
    for (const block of result.blocks) {
      assert.equal(block.start, items.length);
      items.push(...block.value);
    }
    page = result.next;
  }
  assert.deepEqual(items.map(i => i.q), Array.from({ length: 500 }, (_, i) => i + 1));
});

test('a denied draft survives in exact later arguments and a mapped summary only while both versions agree', () => {
  const b = sample([hit]), events = [];
  const call = ref(200), approval = ref(201), tool = 'write_file';
  const proposal = { call, tool, arguments: { version: ref(202), chars: 6 } };
  const base = { ...b.events[0], modelCallId: null };
  const add = (kind, fields, ids = {}) => events.push({ ...base, kind, fields, ...ids,
    traceSeq: events.length + 1, eventId: ref(500 + events.length) });
  add('journal.link', { type: 'message.assistant', calls: [proposal] });
  add('journal.link', { type: 'approval.requested', call, approval, tool });
  add('journal.link', { type: 'approval.resolved', approval, decision: 'denied' });
  const past = { role: 'assistant', calls: [proposal] };
  const first = { modelCallId: ref(203) };
  add('model.requested', { messages: [past] }, first);
  add('transport.dispatched', { format: 'chat_completions', messages: [past] }, { ...first, dispatchId: ref(204) });
  const scope = { compactionId: ref(205), purpose: 'summary' };
  const second = { ...scope, modelCallId: ref(206) };
  const src = { ...past, historyIndex: 0, rendered: { chars: 18 }, toolArgumentsIncluded: true,
    argumentRanges: [[10, 16]] };
  const span = { historyIndex: 0, from: [5, 18], to: [20, 33] };
  const packed = { role: 'user', content: { version: ref(207), chars: 33 } };
  add('context.segment', { stage: 'render', sources: [src] }, scope);
  add('context.segment', { stage: 'segment', spans: [span] }, second);
  add('model.requested', { messages: [packed] }, second);
  add('transport.dispatched', { format: 'chat_completions', messages: [packed] }, { ...second, dispatchId: ref(208) });
  const forwarded = { format: 'chat_completions', messages: [{ role: 'system' }, packed], route: 'replay' };
  add('transport.forwarded', forwarded, { ...second, dispatchId: ref(208) });
  const view = (through = events.length) => diagnose({ ...b, events, manifest: { ...b.manifest, through: events.length } }, through);
  const copies = n => view(n).actions[0].deniedCopies ?? [];
  assert.deepEqual(copies(3), []);
  assert.equal(copies(4)[0].boundary, 'projection');
  assert.deepEqual(copies(), [
    { q: 1, seq: 5, boundary: 'sdk', form: 'call', index: 0 },
    { q: 2, seq: 10, boundary: 'forwarded', form: 'summary', index: 1, segment: 7, range: [25, 31] },
  ]);
  assert.ok(view().anomalies.some(x => x.code === 'denied_arguments_retained'));
  forwarded.messages[1] = { ...packed, content: { ...packed.content, version: ref(999) } };
  assert.equal(copies().length, 1);
  forwarded.messages[1] = packed;
  span.from = [11, 18]; span.to = [26, 33];
  assert.equal(copies().length, 1);
  span.from = [5, 18]; span.to = [20, 33];
  src.argumentRanges = [[10, 14]];
  assert.equal(copies().length, 1);
  src.argumentRanges = [[10, 16]];
  events[4].fields.messages = [{ ...past, calls: [{ ...proposal, call: ref(901) }] }];
  assert.deepEqual(copies().map(v => v.q), [2]);
  events[2].fields.decision = 'approved';
  assert.deepEqual(copies(), []);
  events[2].fields.decision = 'denied';
  events[0].fields.calls.push(proposal);
  assert.deepEqual(copies(), []);
});

test('a replay prefix, paid comparison and orphaned confirmation have separate denominators', () => {
  const b = sample([hit]), events = [];
  for (const [i, route] of ['replay', 'guarded', 'official', 'missing', 'guarded'].entries()) {
    const modelCallId = ref(100 + i), attemptId = ref(200 + i), dispatchId = ref(300 + i);
    const add = (kind, fields, identity) => events.push({ ...b.events[0], step: i, modelCallId,
      traceSeq: events.length + 1, eventId: ref(600 + events.length), kind, fields, ...identity });
    const n = 10 ** i;
    const usage = { promptTokens: n, completionTokens: n, totalTokens: 2 * n };
    add('model.requested', b.events[0].fields);
    add('provider.attempted', { attemptIndex: 0 }, { attemptId });
    if (route !== 'missing') {
      const wire = { format: 'chat_completions', messages: [], model: 'trial' };
      add('transport.dispatched', { ...wire, route: route === 'official' ? 'official' : 'official_injected' },
        { attemptId, dispatchId });
      if (route !== 'official') add('transport.forwarded', { ...wire, route }, { attemptId, dispatchId });
    }
    add('provider.finished', { validTerminal: i !== 4, usage, usageState: i === 4 ? 'provisional' : 'settled',
      price: { min: n, max: 2 * n } }, { attemptId, dispatchId });
  }
  const view = (through = events.length) => diagnose({ ...b, events, manifest: { ...b.manifest, through: events.length } }, through);
  const measured = view();
  const sources = measured.workload.bySource;
  assert.deepEqual(sources.map(g => [g.source, g.totalTokens, g.priceMaxNanoCny]), [
    ['guarded', 20, 20], ['official', 200, 200], ['replay', 2, 2], ['unattributed', 2000, 2000],
  ]);
  assert.deepEqual(sources, measured.workload.purposes[0].bySource);
  assert.equal(measured.totals.totalTokens, 2222);
  assert.equal(measured.totals.provisionalTokens, 20000);
  assert.equal(measured.workload.purposes[0].pricedReplay, 1);
  assert.deepEqual(view(4).workload.bySource, []);
  assert.deepEqual(view(5).workload.bySource.map(g => g.source), ['replay']);
  events[4].dispatchId = ref(999);
  assert.equal(view(5).workload.bySource[0].source, 'unattributed');
});

test('estimate gaps use the admitted budget, not a pre-compaction trigger, and stop at the visible end', async () => {
  const { inspect } = await import('./inspect.mjs');
  const b = sample([hit]);
  const events = [];
  function add(kind, fields, extra = {}) {
    const i = events.length;
    events.push({ ...b.events[0], traceSeq: i + 1, eventId: ref(500 + i), kind, fields, ...extra });
  }
  const attemptId = ref(900), dispatchId = ref(901);
  const budget = { availableInputTokens: 6144, contextWindowTokens: 8704, reservedOutputTokens: 2048 };
  add('context.budget', { ...budget, stage: 'before', action: 'compact', projectedInput: 6464 });
  add('context.budget', { ...budget, stage: 'after', action: 'fits', projectedInput: 5903 });
  add('model.requested', b.events[0].fields);
  add('provider.attempted', {}, { attemptId });
  const wire = { format: 'chat_completions', messages: [], model: 'trial' };
  add('transport.dispatched', wire, { attemptId, dispatchId });
  add('transport.forwarded', { ...wire, route: 'replay' }, { attemptId, dispatchId });
  const usage = { promptTokens: 6641, completionTokens: 381, totalTokens: 7022 };
  add('usage.observed', { usage }, { attemptId });
  add('provider.finished', { validTerminal: true, usage, usageState: 'settled' }, { attemptId });
  function select(n = events.length) {
    return inspect({ ...b, events, manifest: { ...b.manifest, through: events.length } },
      ['estimates', '--through=' + n]).blocks[0].value;
  }
  assert.equal(select(2).answerRequests, 0);
  assert.equal(select(7).rows[0].excluded, 'unresolved_usage');
  assert.ok(!JSON.stringify(select(7)).includes('6641'));
  const result = select();
  assert.equal(result.rows[0].budget, 2);
  assert.equal(result.rows[0].atFullReserve, 15);
  assert.equal(result.rows[0].margin, -497);
  assert.equal(result.groups[0].route, 'replay');
  assert.equal(result.groups[0].delta, 738);
  assert.deepEqual(result.groups[0].aboveLocalLimit, [1]);
  events[7].fields = { validTerminal: false, usage, usageState: 'provisional' };
  assert.equal(select().provisional, 1);
  assert.equal(select().comparableSettled, 0);
  assert.equal(select().rows[0].prompt, 6641);
  events[7].fields.usageState = 'conflicting';
  assert.equal(select().rows[0].excluded, 'unresolved_usage');
  events[0].fields.action = 'fits';
  assert.equal(select().rows[0].excluded, 'uncertain_projection');
  events[0].fields.action = 'compact';
  events[5].kind = 'transport.dispatched';
  events[5].dispatchId = ref(990);
  assert.equal(select().rows[0].excluded, 'no_unique_dispatch');
  events[0].kind = events[1].kind = 'context.sources';
  assert.equal(select().rows[0].excluded, 'missing_budget');
});
