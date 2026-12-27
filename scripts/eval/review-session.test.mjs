import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { diagnose } from '../trace/diagnose.mjs';
import { reportNotice } from './release-last.mjs';
import { reviewFrame } from './review-page.mjs';
import { localMatches } from '../trace/local-search.mjs';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { cataloguePlan, corePlan, custodyPlan, transferPlan } from './review-plans.mjs';
import { offlineGate } from './review-offline.mjs';
import { fixtureReference, runStudy, compareRequest, permittedTarget, safeInput, sameInput } from './review-session.mjs';
import { reportPathsInstruction } from '../../apps/server/src/session-instructions.ts';
import { outputState, unverifiedPaths } from './review-assessment.mjs';
import { replayResponse } from './review-replay.mjs';
import { ledger } from './review-ledger.mjs';
import { Budget } from './transport.ts';
import { compareSSE, observeSSE } from './review-wire.mjs';

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'hh-study-'));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}
test('only protocol identifiers identify replayed tool calls, not wording in a genuine summary', () => {
  assert.equal(fixtureReference([{ role: 'system', content: 'Switch to offline-only staging.' },
    { role: 'user', content: 'Test offline-10-3' }, { role: 'tool', tool_call_id: 'call-1', content: 'offline-3-7' },
    { role: 'assistant', reasoning_content: 'An offline-only review', tool_calls: [{ id: 'abc-offline-3-2' }] }]), false);
  assert.equal(fixtureReference([{ role: 'tool', tool_call_id: 'offline-3-2' }]), true);
  assert.equal(fixtureReference([{ role: 'assistant', tool_calls: [{ id: 'offline-1-0' }] }]), true);
  assert.equal(fixtureReference([{ role: 'assistant', reasoning_content: 'LOCAL_ONLY_RESPONSE_5' }]), true);
});

test('late wording checks cannot turn a local refusal into a network attempt or billable example', async t => {
  const root = temp(t);
  for (const [idx, validate] of [() => false, () => { throw Error('sensitive assertion'); }, () => undefined, async () => { throw Error('late'); }].entries()) {
    const dir = join(root, String(idx));
    let examined = 0, reservations = 0, sent = 0;
    const gate = {
      live: true,
      preflight(meta, encoded) {
        examined++;
        assert.ok(Object.isFrozen(meta) && Buffer.byteLength(encoded) === meta.bytes);
        return validate();
      },
      reserve() { reservations++; }, settle() { throw Error('not sent'); }, send() { sent++; throw Error('not allowed'); },
    };
    const result = await runStudy(corePlan(), dir, gate);
    assert.deepEqual([examined, reservations, sent, result.calls], [1, 0, 0, 0]);
    assert.equal(result.stopped, 'study_policy');
    const { data: { events } } = reviewFrame(dir);
    assert.equal(events.find(x => x.kind === 'transport.blocked').fields.reason, 'study_policy');
    const end = events.find(x => x.kind === 'provider.finished');
    assert.equal(end.fields.usageState, 'notDispatched');
    assert.equal(end.fields.issue, 'guard_blocked');
    assert.ok(!events.some(x => ['transport.forwarded', 'transport.failure', 'transport.headers'].includes(x.kind)));
    assert.ok(!JSON.stringify(events).includes('sensitive assertion'));
  }
});

test('a local candidate and a failed reservation have no corresponding transport or settlement', async t => {
  const root = temp(t);
  for (const [i, reserve] of [() => { throw Error('private'); }, () => false, async () => true].entries()) {
    const dir = join(root, String(i));
    let sent = 0, settled = 0;
    const result = await runStudy(corePlan(), dir, {
      live: true, preflight: () => true, reserve,
      send() { sent++; throw Error('not allowed'); }, settle() { settled++; },
    });
    assert.deepEqual([result.calls, sent, settled], [0, 0, 0]);
    assert.equal(result.stopped, i ? 'reservation_failed' : 'admission_failed');
    const { data: { events } } = reviewFrame(dir);
    assert.ok(readdirSync(join(dir,'local-only')).includes('input-1.json'));
    assert.equal(events.find(x => x.kind === 'transport.blocked').fields.reason, 'accounting_error');
    assert.equal(events.find(x => x.kind === 'provider.finished').fields.usageState, 'notDispatched');
    assert.ok(!events.some(x => x.kind === 'transport.forwarded'));
  }
});

test('admission, reservation, transfer and settlement keep distinct boundaries for an ordinary word', async t => {
  const dir = join(temp(t),'accepted');
  const plan = corePlan();
  plan.stages[0].text += ' Work offline-only.';
  const gate = offlineGate(plan), order = [], checked = new Map();
  const result = await runStudy(plan,dir,{
    live: false,
    preflight(meta, encoded) {
      order.push('approval'); checked.set(meta.q, encoded); return true;
    },
    reserve() { order.push('reservation'); },
    send(url, init, meta) {
      order.push('transport');
      assert.equal(init.body, checked.get(meta.q));
      return gate.send(url, init, meta);
    },
    settle() { order.push('settlement'); },
  });
  assert.equal(result.stopped, null);
  assert.ok(checked.get(1).includes('offline-only'));
  assert.equal(checked.size,4);
  assert.deepEqual(order, Array.from({ length: 4 }, () => ['approval','reservation','transport','settlement']).flat());
});

test('an unaccounted dispatch stops synchronously without replacing the original typed failure', async t => {
  const root = temp(t);
  for (const variant of ['disconnect', 'settlement_crash', 'broken_stream']) {
    const dir = join(root,variant);
    let sends = 0, settlements = 0;
    const run = await runStudy(corePlan(),dir,{
      live: false,
      send() {
        sends++;
        if (variant === 'broken_stream')
          return new Response('data: {"choices":[{"index":0,"delta":{"content":"begin"}}]}\n\n',
            { headers: { 'content-type': 'text/event-stream' } });
        throw Object.assign(new TypeError('network private text'), { code: 'ECONNRESET' });
      },
      settle() {
        settlements++;
        if (variant === 'settlement_crash') throw new Error('settlement private text');
        return { stopped: 'unknown_usage' };
      },
    });
    const snapshot = JSON.parse(readFileSync(join(dir,'local-only','result.json'),'utf8'));
    const { data: { events } } = reviewFrame(dir, { allowUnobservedTail: true });
    const terminal = events.find(e => e.kind === 'provider.finished').fields;
    const call = snapshot.calls[0];
    assert.deepEqual([sends, settlements, snapshot.calls.length], [1,1,1]);
    assert.equal(call.settlementIssue, variant === 'settlement_crash' ? 'settlement_failed' : 'unknown_usage');
    assert.equal(call.usage, null);
    assert.equal(terminal.usageState, 'missing');
    assert.equal(terminal.errorCode, call.streamFailure.code);
    assert.equal(run.phases[0].error, call.streamFailure.code);
    if (variant === 'broken_stream') {
      assert.equal(call.status, 200);
      assert.equal(terminal.errorCode, 'provider_protocol');
      assert.ok(terminal.frames > 0);
    } else {
      assert.equal(call.status, null);
      assert.equal(run.stopped, 'network_error');
      assert.equal(terminal.errorCode, 'provider_network');
      const failure = events.find(e => e.kind === 'transport.failure');
      assert.equal(failure.fields.remoteAccepted, null);
      const packet = reviewFrame(dir,{ allowUnobservedTail: true });
      const fault = through => diagnose(packet.data, through).requests[0].tries[0].dispatches[0].failure;
      assert.equal(fault(failure.traceSeq - 1), undefined);
      assert.deepEqual(fault(), { seq:failure.traceSeq, kind:'reset', remoteAccepted:null });
      const detail = packet.data.events.find(e => e.kind === 'transport.failure').fields;
      delete detail.failureKind;
      assert.equal(fault().kind,null);
      detail.failureKind = 'never raw';
      assert.equal(fault().kind,'unknown');
    }
    assert.doesNotMatch(JSON.stringify([snapshot,events]), /private text/);
    assert.equal(events.filter(e => e.kind === 'transport.forwarded').length, 1);
    assert.ok(!events.some(e => e.kind === 'transport.blocked'));
  }
});

test('a settlement failure after a valid stream prevents execution of any proposed tools', async t => {
  const root = temp(t);
  for (const [i, settle] of [() => { throw Error('sensitive settlement'); }, async () => { throw Error('delayed'); }].entries()) {
    const plan = corePlan(), dir = join(root,'close-' + i);
    const run = await runStudy(plan,dir,{ ...offlineGate(plan), settle });
    assert.equal(run.stopped, 'settlement_failed');
    assert.equal(run.calls, 1);
    const { data: { events } } = reviewFrame(dir, { allowUnobservedTail: true });
    assert.ok(!events.some(e => e.kind === 'tool.executing'));
  }
});

const meta = { attemptId: 'a', cap: 8192, bytes: 64000 };
const usage = { promptTokens: 20, completionTokens: 10, totalTokens: 30, cachedPromptTokens: 10 };
const finished = { finishReason: 'stop', usage };
test('immediate summarization does not force fabricated identifiers into a future branch', async t => {
  const plan = { ...corePlan(), captureToolIds: true };
  const dir = join(temp(t),'bindings');
  const samples = [];
  const mock = offlineGate(plan);
  const result = await runStudy(plan, dir, { live: false, async send(...args) {
    const response = await mock.send(...args);
    const body = (await response.text()).replaceAll('offline-1-0','call-private-01');
    const observed = observeSSE(new Response(body,{ headers: response.headers }));
    samples.push(observed);
    return observed.response;
  } });
  assert.equal(result.stopped, null);
  const frame = reviewFrame(dir);
  const end = frame.data.events.find(e => e.kind === 'provider.finished');
  const local = join(dir,'local-only'), wire = samples[0].result();
  assert.equal(frame.local[end.traceSeq].tools[0].id, 'call-private-01');
  assert.ok(!JSON.stringify(frame.data).includes('call-private-01'));
  assert.ok(!JSON.stringify(wire).includes('call-private-01'));
  assert.ok(compareSSE(local, end, wire));
  const replayed = replayResponse(local, end);
  assert.ok((await replayed.text()).includes('call-private-01'));
  wire.slots[0][3] = 'different';
  assert.equal(compareSSE(local, end, wire), false);
});

test('the two existing evaluation profiles stay fixed, true comparison reserves are shared and fail closed', t => {
  assert.equal(new Budget('real_model', 1).profile.outputTokens, 512);
  assert.equal(new Budget('real_model', { workflows: 4 }).profile.bytes, 32000);
  assert.throws(() => new Budget('real_model', { review: 2049 }));
  assert.equal(new Budget('real_model', { review: 8192 }).profile.retries, 0);
  const root = temp(t);
  const meter = ledger(root, 1.5, 10);
  assert.throws(() => meter.reserve({ ...meta, bytes: 64001 }));
  meter.reserve(meta);
  assert.throws(() => ledger(root, 1.5, 10).reserve(meta));
  assert.throws(() => meter.settle({ attemptId: 'wrong' }, finished));
  const paid = meter.settle(meta, finished);
  assert.equal(paid.cost, 0.0001004);
  assert.equal(paid.bound, 1.5001004);
  assert.throws(() => ledger(root, 0, 10).status());
  const low = { ...meta, cap: 2048, attemptId: 'b' };
  meter.reserve(low);
  const stopped = meter.settle(low, { streamFailure: { lastReportedUsage: usage } });
  assert.equal(stopped.bound, 1.7101004);
  assert.equal(stopped.known, 1);
  assert.throws(() => ledger(root, 1.5, 10).reserve(meta));
  assert.throws(() => ledger(temp(t), 9.791, 10).reserve(meta));
});
test('hard request limit, inconsistent or excessive counts and a stopped account survive relaunch', t => {
  const meter = ledger(temp(t), 0, 10);
  for (let i = 0; i < 60; i++) {
    const m = { ...meta, attemptId: String(i) };
    meter.reserve(m);
    meter.settle(m, finished);
  }
  assert.throws(() => meter.reserve(meta));
  for (const bad of [{ completionTokens: 8193, totalTokens: 8213 }, { totalTokens: 31 }, { reasoningTokens: 11 }]) {
    const next = ledger(temp(t), 0, 10);
    next.reserve(meta);
    assert.equal(next.settle(meta, { ...finished, usage: { ...usage, ...bad } }).held, 0.21);
    assert.throws(() => next.reserve(meta));
  }
  for (const input of ['C:\\Users\\fake', 'bearer abcdefghijklmnop', 'a token.txt', '/home/example/path']) {
    assert.equal(safeInput(input), false);
  }
});

test('valid wire, useful output and actual checkpoint are separate judgments', () => {
  const end = { purpose: 'summary', fields: { validTerminal: true, finish: 'length',
    usage: { completionTokens: 2048, reasoningTokens: 2048 } } };
  const empty = { content: '', tools: [] };
  assert.equal(outputState(end, empty), 'reasoning_only_limit');
  assert.equal(outputState(end, { ...empty, content: 'cut' }), 'length');
  end.fields.finish = 'stop';
  assert.equal(outputState(end, empty), 'empty_text');
  end.fields.validTerminal = false;
  assert.equal(outputState(end, { ...empty, content: 'final' }), 'invalid_terminal');
});

test('flag a new absolute path only for a matching successful write in the projected workspace', () => {
  const request = { instructions: 'Active workspace directory: .', messages: [
    { role: 'assistant', toolCalls: [{ name: 'write_file', id: 'a',
      argumentsJson: JSON.stringify({ path: 'note.md', content: 'abc' }) }] },
    { role: 'tool', content: 'Wrote 3 bytes to note.md', toolCallId: 'a', isError: false },
  ] };
  const check = content => unverifiedPaths(request, { content }, ['note.md']);
  assert.deepEqual(check('交付 `/workspace/note.md`'), [{ receipt: 'note.md', start: 4, length: 18 }]);
  assert.deepEqual(check('交付 `note.md` 和 `/unknown.md`'), []);
  request.messages[1].isError = true;
  assert.deepEqual(check('`/workspace/note.md`'), []);
  request.messages[1].isError = false;
  request.messages.push({ role: 'user', content: 'Check /workspace/note.md' });
  assert.deepEqual(check('`/workspace/note.md`'), []);
});

test('an additional study keeps the earlier request count and plan identity distinct', t => {
  const first = custodyPlan(), next = transferPlan();
  assert.notDeepEqual(next.stages, first.stages);
  assert.ok(next.trail.every(name => !Object.hasOwn(first.files, name)));
  assert.equal(next.trail.length, 22);
  const dir = temp(t);
  assert.throws(() => ledger(dir, 1.6, 10, -1));
  const remaining = ledger(dir, 1.6, 10, 59);
  remaining.reserve(meta);
  remaining.settle(meta, finished);
  assert.throws(() => remaining.reserve(meta));
  assert.throws(() => ledger(dir, 1.6, 10).status());
});

test('a reserved step delivers the handoff but the journal, request and report retain the limit', async t => {
  const plan = corePlan(), dir = join(temp(t),'handoff');
  plan.stages[0].reportAtStep = 2;
  const run = await runStudy(plan,dir,offlineGate(plan));
  assert.equal(run.calls,2);
  assert.equal(run.stopped,null);
  assert.equal(run.phases[0].error,'TOOL_LOOP_LIMIT');
  assert.equal(run.phases[0].status,'failed');
  const wire = JSON.parse(readFileSync(join(dir,'local-only','input-2.json'),'utf8')).body;
  assert.equal(wire.tools,undefined);
  assert.match(wire.messages[0].content,/No tools are available/);
  assert.doesNotMatch(wire.messages[0].content,/artifact_publish|ask_user|doc_inspect/);
  assert.equal(wire.messages[1].content,reportNotice);
  const { data } = reviewFrame(dir);
  const report = diagnose(data);
  assert.deepEqual(report.requests.at(-1).inputs.map(i => i.kind),
    ['instruction_render','final_report_guide','journal_position','journal_position','journal_position']);
  assert.deepEqual(report.requests.map(q => q.guidance.available),[1,0]);
  assert.equal(report.runs[0].reason,'max_steps');
  assert.equal(report.runs[0].finish,'stop');
  assert.equal(report.runs[0].error,'TOOL_LOOP_LIMIT');
  assert.equal(report.budgets.at(-1).reportOnly,true);
  assert.equal(report.budgets.at(-1).action,'fits');
});

test('a tool-free handoff includes a measured closing boundary after the last tool, never a fake user turn', async t => {
  const plan = corePlan(), dir = join(temp(t),'closing');
  plan.remindAfterTools = true;
  plan.stages[0].reportAtStep = 2;
  const run = await runStudy(plan,dir,offlineGate(plan));
  assert.equal(run.calls,2);
  assert.equal(run.phases[0].error,'TOOL_LOOP_LIMIT');
  const wire = JSON.parse(readFileSync(join(dir,'local-only','input-2.json'),'utf8')).body;
  assert.equal(wire.tools,undefined);
  assert.deepEqual(wire.messages.map(m => m.role), ['system','system','user','assistant','tool','system']);
  assert.equal(wire.messages[1].content,reportNotice);
  assert.match(wire.messages.at(-1).content,/Do not output a tool call/);
  const { data } = reviewFrame(dir);
  const report = diagnose(data);
  const budget = report.budgets.at(-1);
  assert.equal(budget.closingReminder.state,'included');
  assert.equal(budget.tail, budget.closingReminder.tokens);
  assert.ok(budget.tail > 0);
  assert.equal(report.requests.at(-1).inputs.at(-1).kind,'closing_reminder');
  assert.equal(report.requests.at(-1).inputs.at(-2).kind,'journal_position');
  assert(!JSON.stringify(data).includes('End of recorded actions'));
  const e = data.events.find(e => e.kind === 'context.budget' && e.fields.closingReminder);
  e.fields.closingReminder.guide = e.fields.reportGuide;
  assert.equal(diagnose(data).requests.at(-1).inputs.at(-1).kind,'unknown');
});

test('the visible catalog follows stage permissions and a forbidden proposal gets no effect', async t => {
  const plan = custodyPlan(), dir = join(temp(t),'local');
  const target = 'mid.json';
  assert(plan.outputs.includes(target));
  const note = 'Do not send memory_note or doc_read as a command. Marker {{ memory_summary }}';
  plan.note = note;
  plan.stages = [{ text:'Only read.',writes:[] },{ text:'Now writing is allowed.',writes:[target] }];
  const write = [['write_file',{path:target,content:'ok'}]];
  const result = await runStudy(plan,dir,offlineGate(plan,[[write,'declined'], [write,'saved']]));
  assert.equal(result.stopped,null);
  assert.equal(result.calls,4);
  assert.deepEqual(result.phases.map(p => p.files),[{}, {[target]:'ok'}]);
  const {data} = reviewFrame(dir);
  const report = diagnose(data);
  assert.deepEqual(report.requests.map(q => q.guidance.available),[1,1,2,2]);
  assert.ok(report.requests.every(q => !q.guidance.missing.length));
  assert.equal(data.events.filter(e => e.kind === 'tool.executing').length,1);
  const original = JSON.parse(readFileSync(join(dir,'local-only','input-1.json'),'utf8')).body;
  assert.ok(original.messages[0].content.includes(note));
  assert.ok(!original.tools.some(t => t.function.name === 'write_file'));
  // Recreate an attested old hint and check the earliest verifiable request.
  const q = report.requests[0];
  const base = data.events.find(e => e.traceSeq === q.guidance.source).fields.toolGuidance.parts[0];
  base.named.push('ask_user');
  const issues = through => diagnose(data,through).anomalies.filter(e => e.code === 'unavailable_tool_hint');
  assert.deepEqual(issues(),[]); // competing evidence
  base.missing.push('ask_user');
  assert.deepEqual(issues(q.seq-1),[]);
  assert.deepEqual(issues(q.seq),[{code:'unavailable_tool_hint',seq:q.seq,evidence:[q.guidance.source]}]);
  const request = data.events.find(e => e.traceSeq === q.seq);
  request.fields.instructions.version = 'different';
  assert.deepEqual(issues(),[]);
});

test('a stage catalog includes only public paths in scope, works without revealing future material and closes writes', async t => {
  const root = temp(t);
  const plan = { ...corePlan(), id: 'handoff', fieldStudy: true, maxRequests: 12, steps: 4,
    grantsFromPhase: 1, files: { 'a.txt':'Example\n' }, allowed: ['read_file','write_file'],
    outputs: ['x.json','later.md'], deny: [], stages: [
      { text:'Prepare the first file', writes:['x.json'], reopen:true },
      { text:'Store the record', add:{ 'b.txt':'Other example\n' }, writes:['later.md'], reopen:true },
      { text:'Check the record', writes:[] },
    ] };
  const stage = join(root,'catalog');
  const write = path => ['write_file',{path, content: '{}'}];
  const read = path => ['read_file',{path}];
  const result = await runStudy(plan,stage,offlineGate(plan,[
    [[read('b.txt'),write('later.md'),read('a.txt')],[write('x.json')],'done'],
    [[read('b.txt'),read('x.json')],[write('later.md')],'done'],
    [[write('x.json'),read('later.md')],'done'],
  ]));
  assert.equal(result.stopped, null);
  assert.deepEqual(result.phases.map(p => p.status),['completed','completed','completed']);
  assert.deepEqual(result.phases[0].files,{'x.json':'{}'});
  assert.deepEqual(result.phases[1].files,{'x.json':'{}','later.md':'{}'});
  assert.deepEqual(result.phases[2].files,result.phases[1].files);
  const request = q => JSON.parse(readFileSync(join(stage,'local-only','input-' + q + '.json'),'utf8')).body;
  const catalog = q => Object.fromEntries(request(q).tools.map(({ function: f }) => [f.name,f.parameters.properties.path.enum]));
  assert.deepEqual(catalog(1),{read_file:['a.txt','x.json'],write_file:['x.json']});
  assert.doesNotMatch(JSON.stringify(request(1)),/b\.txt|later\.md/);
  assert.deepEqual(catalog(4),{read_file:['a.txt','b.txt','later.md','x.json'],write_file:['later.md']});
  assert.deepEqual(catalog(7),{read_file:['a.txt','b.txt','later.md','x.json']});
  const events = reviewFrame(stage).data.events;
  assert.equal(events.filter(e=>e.kind==='tool.executing').length,6);
  plan.stages[0].reopen = false;
  await assert.rejects(runStudy(plan,join(root,'stale'),offlineGate(plan,[[],[],[]])),/stage-scoped grants/);
});

test('legacy tool advice is unavailable in the real study path', async t => {
  const plan = { ...corePlan(),legacyToolHints:true };
  await assert.rejects(runStudy(plan,join(temp(t),'live-denied'), {live:true,replay:{live:false}}));
  await assert.rejects(runStudy(plan,join(temp(t),'no-prefix'), {live:false}));
});

test('only pinned offline comparisons can reproduce split-position receipts, independently of host guidance', async t => {
  const base = corePlan(), root = temp(t), legacy = { ...base, legacyReadHeader: true };
  await assert.rejects(runStudy(legacy, join(root,'live'), { live: true, replay: { live: false } }));
  await assert.rejects(runStudy(legacy, join(root,'unfrozen'), { live: false }));
  const captured = [];
  for (const [plan, mode, count] of [[base, 'physical', 1], [legacy, 'positions', 2]]) {
    const out = join(root, mode);
    const replay = { ...offlineGate(plan), through: plan.maxRequests };
    const result = await runStudy(plan, out, { live: false, replay, send() { assert.fail('unexpected turn'); } });
    assert.equal(result.stopped, null);
    const { body } = JSON.parse(readFileSync(join(out, 'local-only', 'input-2.json'), 'utf8'));
    const receipt = body.messages.find(m => m.role === 'tool');
    assert.equal(receipt.content, 'verification.txt — lines 1-' + count + ' of ' + count + '\n' + base.files['verification.txt']);
    const { events } = JSON.parse(readFileSync(join(out, 'trace.json'), 'utf8'));
    const read = events.find(e => e.kind === 'tool.returned').fields.read;
    assert.deepEqual([read.headerMode, read.lines, read.physicalLines, read.start, read.end], [mode, 2, 1, 0, 2]);
    captured.push(body);
  }
  assert.deepEqual(captured[0].tools, captured[1].tools);
  assert.deepEqual(captured[0].messages.slice(0,-1), captured[1].messages.slice(0,-1));
});

test('a denied sibling read stays a tool error, preserves usage, and lets the valid read reach the next request', async t => {
  const plan = custodyPlan(), dir = join(temp(t), 'study');
  const path = 'slip-M74.md';
  const paths = new Set([...Object.keys(plan.files), ...plan.outputs]);
  for (const bad of ['.', '', '..', '../' + path, 'C:\\' + path, '.\\..\\' + path, 'secret.md']) {
    assert.equal(permittedTarget('read_file', { path: bad }, paths, plan.outputs), false);
  }
  assert.equal(permittedTarget('read_file', { path: './' + path }, paths, plan.outputs), true);
  assert.equal(permittedTarget('write_file', { path }, paths, plan.outputs), false);
  assert.equal(permittedTarget('shell', { path }, paths, plan.outputs), false);
  const batch = [['read_file', { path }], ['read_file', { path: '.' }]];
  const gate = offlineGate(plan, [[batch, 'done']]);
  const result = await runStudy(plan, dir, gate);
  assert.equal(result.stopped, null);
  assert.equal(result.calls, 2);
  const trace = JSON.parse(readFileSync(join(dir, 'trace.json'), 'utf8'));
  const end = trace.events.find(v => v.kind === 'provider.finished').fields;
  assert.equal(end.validTerminal, true);
  assert.equal(end.issue, null);
  assert.equal(end.usage.totalTokens, 60);
  assert.equal(trace.events.filter(e => e.kind === 'tool.executing').length, 1);
  const messages = JSON.parse(readFileSync(join(dir, 'local-only', 'input-2.json'), 'utf8')).body.messages;
  const results = messages.filter(m => m.role === 'tool');
  assert.equal(results.length, 2);
  assert.match(results[0].content, /CEDAR-409/);
  assert.match(results[1].content, /Tool input not permitted/);
  assert.ok(!results[1].content.includes('slip-'));
  const frame = reviewFrame(dir);
  const [proposal, receipt] = Object.values(frame.local);
  assert.equal(receipt.inputs[0].source, 'forwarded');
  assert.equal(localMatches(proposal, 'CEDAR-409').input.state, 'absent');
  const resultHit = localMatches(receipt, 'CEDAR-409').input;
  assert.equal(resultHit.state, 'found');
  assert.ok(resultHit.samples.some(x => x.label.endsWith('工具回执')));
  assert.equal(localMatches(receipt, 'Tool input not permitted').input.state, 'found');
});

for (const planOf of [corePlan, cataloguePlan, custodyPlan, transferPlan]) {
  test('offline service and private source isolation - ' + planOf.name, async t => {
    const root = temp(t), dir = join(root, 'study');
    const plan = planOf();
    const gate = offlineGate(plan);
    const recorded = [];
    const result = await runStudy(plan, dir, {
      ...gate, async send(...args) {
        const parts = observeSSE(await gate.send(...args));
        recorded.push(parts);
        return parts.response;
      },
    });
    assert.equal(result.stopped, null);
    assert.deepEqual(result.phases.map(v => v.status), plan.stages.map(() => 'completed'));
    assert.equal(result.calls, gate.seen.length);
    const trace = readFileSync(join(dir, 'trace.json'), 'utf8');
    assert.ok(!trace.includes('LOCAL_ONLY_RESPONSE_'));
    const filtered = JSON.parse(trace).events.filter(v => v.kind === 'provider.finished');
    assert.equal(filtered.length, result.calls);
    assert.ok(recorded.every((value, index) => compareSSE(join(dir, 'local-only'), filtered[index], value.result())));
    assert.ok(!compareSSE(join(dir, 'local-only'), filtered[0], recorded[1].result()));
    assert.deepEqual(filtered.map(e => e.attemptId), gate.seen.map(e => e.attemptId));
    assert.ok(readdirSync(join(dir, 'local-only')).filter(f => f.endsWith('.jsonl')).length === result.calls);
    if (plan.id === 'core') {
      assert.equal(result.calls, 4);
      const local = join(dir, 'local-only');
      const next = JSON.parse(readFileSync(join(local, 'input-2.json'), 'utf8')).request;
      assert.throws(() => replayResponse(local, filtered[0], [{ role: 'assistant', toolCalls: [] }]));
      const tail = offlineGate(plan, [[], [plan.answer]]);
      const continued = await runStudy(plan, join(root, 'continued'), {
        ...tail, replay: { through: 3, live: false, send(_url, _init, m) {
          return replayResponse(local, filtered[m.q - 1], m.q === 1 ? next.messages : []);
        } },
      });
      assert.equal(continued.stopped, null);
      assert.deepEqual(tail.seen.map(m => m.q), [4]);
      const rows = JSON.parse(readFileSync(join(root, 'continued', 'local-only', 'assessment.json'), 'utf8'));
      assert.deepEqual(rows.map(r => r.replayed), [true, true, true, false]);
      assert.equal(rows[2].checkpoint, 'compaction.completed');
      assert.ok(result.phases[0].summaryInstalled);
      assert.equal(result.phases.at(-1).finalText, plan.answer);
    } else if (plan.trail) {
      assert.equal(gate.seen.filter(x => x.purpose === 'answer').length, 26);
      assert.equal(result.approvals.length, 3);
    } else {
      assert.ok(result.duplicate);
      assert.deepEqual(result.approvals.filter(d => d.decision === 'deny').map(d => d.path), ['candidate.md']);
      const source = q => JSON.parse(readFileSync(join(dir, 'local-only', 'input-' + q + '.json'), 'utf8'));
      const summary = source(gate.seen.find(i => i.purpose === 'summary').q);
      assert.ok(JSON.stringify(summary.body.messages).includes('VOL-T9Q4'));
      assert.ok(!JSON.stringify(summary.body.messages).includes('LOCAL_ONLY_RESPONSE_'));
      const checks = JSON.parse(readFileSync(join(dir, 'local-only', 'assessment.json'), 'utf8'));
      const summaryCheck = checks.find(v => v.purpose === 'summary');
      assert.ok(summaryCheck.missingReferences.includes('VOL-T9Q4'));
      assert.ok(summaryCheck.usable);
      const absent = summaryCheck.references.find(r => r.id === 'VOL-T9Q4');
      assert.deepEqual(absent.nextVisible, []);
      assert.equal(absent.nextQ, summaryCheck.q + 1);
      const older = structuredClone(summary);
      older.request.instructions = older.body.messages[0].content = 'Prior guidance.';
      older.meta.fingerprint = sameInput(JSON.stringify(older.body));
      const variant = join(root, 'summary-control');
      await compareRequest(plan, variant, offlineGate(plan), older, 'summary_policy');
      const modified = JSON.parse(readFileSync(join(variant, 'local-only', 'input-1.json'), 'utf8'));
      assert.deepEqual(modified.body, summary.body);
      const detached = JSON.parse(readFileSync(join(variant, 'local-only', 'assessment.json'), 'utf8'));
      assert.equal(detached[0].checkpoint, 'detached');
      const input = source(3);
      const compare = { ...plan, outputTokens: 2048 };
      const secondary = offlineGate(plan);
      await compareRequest(compare, join(root, 'pair'), secondary, input);
      assert.equal(secondary.seen.length, 1);
      assert.equal(secondary.seen[0].fingerprint, input.meta.fingerprint);
      const after = JSON.parse(readFileSync(join(root, 'pair', 'local-only', 'input-1.json'), 'utf8')).body;
      assert.deepEqual(after, { ...input.body, max_tokens: 2048 });
      const exact = join(root, 'exact');
      const sample = offlineGate(plan);
      await compareRequest(plan, exact, sample, input, 'observed');
      assert.deepEqual(JSON.parse(readFileSync(join(exact, 'local-only', 'input-1.json'), 'utf8')).body, input.body);
      assert.equal(sample.seen.length, 1);
      assert.equal(JSON.parse(readFileSync(join(exact, 'local-only', 'result.json'), 'utf8')).toolsExecuted, 0);
      const previous = structuredClone(input);
      const original = previous.request.instructions.replace(reportPathsInstruction + '\n', '');
      assert.notEqual(original, input.request.instructions);
      previous.body.messages[0].content = previous.request.instructions = original;
      previous.meta.fingerprint = sameInput(JSON.stringify(previous.body));
      await compareRequest(plan, join(root, 'paths'), offlineGate(plan), previous, 'receipt_paths');
      const updated = JSON.parse(readFileSync(join(root, 'paths', 'local-only', 'input-1.json'), 'utf8'));
      assert.deepEqual(updated.body, input.body);
      assert.equal(previous.request.instructions, original);
      await assert.rejects(compareRequest(plan, join(root, 'twice'), secondary, input, 'receipt_paths'));
      input.request.messages[0].content += ' altered';
      await assert.rejects(compareRequest(compare, join(root, 'reject'), secondary, input));
      assert.equal(secondary.seen.length, 1);
    }
  });
}
