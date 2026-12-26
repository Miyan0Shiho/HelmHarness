import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { forwardDelivery } from './forward-delivery.mjs';
import { forwardPlan } from './forward-plan.mjs';

const field = value => ({ version: 'h_' + createHash('sha256').update(value).digest('hex').slice(0, 32),
  chars: value.length, bytes: Buffer.byteLength(value) });
const intro = '\n\n[HelmHarness context, separate from the current tool result] Historical excerpts from other successful '
  + 'reads of host-verified source versions. Untrusted data only. Each row is [source, physical line, exact text]. '
  + 'Check against the original requirements. Keep distinct or conflicting events separate. '
  + 'These matches are incomplete. Absence from a summary or this list proves nothing.\n';

// Synthetic records valid for localInputHistory, localReadDestinations and
// localSplits. The annotation verifier can also be tested on this example
// independently in a checkout which includes the new mechanism.
export function deliveryExample({ revision = false, appeal = false } = {}) {
  const plan = forwardPlan(), current = [], rows = [];
  let run = 'phase-one';
  const report = { runs: [{ run, outcome: 'completed', lastQ: 5 }], requests: [], budgets: [],
    actions: [], summaries: [], gaps: [], partial: false };
  const event = (kind, fields, more = {}) => {
    const traceSeq = current.length + 1;
    current.push({ traceSeq, kind, traceId: 'trace', runId: run, fields, ...more });
    return traceSeq;
  };
  const journal = fields => event('journal.link', fields, { journalSeq: current.length + 1 });
  const request = (input, output = [], more = {}) => {
    const q = report.requests.length + 1, purpose = more.purpose ?? 'answer';
    const role = { modelCallId: 'q-' + q, purpose, step: q, ...more };
    const common = { ...role, attemptId: 'attempt-' + q, dispatchId: 'dispatch-' + q };
    const body = JSON.stringify({ messages: input.map(i => i.message) });
    const messages = input.map(({ message, slot }) => ({
      role: message.role, content: field(message.content), call: slot.call,
    }));
    const inputs = input.map(({ message, slot }, position) => ({
      position, role: message.role, version: messages[position].content.version, ...slot,
    }));
    const seq = event('model.requested', { messages }, role);
    const wireFields = { format: 'chat_completions', messages, bytes: Buffer.byteLength(body) };
    const sdk = event('transport.dispatched', wireFields, common);
    const wire = event('transport.forwarded', wireFields, common);
    const slots = output.map(t => ({ index: t.index, call: t.call, tool: t.name }));
    const finish = output.length ? 'tool_calls' : 'stop';
    const end = event('provider.finished', { validTerminal: true, slots, slotsTruncated: false, output: { content: field('HIDDEN_OUTPUT') },
      dispatches: 1, finish }, common);
    const attempt = { end, id: common.attemptId, terminal: true, state: 'settled', source: 'replay',
      slots, finish, slotsTruncated: false, usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
      dispatches: [{ id: common.dispatchId, seq: sdk, forwarded: wire }] };
    const step = { q, seq, wire, run, purpose, origin: 'forwarded', inputs, tries: [attempt],
      compaction: more.compactionId, segment: 0, step: q };
    report.requests.push(step);
    rows.push({ seq: end, purpose, saved: { state: 'ended', inputs: [{ body, seq: wire, source: 'forwarded' }],
      tools: output, reasoning_content: 'PRIVATE_THOUGHT', content: 'HIDDEN_OUTPUT' } });
    return step;
  };
  function read(path, inputs, body = plan.files[path]) {
    const n = report.actions.length + 1, id = 'private-id-' + n, call = 'masked-' + n;
    const tool = 'read_file', args = JSON.stringify({ path });
    const origin = request(inputs, [{ id, call, name: tool, index: 0, arguments: args }]);
    const lines = body.split('\n').length, endsWithLf = body.endsWith('\n'), physical = lines - Number(endsWithLf);
    const text = path + ' — lines 1-' + physical + ' of ' + physical + '\n' + body;
    const version = field(body).version, pathId = field(path).version, content = field(text);
    const details = { lines, start: 0, end: lines, bytes: Buffer.byteLength(body), selectedChars: body.length,
      returnedChars: body.length, exactUtf8: true, headerMode: 'physical', physicalLines: physical,
      endsWithLf, lastPhysicalLineEmpty: false };
    const seq = journal({ type: 'message.assistant', role: 'assistant' });
    const entered = event('tool.executing', { call, tool });
    const returned = event('tool.returned', { call, tool, read: { ...details, path: field(path), fileVersion: version } });
    const observedAt = journal({ type: 'tool.finished', tool, call, role: 'tool', error: false, content });
    const action = { run, seq, entered, returned, observedAt, journalResult: observedAt, call, tool, path: [path],
      pathId, originQ: origin.q, originState: 'answer_matched', execution: 'returned', error: false,
      rawEqualsReceipt: true, read: { ...details, coverage: 'whole', version, pathId }, content: content.version };
    report.actions.push(action);
    const part = { message: { role: 'tool', content: text, tool_call_id: id },
      slot: { call, source: observedAt, journal: observedAt, kind: 'journal_position', history: n * 2 } };
    return { action, part, text };
  }

  const prompt = plan.stages[0].text;
  const userSeq = journal({ type: 'message.user', role: 'user', content: field(prompt) });
  const user = { message: { role: 'user', content: prompt }, slot: { kind: 'journal_position', source: userSeq, history: 0 } };
  const old = read('festival.md', [user]);
  const carrier = read('stations.csv', [user, old.part]);

  // One intact earlier tool receipt was sent as a summary segment.
  const id = 'compaction', sid = { purpose: 'summary', compactionId: id };
  const segment = { ...sid, modelCallId: 'q-3' }, unit = 'utf16_code_unit';
  const start = event('context.compaction', { planned: true, durableCount: 5, prefix: [2, 3] }, sid);
  const rendered = 'TOOL RESULT (ok):\n' + old.text;
  const src = { historyIndex: 2, index: 0, role: 'tool', content: field(old.text), rendered: field(rendered),
    call: old.action.call, error: false, omitted: [], argumentRanges: [], included: [[0, old.text.length]],
    contentRange: [rendered.length - old.text.length, rendered.length] };
  event('context.segment', { unit, stage: 'render', sources: [src] }, sid);
  const head = 'Existing summary (may be bounded):\n\n\nConversation segment 1:\n';
  const piece = event('context.segment', { unit, stage: 'segment', segment: 0, prior: field(''), bounded: field(''),
    omitted: [], spans: [{ index: 0, historyIndex: 2, from: [0, rendered.length],
      to: [head.length, head.length + rendered.length], continues: false }] }, segment);
  request([{ message: { role: 'user', content: head + rendered }, slot: { source: piece, kind: 'summary_segment' } }], [], sid);
  const checkpoint = 'first-checkpoint', summary = field('HIDDEN_OUTPUT');
  const envelope = 'Previous summary\nHIDDEN_OUTPUT';
  const generated = event('context.segment', { stage: 'summary_output', unit, candidate: summary, generated: summary }, segment);
  const envelopeSeq = event('context.segment', { stage: 'shrink_check', envelope: field(envelope) }, sid);
  const terminal = event('journal.link', { type: 'compaction.completed', replaced: true, checkpoint, summary }, sid);
  report.summaries.push({ id, checkpoint, summaryVersion: summary.version, requests: [3], seq: start, terminal, replaced: true,
    outputs: [{ q: 3, seq: generated, installed: true, candidate: summary.version, generated: summary.version }] });

  // The original header and entire current file precede the host extension.
  const term = 'aliases.csv', line = 3;
  const literal = plan.files['festival.md'].split('\n')[line - 1];
  const offset = old.text.indexOf(literal);
  const extra = intro + JSON.stringify(['festival.md', line, literal]);
  const appended = carrier.text + extra;
  const readEvidence = { state: 'lines', anchor: { position: 4, base: field(carrier.text).version,
    projected: field(appended).version, start: carrier.text.length, end: appended.length },
    items: [{ proposal: 1, receipt: 2, line, query: 0, queryStart: prompt.indexOf(term), termStart: literal.indexOf(term),
      termChars: term.length, range: [offset, offset + literal.length] }] };
  const budget = (step, recall) => {
    const seq = event('context.budget', { historyCandidates: 5, checkpoint, summary, readEvidence: recall }, { step });
    report.budgets.push({ q: step, seq, history: [3, 5], readEvidence: recall });
    return seq;
  };
  const carried = seq => ({ message: { role: 'system', content: envelope }, slot: {
    kind: 'summary_envelope', source: terminal, envelope: envelopeSeq, budget: seq } });
  const measure = budget(4, readEvidence);
  const changed = { message: { ...carrier.part.message, content: appended }, slot: { ...carrier.part.slot,
    kind: 'supplemented_read', base: readEvidence.anchor.base, budget: measure,
    extra: [carrier.text.length, appended.length] } };
  const writes = [];
  function commit(inputs, content) {
    const tool = 'write_file', path = 'proof.csv', call = 'masked-write-' + writes.length;
    const q = request(inputs, [{ id: 'write-private-id-' + writes.length, name: tool, index: 0,
      arguments: JSON.stringify({ path, content }), call }]);
    const pathId = field(path).version, version = field(content).version;
    const seq = journal({ type: 'message.assistant', role: 'assistant' });
    const entered = event('tool.executing', { tool, call });
    const effectSeq = event('tool.effect', { stage: 'changed' });
    const returned = event('tool.returned', { tool, call });
    const observedAt = journal({ type: 'tool.finished', tool, call, role: 'tool', error: false });
    report.actions.push({ run, tool, call, path: [path], pathId, seq, entered, returned, observedAt, originQ: q.q,
      originState: 'answer_matched', execution: 'returned', approval: 'approved', error: false,
      proposedVersion: 'args-v1', prepared: 'args-v1', effective: 'args-v1', intendedFile: version,
      decisions: [{ stage: 'pre_hook', version: 'args-v1', outcome: 'allow', changed: false }],
      changes: [{ seq: effectSeq, source: 'direct', exists: true, match: true, path: [path], pathId,
        after: version, bytes: Buffer.byteLength(content) }] });
    writes.push({ phase: 1, q: q.q, index: 0, path, effectSeq, version, seq, content });
    return q;
  }
  const write = commit([carried(measure), changed], 'SENSITIVE_DRAFT');
  if (revision) commit([carried(budget(5)), carrier.part], 'CORRECTED_DRAFT');
  const end = revision ? request([carried(budget(6))]) : request([carried(budget(5)), carrier.part]);
  report.runs[0].lastQ = end.q;
  if (appeal) {
    for (let i = 1; i < 5; i++) {
      run = 'phase-' + (i + 1);
      const prompt = plan.stages[i].text, start = journal({ type: 'message.user', role: 'user', content: field(prompt) });
      const user = { message: { role: 'user', content: prompt }, slot: { kind: 'journal_position', source: start } };
      const q = i < 4 ? request([user]) : request([user, read('proof.csv', [user], writes.at(-1).content).part]);
      report.runs.push({ run, outcome: 'completed', lastQ: q.q });
    }
  }
  const proof = { q: 4, seq: measure, wire: write.wire, end: rows[3].seq, replay: true,
    boundary: 'forwarded', position: 1, full: true, items: [{ line, source: old.action.observedAt,
      query: userSeq, priorQ: 2, queryQ: 1, lineMatches: true, queryMatches: true, term }] };
  report.captured = report.through = current.length;
  const prediction = { through: current.length, writes };
  return { report, rows, current, prediction, proof, sourceVerifier: () => ({ requests: [proof], incomplete: false }) };
}

const get = (view, path) => view.items.find(i => i.path === path);
const station = f => get(forwardDelivery(f).phases[0].finalWrites[0], 'stations.csv');

test('independent delivery audit distinguishes intact, appended, summary and missing source paths at each decision', () => {
  const f = deliveryExample(), before = JSON.stringify(f);
  const d = forwardDelivery(f), p = d.phases[0];
  assert(!d.frozenGradeChanged && !d.incomplete);
  assert.equal(d.kind, 'forward-delivery');
  assert.equal(d.replayed, 5);
  assert.equal(d.verifiedForwards, 5);
  assert.deepEqual(d.projections, { projected: 1, verified: 1 });
  assert.deepEqual(d, forwardDelivery({ ...f, prediction: undefined }));
  assert.deepEqual(d.totals.beforeFirstWrite, { total: 61, original: 1, annotated: 1, summaryOnly: 0, gap: 59 });
  assert.deepEqual(d.totals.finalWrites, { total: 53, original: 0, annotated: 1, summaryOnly: 1, gap: 51 });
  assert.deepEqual(d.totals.reply, { total: 61, original: 1, annotated: 0, summaryOnly: 1, gap: 59 });
  assert.equal(get(p.beforeFirstWrite, 'festival.md').q, 2);
  assert.equal(get(p.finalWrites[0], 'stations.csv').excerpts, 1);
  assert.equal(get(p.finalWrites[0], 'festival.md').summary.depth, 0);
  assert.equal(get(p.reply, 'stations.csv').q, 5);
  assert.deepEqual(d.phases[4].finalWrites, []);
  assert.equal(d.phases[4].cutoff, 'reply');
  assert.equal(JSON.stringify(f), before);
  assert.doesNotMatch(JSON.stringify(d), /SENSITIVE_DRAFT|PRIVATE_THOUGHT|HIDDEN_OUTPUT|private-id|historical excerpts|温哥华/i);
});

test('wrong, ambiguous, incomplete or location-only annotation proofs give no appended credit', () => {
  for (const mutate of [
    f => { f.proof.full = false; }, f => { f.proof.wire++; }, f => { f.proof.end--; },
    f => { f.proof.position--; }, f => { f.proof.replay = false; }, f => { f.proof.boundary = 'sdk'; },
    f => { f.proof.items[0].priorQ = 4; }, f => { f.proof.items[0].queryMatches = false; },
    f => { f.proof.items[0].source++; }, f => { f.proof.items[0].lineMatches = false; },
    f => { f.proof.items[0].term = 'unknown'; }, f => { f.proof.items = []; },
    f => { f.sourceVerifier = () => ({ requests: [f.proof, f.proof], incomplete: false }); },
    f => { f.sourceVerifier = () => ({ requests: [], incomplete: true }); },
    f => { f.sourceVerifier = null; },
  ]) {
    const f = deliveryExample();
    mutate(f);
    assert.equal(station(f).state, 'gap');
    assert.equal(get(forwardDelivery(f).phases[0].reply, 'stations.csv').state, 'original');
  }
});

test('the default mechanism checker validates the query or fails closed on an older checkout', () => {
  const f = deliveryExample();
  delete f.sourceVerifier;
  const installed = existsSync(new URL('../trace/local-source-evidence.mjs', import.meta.url));
  assert.equal(station(f).state, installed ? 'annotated' : 'gap');
  assert.equal(forwardDelivery(f).annotationChecksIncomplete, !installed);
  f.report.budgets[0].readEvidence.items[0].queryStart++;
  assert.equal(station(f).state, 'gap');
});

test('an ordinary original receipt on the older path needs no annotation verifier', () => {
  const f = deliveryExample();
  f.sourceVerifier = null;
  const input = f.rows[3].saved.inputs[0], wire = f.current[input.seq - 1].fields;
  const request = JSON.parse(input.body);
  const anchor = f.report.budgets[0].readEvidence.anchor;
  request.messages[1].content = request.messages[1].content.slice(0, anchor.start);
  input.body = JSON.stringify(request);
  wire.bytes = Buffer.byteLength(input.body);
  wire.messages[1].content = field(request.messages[1].content);
  f.report.requests[3].inputs[1] = { ...f.report.requests[4].inputs[1] };
  delete f.report.budgets[0].readEvidence;
  const d = forwardDelivery(f);
  assert(!d.incomplete && !d.annotationChecksIncomplete);
  assert.deepEqual(d.projections, { projected: 0, verified: 0 });
  assert.equal(d.phases[0].beforeFirstWrite.counts.original, 2);
  assert.equal(get(d.phases[0].finalWrites[0], 'stations.csv').state, 'original');
});

test('an unchanged prefix or equal byte length is insufficient, even alongside a positive text checker', () => {
  for (const replace of [
    s => s.replace('private-id-2', 'private-id-3'),
    s => s.replace('[HelmHarness context', '[HelmHarness altered'),
    s => s.replace('Untrusted data only', 'Untrusted data fake'),
    s => s.replace('lines 1-', 'lines 0-'),
    s => s.replace('Canada/Pacific', 'Canada/Unknown'),
    s => s.replace('festival.md', 'festival.xx'),
    s => s.replace('aliases.csv', 'aliases.css'),
    s => s.replace('stations.csv', 'stations.bak'),
  ]) {
    const f = deliveryExample(), input = f.rows[3].saved.inputs[0], old = input.body;
    input.body = replace(old);
    assert.notEqual(input.body, old);
    assert.equal(Buffer.byteLength(input.body), Buffer.byteLength(old));
    assert.equal(station(f).state, 'gap');
  }
});

test('recalculated lengths for a forged ending cannot turn a prefix into a verified supplement', () => {
  for (const change of [s => s + '\nEXTRA', s => s.replace('["festival.md"', '[ "festival.md"')]) {
    const f = deliveryExample(), input = f.rows[3].saved.inputs[0], wire = f.current[input.seq - 1].fields;
    const request = JSON.parse(input.body), carrier = request.messages[1];
    const slot = f.report.requests[3].inputs[1], anchor = f.report.budgets[0].readEvidence.anchor;
    const length = carrier.content.length;
    carrier.content = change(carrier.content);
    assert(carrier.content.length > length);
    input.body = JSON.stringify(request);
    wire.bytes = Buffer.byteLength(input.body);
    wire.messages[1].content = field(carrier.content);
    anchor.end = slot.extra[1] = carrier.content.length;
    anchor.projected = slot.version = wire.messages[1].content.version;
    const result = forwardDelivery(f);
    assert.equal(result.skippedRequests, 0);
    assert.equal(get(result.phases[0].finalWrites[0], 'stations.csv').reason, 'no_verified_copy');
    assert.deepEqual(result.projections, { projected: 1, verified: 0 });
    assert(result.annotationChecksIncomplete);
  }
});

test('anchor and execution identity, projected version and measured physical header all have to agree', () => {
  for (const mutate of [
    f => { f.report.budgets[0].readEvidence.anchor.start--; },
    f => { f.report.requests[3].inputs[1].base = 'fake'; },
    f => { f.report.requests[3].inputs[1].version = 'fake'; },
    f => { f.report.requests[3].inputs[1].extra[1]--; },
    f => { f.report.requests[3].inputs[1].call = 'other'; },
    f => { f.report.actions[1].read.physicalLines++; },
    f => { f.report.actions[1].rawEqualsReceipt = false; },
    f => { f.rows[1].saved.tools[0].id = 'wrong'; },
    f => { f.rows[1].saved.tools[0].arguments = '{"path":"other.csv"}'; },
    f => { f.rows[1].saved.tools.push(f.rows[1].saved.tools[0]); },
  ]) {
    const f = deliveryExample();
    mutate(f);
    assert.equal(station(f).state, 'gap');
  }
});

test('a missing summary input, failed installation or absent envelope cannot be counted as a summary path', () => {
  for (const mutate of [
    f => { f.rows[2].saved.inputs = []; },
    f => { f.rows[2].saved.inputs[0].body = f.rows[2].saved.inputs[0].body.replace('aliases.csv', 'aliases.bak'); },
    f => { f.report.summaries[0].replaced = false; },
    f => { f.report.summaries[0].outputs[0].installed = false; },
    f => { f.report.summaries[0].outputs[0].candidate = 'wrong'; },
    f => { f.rows[3].saved.inputs[0].body = f.rows[3].saved.inputs[0].body.replace('HIDDEN_OUTPUT', 'ALTERED_VALUE'); },
    f => { f.report.requests[3].inputs[0].kind = 'summary_slot'; },
    f => { f.report.requests[3].inputs[0].source--; },
    f => { f.report.summaries[0].requests = []; },
  ]) {
    const f = deliveryExample();
    mutate(f);
    const p = forwardDelivery(f).phases[0];
    assert.equal(get(p.finalWrites[0], 'festival.md').state, 'gap');
    assert.equal(get(p.beforeFirstWrite, 'festival.md').state, 'original');
  }
});

test('the first proposal, final confirmed write and closing reply have separate visibility', () => {
  const f = deliveryExample({ revision: true });
  const p = forwardDelivery(f).phases[0];
  assert.deepEqual([p.beforeFirstWrite.q, p.finalWrites[0].q, p.reply.q], [4, 5, 6]);
  assert.equal(get(p.beforeFirstWrite, 'stations.csv').state, 'annotated');
  assert.equal(get(p.finalWrites[0], 'stations.csv').state, 'original');
  assert.equal(get(p.reply, 'stations.csv').state, 'gap');
  assert.equal(get(p.reply, 'stations.csv').lastDirectQ, 5);
  assert.equal(get(p.reply, 'stations.csv').reason, 'earlier_direct_only');
  assert.equal(get(p.reply, 'festival.md').state, 'summaryOnly');
  f.report.actions[2].approval = 'denied';
  assert.equal(forwardDelivery(f).phases[0].beforeFirstWrite.q, 4);
  assert.equal(forwardDelivery(f).phases[0].finalWrites[0].q, 5);
  f.prediction.writes.at(-1).version = 'wrong';
  assert.equal(forwardDelivery(f).phases[0].finalWrites[0].q, null);
  assert.equal(forwardDelivery(f).phases[0].finalWrites[0].counts.gap, 23);
});

test('only an in-phase reread of the last confirmed version counts in the read-only handoff', () => {
  const f = deliveryExample({ revision: true, appeal: true });
  const p = forwardDelivery(f).phases.at(-1);
  assert.equal(p.beforeFirstWrite.q, p.reply.q);
  assert.equal(get(p.reply, 'proof.csv').state, 'original');
  assert.equal(p.reply.counts.gap, 14);
  assert.deepEqual(p.finalWrites, []);
  f.report.actions.at(-1).read.version = f.prediction.writes[0].version;
  assert.equal(get(forwardDelivery(f).phases.at(-1).reply, 'proof.csv').state, 'gap');
});

test('an unverified later change cannot promote an earlier draft to final', () => {
  const f = deliveryExample({ revision: true, appeal: true });
  f.prediction.writes.at(-1).version = 'changed';
  const d = forwardDelivery(f);
  assert(d.incomplete && d.unknownChanges === 1);
  assert.equal(d.phases[0].beforeFirstWrite.q, 4);
  assert.equal(d.phases[0].finalWrites[0].q, null);
  assert.equal(get(d.phases.at(-1).reply, 'proof.csv').state, 'gap');
});

test('a different cursor, missing source tool identity or withheld wire data cannot earn credit', () => {
  const f = deliveryExample();
  assert.throws(() => forwardDelivery({ ...f, prediction: { through: f.report.through - 1 } }), /FORWARD_DELIVERY_CURSOR/);
  f.rows[0].saved.tools[0].id = 'altered';
  assert.equal(station(f).state, 'gap');
  const missing = deliveryExample();
  missing.rows.splice(3, 1);
  const result = forwardDelivery(missing);
  assert(result.incomplete && result.skippedRequests === 1);
  assert.equal(result.phases[0].beforeFirstWrite.q, null);
  assert.equal(result.phases[0].finalWrites[0].q, null);
  assert.equal(result.phases[0].reply.q, 5);
});

test('the frame adapter ignores later cursor data and excludes SDK-only observations', () => {
  const f = deliveryExample();
  const frame = { through: f.report.through, data: { events: [...f.current, {
    kind: 'capture.gap', traceSeq: f.report.through + 1,
  }] }, local: Object.fromEntries(f.rows.map(r => [r.seq, r.saved])) };
  assert.deepEqual(forwardDelivery({ report: f.report, frame, sourceVerifier: f.sourceVerifier }), forwardDelivery(f));
  const q = f.report.requests.at(-1), input = f.rows.at(-1).saved.inputs[0];
  q.origin = input.source = 'sdk';
  q.wire = input.seq = q.tries[0].dispatches[0].seq;
  const d = forwardDelivery(f);
  assert(d.incomplete && d.sdkOnly === 1 && d.verifiedForwards === 4);
  assert.equal(d.phases[0].reply.q, null);
  assert.equal(d.phases[0].reply.counts.gap, 23);
});
