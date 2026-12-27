import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { corePlan } from './review-plans.mjs';
import { runStudy } from './review-session.mjs';
import { offlineGate } from './review-offline.mjs';
import { diagnose } from '../trace/diagnose.mjs';
import { reviewFrame } from './review-page.mjs';
import { localInputHistory } from '../trace/local-input-history.mjs';
import { localSourceEvidence, localEvidenceReuse } from '../trace/local-source-evidence.mjs';

const read = path => ['read_file', { path }];
const packet = path => JSON.parse(readFileSync(path, 'utf8'));
const expected = 'W-712 amber';
async function exercise(t, contextEvidence, follow = 'Look at the supplement.', compactAgain = false, maxRequests = 8, sources = {}) {
  const root = mkdtempSync(join(tmpdir(), 'helm-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, 'study');
  const plan = { ...corePlan(), id: 'recall', contextEvidence, maxRequests, captureToolIds: true,
    allowExtraUserGroup: sources.extra === true,
    markers: ['W-712', 'init.txt', 'supplement.txt', 'new.txt'],
    files: { 'init.txt': sources.first ?? 'unrelated record\n'.repeat(60) + expected + '\n' },
    stages: [{ text: 'Read the first record.', writes: [], compact: true, reopen: true },
      { text: follow, writes: [], compact: compactAgain, add: { 'supplement.txt': sources.second ?? 'Include W-712 now.\n' } }] };
  const gate = offlineGate(plan, [
    [[read('init.txt')], 'First stage finished.'],
    [[read('supplement.txt')], 'Second stage finished.'],
  ]);
  const result = await runStudy(plan, out, { ...gate, async send(url, init, meta) {
    if (!sources.failure || meta.q !== 5) return gate.send(url, init, meta);
    if (sources.failure === 'network') throw new TypeError('offline interruption');
    const frames = [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'broken',
        type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] }, finish_reason: 'length' }] },
      { choices: [], usage: { prompt_tokens: 71, completion_tokens: 18, total_tokens: 89 } },
    ];
    return new Response(frames.map(f=>'data: '+JSON.stringify(f)+'\n\n').join('')+'data: [DONE]\n\n',
      { headers:{ 'content-type':'text/event-stream' } });
  } });
  const capped = maxRequests < 5;
  if (!sources.failure) assert.equal(result.stopped, capped ? 'study_limit' : null);
  assert.equal(result.phases[0].summaryInstalled, true);
  assert.equal(result.phases[0].duplicate, true);
  assert.equal(result.phases.length, 2);
  assert.equal(result.phases[1].status, capped || sources.failure ? 'failed' : 'completed');
  const data = packet(join(out, 'trace.json'));
  const report = diagnose(data);
  const saved = number => packet(join(out, 'local-only', 'input-' + number + '.json'));
  const local = reviewFrame(out).local;
  const rows = data.events.filter(e => e.kind === 'provider.finished')
    .map(e => ({ seq: e.traceSeq, saved: local[e.traceSeq], purpose: e.purpose }));
  return { report, rows, data, final: saved(result.calls), entry: saved(result.calls - 1) };
}

for (const [cap, state] of [[3, 'locations'], [4, 'lines']]) {
  test('a blocked ' + state + ' projection is separate from both delivery and missing proof', async t => {
    const { report, data, rows } = await exercise(t, 'recover', cap === 3 ? 'Look up W-712.' : undefined, false, cap);
    const b = report.budgets.at(-1), q = report.requests.at(-1), turn = q.tries[0];
    assert.equal(b.readEvidence.state, state);
    const eligible = cap - 2;
    assert.deepEqual(b.readEvidence.scan, { indexed:eligible, invalid:0, denied:0, errors:0, eligible, candidates:1 });
    const check = (r = report, raw = rows, events = data.events) => localSourceEvidence(raw, r, events);
    const proof = check();
    assert.deepEqual(proof.requests, []);
    assert.equal(proof.incomplete, false);
    assert.deepEqual(proof.blocked, [{ q: cap + 1, seq: b.seq, wire: q.wire, position: q.inputs.at(-1).position,
      stop: turn.dispatches[0].blocked, end: turn.end, reason: 'request_limit' }]);
    assert.doesNotMatch(JSON.stringify(proof), /W-712|amber|\.txt/);
    for (const missing of [
      check(diagnose(data, turn.end - 1)),
      check(report, rows.slice(0, -1)),
      check(report, rows, data.events.filter(e => e.traceSeq !== turn.dispatches[0].blocked)),
    ]) assert.deepEqual(missing, { requests: [], blocked: [], incomplete: true });
    for (const mutate of [
      ({ q }) => { q.tries[0].dispatches[0].forwarded = q.wire; },
      ({ q }) => { q.tries[0].localStop.stop--; },
      ({ q }) => { q.inputs.at(-1).version = 'other'; },
      ({ events }) => { events.find(e => e.traceSeq === turn.end).fields.dispatches++; },
      ({ events }) => { events.find(e => e.traceSeq === q.wire).dispatchId = 'other'; },
      ({ events }) => { events.find(e => e.traceSeq === turn.dispatches[0].blocked).traceSeq = q.wire - 1; },
      ({ rows }) => { rows.at(-1).saved.inputs = [{ source: 'forwarded', body: '{}' }]; },
    ]) {
      const changed = structuredClone({ report, rows, events: data.events });
      mutate({ ...changed, q: changed.report.requests.at(-1) });
      assert.deepEqual(check(changed.report, changed.rows, changed.events), { requests: [], blocked: [], incomplete: true });
    }
  });
}

test('an earlier delivered guide survives a later refused excerpt without hiding a real gap', async t => {
  const { report, data, rows } = await exercise(t, 'recover', 'Look up W-712.', false, 4);
  const check = inputs => localSourceEvidence(inputs, report, data.events);
  const good = check(rows);
  assert.equal(good.incomplete, false);
  assert.deepEqual(good.requests.map(r => [r.q, r.full]), [[4, false]]);
  assert.deepEqual(good.blocked.map(r => r.q), [5]);
  const missing = check(rows.filter(r => r.seq !== good.requests[0].end));
  assert.deepEqual(missing.requests, []);
  assert.deepEqual(missing.blocked, good.blocked);
  assert.equal(missing.incomplete, true);
});

test('newly read terms recover missing source lines without changing the durable result or inventing a call', async t => {
  const { report, data, final, entry } = await exercise(t, 'recover');
  const input = final.body.messages;
  assert.ok(!JSON.stringify(entry.body).includes(expected));
  assert.equal(input.filter(m => m.role === 'tool').length, 1);
  assert.equal(input.filter(m => m.content?.includes(expected)).length, 1);
  const anchor = input.find(m => m.role === 'tool');
  assert.ok(anchor.content.startsWith('supplement.txt — lines 1-1 of 1\nInclude W-712 now.\n'));
  assert.ok(anchor.content.includes(JSON.stringify(['init.txt',61,expected])));
  assert.ok(!JSON.stringify(input).includes('LOCAL_ONLY_RESPONSE_1'));
  assert.equal(report.actions.length, 2);
  assert.equal(report.actions[1].rawEqualsReceipt, true);
  const b = report.budgets.at(-1);
  assert.equal(b.readEvidence.state, 'lines');
  assert.equal(b.readEvidence.items[0].receipt, 2);
  assert.equal(b.readEvidence.items[0].line, 61);
  assert.ok(b.readEvidence.room >= b.readEvidence.tokens);
  const q = report.requests.at(-1);
  assert.equal(q.inputs.at(-1).kind, 'supplemented_read');
  assert.equal(report.actions[1].nextReceiptQ, null);
  assert.deepEqual(report.actions[1].withEvidence, { q: q.q, boundary: 'forwarded' });
  assert.equal(q.inputs.at(-1).source, report.actions[1].observedAt);
  assert.equal(q.inputs.at(-1).version, b.readEvidence.anchor.projected);
  const corrupt = structuredClone(data);
  corrupt.events.find(e => e.traceSeq === b.seq).fields.readEvidence.anchor.base = 'tampered';
  assert.equal(diagnose(corrupt).requests.at(-1).inputs.at(-1).kind, 'unknown');
});

test('only the current request body outside its own excerpt can supply another literal copy', async t => {
  for (const [follow, second, role] of [
    ['Check the document.', 'W-712, possibly amber.\n', null],
    ['Check the document.', '🍃 The W-712 amber entry.\n', 'tool'],
    ['Review 🍃 W-712 amber in the new file.', 'Include W-712 now.\n', 'user'],
  ]) {
    const { data, report, rows, final } = await exercise(t, 'recover', follow, false, 8, { second });
    const proof = localSourceEvidence(rows, report, data.events);
    const current = proof.requests.at(-1);
    assert.equal(current.full, true);
    assert.equal(current.items.length, 1);
    assert.equal(proof.incomplete, false);
    assert.ok(proof.requests.filter(r => !r.full).every(r => r.items.every(i => i.sameText === undefined)));
    const other = current.items[0].sameText;
    if (!role) {
      assert.equal(other, null);
      continue;
    }
    const m = final.body.messages[other.position];
    assert.equal(m.role, role);
    assert.equal(m.content.slice(other.at, other.at + other.chars), expected);
    assert.equal(other.at, m.content.indexOf(expected));
    assert.equal(other.chars, expected.length);
    if (role === 'tool') {
      assert.equal(current.position, other.position);
      assert.ok(other.at + other.chars <= report.budgets.at(-1).readEvidence.anchor.start);
    }
    assert.deepEqual(Object.keys(other).sort(), ['at','chars','position']);
    assert.doesNotMatch(JSON.stringify(proof), /W-712 amber/);
  }
});

for (const mode of ['network','arguments']) {
  test('a failed forward stays out of accounting and delivered source proofs: ' + mode, async t => {
    const { report, rows, data } = await exercise(t, 'recover', undefined, false, 8, { failure: mode });
    const q = report.requests.at(-1), end = q.tries[0].end;
    const scan = localInputHistory(rows, report, data.events);
    assert.equal(scan.records.some(r => r.q === q.q), false);
    const item = scan.skipped.find(s => s.q === q.q);
    assert.equal(item?.why, 'boundary');
    assert.equal(item?.unconfirmed?.wire, q.wire);
    assert.equal(item.unconfirmed.replay, true);
    assert.equal(item.unconfirmed.state, mode === 'network' ? 'missing' : 'provisional');
    assert.equal(item.unconfirmed.header != null, mode === 'arguments');
    assert.equal(item.unconfirmed.failure != null, mode === 'network');
    assert.doesNotMatch(JSON.stringify(item), /W-712|amber|init\.txt|LOCAL_ONLY|promptTokens/);
    const check = (r = report, raw = rows, events = data.events) => localSourceEvidence(raw, r, events);
    const proof = check();
    assert.equal(proof.incomplete, true);
    assert.deepEqual(proof.requests, []);
    assert.deepEqual(proof.blocked, []);
    assert.equal(proof.unconfirmed.length, 1);
    assert.equal(localEvidenceReuse(proof, scan.records).matches, 0);
    assert.equal(proof.unconfirmed[0].items[0].term, 'W-712');
    assert.equal(proof.unconfirmed[0].items[0].sameText, undefined);
    assert.equal(proof.unconfirmed[0].items[0].lineMatches, true);
    assert.equal(proof.unconfirmed[0].items[0].queryMatches, true);
    const absent = r => {
      assert.equal(r.unconfirmed?.length ?? 0, 0);
      assert.deepEqual(r.requests, []);
    };
    absent(check(diagnose(data, end - 1)));
    absent(check(report, rows.slice(0,-1)));
    const event = seq => data.events.find(e=>e.traceSeq===seq);
    const route = q.tries[0].dispatches[0];
    for (const seq of [q.seq, q.tries[0].seq, route.seq, q.wire, item.unconfirmed.header ?? item.unconfirmed.failure, end]) {
      const events = structuredClone(data.events);
      events.find(e => e.traceSeq === seq).modelCallId = 'mismatch';
      absent(check(report, rows, events));
    }
    const bad = structuredClone(rows);
    bad.at(-1).saved.inputs[0].body = bad.at(-1).saved.inputs[0].body.replace('amber','other');
    absent(check(report, bad));
    const altered = structuredClone(rows);
    altered.at(-1).saved.inputs[0].body += ' ';
    absent(check(report, altered));
    const wrong = structuredClone(report);
    wrong.requests.at(-1).tries[0].source = 'guarded';
    absent(check(wrong));
    const extra = structuredClone(report);
    extra.requests.at(-1).tries.push(structuredClone(extra.requests.at(-1).tries[0]));
    absent(check(extra));
    const fakeState = structuredClone(rows);
    fakeState.at(-1).saved.state = 'ended';
    absent(check(report, fakeState));
    const partial = structuredClone(rows);
    delete partial.at(-1).saved.tools;
    absent(check(report, partial));
    const duplicate = { ...structuredClone(event(q.wire)), traceSeq: report.through+1 };
    const view = { ...report, through: duplicate.traceSeq, captured: report.captured+1 };
    absent(check(view, rows, [...data.events,duplicate]));
  });
}

test('trace explains a full list without exposing omitted text or changing the delivered excerpt', async t => {
  const ids = Array.from({length:25},(_,i)=>'Z-'+i);
  const { report, rows, data, final } = await exercise(t, 'recover','🕒 Scope',false,8,{
    first:ids.join('\n')+'\nScope PRIOR\nScope CURRENT\n',
    second:ids.join(' '),
  });
  const ev = report.budgets.at(-1).readEvidence;
  assert.equal(ev.state,'lines');
  assert.equal(ev.items.length,24);
  assert.equal(ev.omitted,2);
  const journal = data.events.filter(e=>e.kind==='journal.link'&&['message.user','message.assistant','tool.finished'].includes(e.fields.type));
  const at = journal.findLastIndex(e=>e.fields.type==='message.user');
  assert.deepEqual(ev.skipped,[{mode:'lines',reason:'remaining_lines',groups:2,explicit:1,needed:2,remaining:0,
    user:{query:at,queryStart:3,termChars:5}}]);
  assert.doesNotMatch(JSON.stringify(ev),/Scope|PRIOR|CURRENT|Z-\d|init\.txt/);
  assert.doesNotMatch(final.body.messages.at(-1).content,/Scope|PRIOR|CURRENT|remaining_lines/);
  const v = localSourceEvidence(rows,report,data.events);
  assert.equal(v.requests.at(-1).items.filter(h=>h.lineMatches&&h.queryMatches).length,24);
});

test('an extended excerpt needs evidence of its boundary and a direct user hit in the suffix', async t => {
  const ids = Array.from({length:24},(_,i)=>'Z-'+i);
  const { report,rows,data,final } = await exercise(t,'recover','Check policy',false,8,{
    first:ids.join('\n')+'\npolicy first\npolicy revised\n',
    second:ids.join(' '),extra:true,
  });
  const ev = report.budgets.at(-1).readEvidence;
  assert.equal(ev.items.length,26);
  assert.equal(ev.extraUserGroup.start,24);
  assert(ev.extraUserGroup.tokens>0 && ev.tokens<=ev.room);
  assert.match(final.body.messages.at(-1).content,/policy first[\s\S]+policy revised/);
  assert.doesNotMatch(JSON.stringify(ev),/policy|Z-\d|init\.txt/);
  const readProof = (r,events) => localSourceEvidence(rows,r,events).requests.find(p=>p.q===report.requests.at(-1).q);
  const v = readProof(report,data.events);
  assert.equal(v.items.length,26);
  assert.equal(v.extraUserGroup.direct,24);
  assert.equal(v.items[24].term,'policy');
  assert.equal(v.items[25].term,'policy');
  for (const alter of [
    e=>{delete e.extraUserGroup;}, e=>{e.extraUserGroup.start=25;},
    e=>{e.extraUserGroup.tokens=0;}, e=>{e.extraUserGroup.tokens=e.tokens;},
    e=>{e.items[24].query=e.items[25].query=e.items[0].query;},
    e=>{e.items[24].queryStart=0;}, e=>{e.items[25].line++;},
  ]) {
    const changed=structuredClone(data.events);
    const f=changed.find(e=>e.traceSeq===report.budgets.at(-1).seq);
    alter(f.fields.readEvidence);
    const other=structuredClone(report);
    other.budgets.at(-1).readEvidence=f.fields.readEvidence;
    assert(!readProof(other,changed));
    assert(!readProof(other,data.events));
  }
});

test('an oversized implicit expansion records counts without exposing the discarded words', async t => {
  const { report, rows, data, final } = await exercise(t, 'recover', undefined, false, 8, {
    first: 'SharedField other\n'.repeat(24) + 'SharedField W-712 blocked\n',
    second: 'SharedField W-712 replacement\n',
  });
  const ev = report.budgets.at(-1).readEvidence;
  assert.deepEqual(ev.narrowed, { groups: 1, implicitTerms: 1 });
  assert.equal(ev.items.length, 1);
  assert.equal(ev.items[0].line, 25);
  assert.doesNotMatch(JSON.stringify(ev), /SharedField|W-712|blocked/);
  const evidence = localSourceEvidence(rows, report, data.events);
  assert.equal(evidence.incomplete, false);
  assert.equal(evidence.requests.at(-1).items[0].term, 'W-712');
  const carrier = final.body.messages.at(-1);
  assert.match(carrier.content, /SharedField W-712 blocked/);
  assert.match(carrier.content, /SharedField W-712 replacement/);
  assert.doesNotMatch(carrier.content, /SharedField other/);
});

test('after a second cut the private proof pairs a hidden trigger with both locations and excerpts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'helm-trigger-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const out = join(root, 'study');
  const plan = { ...corePlan(), id: 'pairs', contextEvidence: 'recover', captureToolIds: true,
    inputBudget: 3400, steps: 8, maxRequests: 14,
    files: { 'source.txt': 'part-97 on hold\n' },
    stages: [{ text: 'Check the original.', writes: [], compact: true, reopen: true },
      { text: 'Process further instructions.', writes: [], add: {
        'change.txt': 'first line\npart-97 approved\n',
        'bulk.txt': 'item '.repeat(3000),
        'last.txt': 'End of queue.\n', 'closing.txt': 'Delivery.\n',
      } }] };
  const result = await runStudy(plan, out, offlineGate(plan, [
    [[read('source.txt')], 'checked'],
    [[read('change.txt')], [read('bulk.txt')], [read('last.txt')], [read('closing.txt')], 'done'],
  ]));
  assert.equal(result.stopped, null);
  const frame = reviewFrame(out), { events } = frame.data;
  const rows = events.filter(e => e.kind === 'provider.finished')
    .map(e => ({ seq: e.traceSeq, saved: frame.local[e.traceSeq], purpose: e.purpose }));
  const evidence = localSourceEvidence(rows, diagnose(frame.data), events);
  assert.equal(evidence.incomplete, false);
  assert.deepEqual(evidence.requests.flatMap(r => r.items.filter(i=>i.trigger).map(i=>[i.line,i.trigger])), [
    [1, { state: 'location', line: 2 }], [2, { state: 'location', line: 2 }],
    [1, { state: 'excerpt', line: 2 }], [2, { state: 'excerpt', line: 2 }],
    [1, { state: 'excerpt', line: 2 }], [2, { state: 'excerpt', line: 2 }],
  ]);
  const scan = localInputHistory(rows, diagnose(frame.data), events);
  const all = localEvidenceReuse(evidence, scan.records);
  const [first,last] = scan.records.slice(-2);
  // One additional source line was already visible through the first
  // supplement, before the cut hid the trigger document as well.
  assert.equal(all.count, 4);
  assert.equal(all.matches, 7);
  assert.equal(all.lines, 5);
  assert.equal(all.locations, 2);
  assert.equal(all.missing, 0);
  assert.equal(all.repeats.length, 1);
  assert.equal(all.repeats[0].from, first.q);
  assert.equal(all.repeats[0].to, last.q);
  assert.equal(all.repeats[0].moved, true);
  assert.equal(all.moved, 1);
  assert.deepEqual(all.copies, { lines:2, checked:2, absent:2 });
  assert.deepEqual(all.repeats[0].copies, all.copies);
  const partial = structuredClone(evidence);
  delete partial.requests.at(-1).items[0].sameText;
  const restricted = localEvidenceReuse(partial, scan.records);
  assert.deepEqual(restricted.copies, { lines:2, checked:1, absent:1 });
  assert.equal(restricted.repeatedBytes, all.repeatedBytes);
  const carrier = JSON.parse(rows.at(-1).saved.inputs[0].body).messages.at(-1).content;
  const size = Buffer.byteLength(carrier.slice(carrier.indexOf('\n\n[HelmHarness context')));
  assert.equal(all.repeatedBytes, size);
  assert(all.bytes > 2 * size);
  const subset = localEvidenceReuse(evidence, [last]);
  assert.equal(subset.repeats.length, 0);
  assert.deepEqual(subset.copies, { lines:0, checked:0, absent:0 });
  assert.equal(subset.bytes, size);
  assert.equal(localEvidenceReuse(evidence, []).matches, 0);
  assert.equal(localEvidenceReuse(evidence, [{ ...last, wire: last.wire+1 }]).matches, 0);
  assert.doesNotMatch(JSON.stringify(all), /part-97|approved|hold|\.txt/);
  assert.equal(localEvidenceReuse({...evidence, requests: [...evidence.requests,evidence.requests.at(-1)]}, scan.records), null);
});

test('a private cursor can verify old text, trigger and exact wire position without looking ahead', async t => {
  const { data, report, rows } = await exercise(t, 'recover');
  const check = (view, saved = rows, events = data.events) => localSourceEvidence(saved, view, events);
  const evidence = check(report);
  assert.equal(evidence.requests.length, 1);
  const hit = evidence.requests[0].items[0];
  assert.equal(hit.lineMatches, true);
  assert.equal(hit.queryMatches, true);
  assert.equal(hit.term, 'W-712');
  assert.equal(hit.line, 61);
  assert.equal(hit.sameText, null);
  assert.equal(hit.priorQ, 2);
  assert.equal(hit.queryQ, 5);
  assert.equal(evidence.incomplete, false);
  const last = report.requests.at(-1);
  for (const at of [last.seq, last.wire, last.tries[0].end - 1]) {
    const earlier = diagnose(data, at);
    assert.equal(check(earlier).requests.length, 0);
  }
  for (const key of ['termStart', 'queryStart', 'proposal', 'receipt', 'line']) {
    const view = structuredClone(report);
    view.budgets.at(-1).readEvidence.items[0][key]++;
    assert.equal(check(view).incomplete, true, key);
  }
  const changed = structuredClone(rows);
  changed.at(-1).saved.inputs[0].body = changed.at(-1).saved.inputs[0].body.replace('W-712 amber','W-712 other');
  assert.equal(check(report, changed).incomplete, true);
  const remaining = rows.filter(r => r.seq !== rows[1].seq && r.seq !== rows[2].seq);
  assert.ok(check(report, remaining).incomplete);
});

test('a later summary with the original receipt does not erase an earlier projected copy', async t => {
  const { data, report, rows } = await exercise(t, 'recover', undefined, true);
  assert.equal(report.requests.at(-1).purpose, 'summary');
  const check = r => localSourceEvidence(rows, r, data.events);
  const before = check(diagnose(data, report.requests.at(-2).tries[0].end));
  assert.equal(before.requests[0].items[0].queryQ, 5);
  assert.equal(before.incomplete, false);
  assert.deepEqual(check(report), before);
});

test('without an eligible current tool slot, include only verified coordinates', async t => {
  const { entry, report } = await exercise(t, 'recover', 'Look up W-712.');
  assert.ok(entry.body.messages.some(m => m.content?.includes('["init.txt",61]')));
  assert.ok(!JSON.stringify(entry.body).includes(expected));
  assert.equal(report.requests.at(-2).inputs.at(-1).kind, 'source_guide');
});

test('an ordinary ungranted run warns without copying any old data and the pinned replay stays unchanged', async t => {
  for (const policy of ['notice','off']) {
    const { entry, final, report } = await exercise(t, policy);
    for (const sample of [entry,final]) assert.ok(!JSON.stringify(sample.body).includes(expected));
    assert.equal(report.requests.at(-2).inputs.at(-1).kind, policy === 'notice' ? 'source_guide' : 'journal_position');
    assert.equal(report.requests.at(-1).inputs.at(-1).kind, 'journal_position');
  }
});
