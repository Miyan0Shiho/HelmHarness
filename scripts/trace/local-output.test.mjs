import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createDeepSeekProvider, observeModel } from '../../packages/runtime/dist/index.js';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';
import { localOutputs, readLocalOutput } from './local-output.mjs';
import { historicalReasoning, identifierLeads, literalPath, localMatches } from './local-search.mjs';
import { bindLocalInputs, localInput } from './local-input.mjs';
import { localFrame, writeLocalPage } from './local-view.mjs';
import { page, snapshot } from './view.mjs';
import { diagnose } from './diagnose.mjs';

const secret = 'fixture-credential-DO-NOT-LOG';
const marker = 'LOCAL-ONLY-例🌿</script><script>throw 1</script>';
const base = { model: 'deepseek-flash', instructions: 'test', messages: [{ role: 'user', content: 'start' }], tools: [] };
const usage = { prompt_tokens: 11, completion_tokens: 9, total_tokens: 20, completion_tokens_details: { reasoning_tokens: 4 } };
const delta = (v, finish = null) => ({ choices: [{ index: 0, delta: v, finish_reason: finish }] });
const call = (name, args) => ({ tool_calls: [{ index: 0, id: 't', type: 'function', function: { name, arguments: args } }] });
function harness(t, includeInputs = false, includeToolIds = false) {
  const root = mkdtempSync(join(tmpdir(), 'hh-local-output-'));
  const store = new TraceStore(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  assert.ok(store.port);
  const sessionId = randomUUID();
  const directory = join(root, 'private');
  const errors = [];
  const wire = [];
  const attach = localOutputs({ directory, sessionId, includeInputs, includeToolIds, expiresAt: Date.now() + 60_000, onError: v => errors.push(v) });
  const send = async (frames, changes = {}, wrapper = attach, request = base) => {
    const provider = createDeepSeekProvider({
      apiKey: secret, baseURL: 'https://api.deepseek.com', maxRetries: 0,
      fetch: async (_url, options) => {
        wire.push(options.body);
        return new Response(frames.map(x => 'data: ' + JSON.stringify(x) + '\n\n').join('') + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const received = [];
    for await (const event of observeModel(store.port, { sessionId, purpose: 'answer', modelCallId: randomUUID(), ...changes },
      wrapper(provider), request, new AbortController().signal)) received.push(event.type);
    return received;
  };
  return { root, store, directory, send, sessionId, errors, wire, export: () => store.export({ sessionId }, 0) };
}
const parts = [delta({ reasoning_content: marker.slice(0, 13) }), delta({ reasoning_content: marker.slice(13) })];
const done = [...parts, delta({ content: 'visible' }, 'stop'), { choices: [], usage }];

test('exact per-attempt fields for an answer, summary and truncated tool stream, never present in a shared trace', async t => {
  const h = harness(t);
  await h.send(done);
  await h.send(done, { purpose: 'summary' });
  await assert.rejects(h.send([...parts, delta(call('write_file', ''), 'length'), { choices: [], usage }]));
  const standard = h.export();
  const frame = localFrame(standard, h.directory);
  const rows = standard.events.filter(e => e.kind === 'provider.finished');
  assert.equal(rows.length, 3);
  for (const row of rows) assert.equal(frame.local[row.traceSeq].reasoning_content, marker);
  assert.equal(frame.local[rows[1].traceSeq].content, 'visible');
  assert.equal(frame.local[rows[1].traceSeq].inputs, undefined);
  const final = rows[2];
  assert.equal(final.fields.issue, 'missing_arguments');
  assert.equal(final.fields.usageState, 'provisional');
  assert.deepEqual(frame.local[final.traceSeq].tools, [{ name: 'write_file', index: 0, arguments: '' }]);
  assert.equal(frame.local[final.traceSeq].state, 'failed');
  const slot = final.fields.slots[0];
  for (const altered of [{ ...slot, parts: slot.parts + 1 }, { ...slot, tool: null }, { ...slot, index: slot.index + 1 }]) {
    assert.throws(() => readLocalOutput(h.directory, { ...final, fields: { ...final.fields, slots: [altered] } }));
  }
  const input = join(h.root, 'data.json');
  writeFileSync(input, JSON.stringify(standard));
  const output = join(h.root, 'local.html');
  assert.equal(writeLocalPage(input, h.directory, output), 3);
  assert.throws(() => writeLocalPage(input, h.directory, output), /EEXIST/);
  const html = readFileSync(output, 'utf8');
  assert.ok(html.includes('请勿转发') && !html.includes(marker));
  for (const part of [standard, snapshot(standard), diagnose(frame.data, frame.through)]) {
    assert.ok(!JSON.stringify(part).includes('LOCAL-ONLY'));
  }
  const publicPage = page(snapshot(standard));
  assert.ok(!publicPage.includes('请勿转发'));
  assert.equal(frame.data.local, undefined);
  assert.ok(readdirSync(h.directory).every(f => !readFileSync(join(h.directory, f), 'utf8').includes(secret)));
  assert.deepEqual(h.errors, []);
});

test('opt-in private identifiers distinguish equal parameters before any follow-up model input', async t => {
  const h = harness(t, false, true);
  const values = ['call_a_unique', 'call_b_unique'];
  const start = values.map((id, index) => ({ id, index, type: 'function', function: { name: 'read_file', arguments: '{' } }));
  await h.send([delta({ tool_calls: start }), delta({ tool_calls: values.map((_, index) =>
    ({ index, function: { arguments: '}' } })) }, 'tool_calls'), { choices: [], usage }]);
  const exported = h.export();
  assert.ok(values.every(id => !JSON.stringify(exported).includes(id)));
  const [v] = Object.values(localFrame(exported, h.directory).local);
  assert.deepEqual(v.tools.map(t => t.id), values);
  assert.deepEqual(v.tools.map(t => t.arguments), ['{}','{}']);
  assert.equal(v.inputs, undefined);
});

test('keeps the observed prefix on missing finish, distinguishes no text and joins fragmented arguments', async t => {
  const h = harness(t);
  await assert.rejects(h.send([...parts, delta({ content: 'partial' })]));
  await h.send([delta(call('read_file', '{')), delta({ tool_calls: [{ index: 0, function: { arguments: '}' } }] }, 'tool_calls'),
    { choices: [], usage }]);
  const b = h.export();
  const [one, two] = Object.values(localFrame(b, h.directory).local);
  assert.equal(one.state, 'failed');
  assert.equal(one.reasoning_content, marker);
  assert.equal(one.content, 'partial');
  assert.equal(two.reasoning_content, '');
  assert.equal(two.tools[0].arguments, '{}');
});

test('parallel sessions, memory jobs and ordinary providers do not inherit the grant', async t => {
  const h = harness(t);
  const results = await Promise.all([h.send(done, { sessionId: randomUUID() }), h.send(done, { purpose: 'memory' }),
    h.send(done, {}, provider => provider), h.send(done)]);
  assert.deepEqual(results[0], results[3]);
  assert.equal(readdirSync(h.directory).length, 1);
  assert.throws(() => localFrame(h.export(), h.directory));
  assert.deepEqual(h.errors, []);
});

test('rejects missing or altered companions and never overwrites an earlier attempt', async t => {
  const h = harness(t);
  await h.send(done);
  const row = h.export().events.find(e => e.kind === 'provider.finished');
  assert.throws(() => readLocalOutput(h.directory, { ...row, attemptId: '../other' }));
  assert.throws(() => readLocalOutput(h.directory, { ...row, purpose: 'summary' }));
  assert.throws(() => readLocalOutput(h.directory, { ...row, fields: { ...row.fields, opaqueChars: 1 } }));
  const file = join(h.directory, row.attemptId + '.jsonl');
  const bytes = readFileSync(file, 'utf8');
  writeFileSync(file, bytes.replace('visible', 'changed'));
  assert.throws(() => readLocalOutput(h.directory, row));
  writeFileSync(file, bytes.slice(0, -1));
  assert.throws(() => readLocalOutput(h.directory, row));
  assert.throws(() => localOutputs({ directory: h.directory, sessionId: 's', expiresAt: Date.now() + 1000, onError() {} }));
});

test('local input opt-in binds exact SDK body and received output only to a completed matching attempt', async t => {
  const h = harness(t, true);
  const request = { ...base, instructions: 'INPUT-CANARY ' + marker };
  await h.send(done, { purpose: 'summary' }, undefined, request);
  await h.send(done, { sessionId: randomUUID() }, undefined, request);
  await h.send(done, { purpose: 'memory' }, undefined, request);
  await assert.rejects(h.send([...parts, delta({ content: 'partial' })], {}, undefined, request));
  const trace = h.export();
  const rows = trace.events.filter(e => e.kind === 'provider.finished' && e.purpose !== 'memory');
  const frame = localFrame(trace, h.directory);
  assert.equal(readdirSync(h.directory).length, 2);
  assert.equal(Object.keys(frame.local).length, 2);
  for (const [i, end] of rows.entries()) {
    const dispatch = trace.events.find(e => e.kind === 'transport.dispatched' && e.attemptId === end.attemptId);
    const local = frame.local[end.traceSeq];
    assert.deepEqual(local.inputs, [{ seq: dispatch.traceSeq, source: 'sdk', body: h.wire[i ? 3 : 0] }]);
    assert.equal(JSON.parse(local.inputs[0].body).messages[0].content, request.instructions);
    assert.equal(local.state, i ? 'failed' : 'ended');
    const changed = { ...dispatch, fields: { ...dispatch.fields, bytes: 42 } };
    assert.throws(() => bindLocalInputs([changed], local.inputs), /MISMATCHED/);
    assert.throws(() => bindLocalInputs([dispatch], local.inputs, 'transport.forwarded'), /WRONG/);
    assert.throws(() => bindLocalInputs([], local.inputs), /MISSING/);
    assert.throws(() => bindLocalInputs([dispatch], [local.inputs[0], local.inputs[0]]), /MISSING/);
  }
  assert.ok(!JSON.stringify(trace).includes('INPUT-CANARY'));
  assert.ok(!JSON.stringify(diagnose(frame.data, frame.through)).includes('INPUT-CANARY'));
  assert.ok(!JSON.stringify(frame).includes(secret));
  assert.deepEqual(h.errors, []);
});

test('search separates history, current attempt, missing data and unfinished streams', () => {
  const term = 'X-48/图.<';
  const view = {
    inputs: [{ seq: 14, source: 'sdk', body: JSON.stringify({ messages: [
      { role: 'assistant', content: null, reasoning_content: term, tool_calls: [
        { function: { name: 'write', arguments: JSON.stringify({ text: term }) } },
      ] },
      { role: 'tool', content: 'read ' + term },
    ] }) }],
    state: 'ended', reasoning_content: 'review ' + term, content: 'id omitted', tools: [],
  };
  const found = localMatches(view, term);
  assert.deepEqual(found.input.samples.map(v => v.label), [
    'SDK #14 · 历史推理', 'SDK #14 · 历史参数', 'SDK #14 · 工具回执',
  ]);
  assert.deepEqual(Object.values(found).map(x => x.state), ['found', 'found', 'absent', 'empty']);
  assert.equal(localMatches(view, term.toLowerCase()).input.state, 'absent');
  assert.equal(localMatches({ ...view, inputs: undefined }, term).input.state, 'unknown');
  assert.equal(localMatches({ ...view, inputs: [{ skipped: 'size' }] }, term).input.state, 'unknown');
  assert.equal(localMatches(null, term).reasoning.state, 'unknown');
  assert.equal(localMatches(view, term, true).content.state, 'partial');
  assert.equal(localMatches({ ...view, state: 'failed' }, term).tools.state, 'partial');
  assert.equal(localMatches(view, term, true).reasoning.state, 'found');
  assert.throws(() => localMatches(view, ''), /INVALID_LITERAL/);
});

test('literal positions separate each message and tool, include repeated evidence and bound excerpts', () => {
  const needle = 'Z<01>';
  const body = JSON.stringify({ messages: [
    { role: 'system', content: '🧾' + needle.repeat(50) },
    { role: 'tool', content: needle + ' then ' + needle },
    { role: 'assistant', content: null, tool_calls: [
      { function: { name: 'one', arguments: '{}' } },
      { function: { name: 'two', arguments: JSON.stringify({ id: needle }) } },
    ] },
    ...Array.from({ length: 25 }, () => ({ role: 'tool', content: needle })),
  ] });
  const view = { inputs: [{ seq: 16, source: 'forwarded', body }], state: 'ended',
    tools: [{ index: 0, name: 'write', arguments: needle + ' ' + needle }] };
  const r = localMatches(view, needle);
  assert.equal(r.input.boundary, 'forwarded');
  assert.equal(r.input.occurrences, 78);
  assert.equal(r.input.samples.length, 12);
  assert.deepEqual(r.input.samples.slice(0,5).map(s => [s.message, s.slot, s.offset]), [
    [1, undefined, 2], [1, undefined, 7], [2, undefined, 0], [2, undefined, 11], [3, 2, 7],
  ]);
  assert.deepEqual(r.tools.samples.map(s => [s.slot, s.offset]), [[1, 0], [1, 6]]);
  assert.equal(r.tools.occurrences, 2);
  assert.equal(localMatches({ ...view, inputs: [...view.inputs, { skipped: 'size' }] }, needle).input.boundary, undefined);
  assert.equal(localMatches({ ...view, inputs: [...view.inputs, ...view.inputs] }, needle).input.boundary, undefined);
});

test('literal changes compare like inputs and distinguish summary, answer and unobservable gaps', () => {
  function row(seq, yes, source = 'sdk', purpose = 'answer', output = {}) {
    const body = JSON.stringify({ messages: [{ role: 'user', content: yes ? 'ID69' : 'other' }] });
    const view = source && { inputs: [{ seq: seq - 1, source, body }], state: 'ended', tools: [], ...output };
    return { seq, purpose, result: localMatches(view, 'ID69') };
  }
  assert.deepEqual(literalPath([
    row(1,false), row(2,true), row(3,true,'sdk','summary',{ content:'ID69' }),
    row(4,false,'sdk','answer',{ reasoning_content:'ID69' }), row(5,false), row(6,true),
    row(7,false,null), row(8,false), row(9,true), row(10,false,'forwarded'), row(11,true,'forwarded'),
    row(12,false,'forwarded','answer',{ tools:[{ index:0, name:'write', arguments:'ID69' }] }),
  ]), [
    { kind:'answerInput', at:2 }, { kind:'summarySource', at:3 }, { kind:'summaryText', at:3 },
    { kind:'removed', from:2, at:4 }, { kind:'reasoning', at:4 }, { kind:'returned', from:5, at:6 },
    { kind:'removed', from:11, at:12 }, { kind:'tools', at:12 },
  ]);
});

test('identifier leads find a proposal before it recurs in history, never consult a future answer or imply guilt', () => {
  const capture = (seq, text, saved = {}) => ({
    seq, purpose:'answer', saved:{
      state:'ended', inputs: text != null ? [{ source:'forwarded', body:JSON.stringify({
        messages:[{ role:'tool',content:text },{ role:'assistant',reasoning_content:'SRC01',
          tool_calls:[{ function:{ name:'lookup',arguments:'{"x":"DOC42"}' } }] }],
        tools:[{ type:'function', function:{ name:'TOOL89' } }],
      }) }] : [], content:'', tools:[], ...saved,
    },
  });
  const rows = [
    capture(9,'sheet 39 receipt RV25', { content:'RV39 = RV25. SRC01 TOOL89 DOC42 RV3900000000',
      reasoning_content:'RV39',tools:[{ arguments:'{"x":"RV39"}' }] }),
    capture(17,'RV39', { tools:[{ arguments:'{"x":"CASE-AB42"}' }] }),
    capture(21,null,{content:'RV67'}),
    { ...capture(25,'CASE-AB42', { content:'RV67 RV25',reasoning_content:'REV66' }), purpose:'summary' },
  ];
  assert.deepEqual(identifierLeads([]), { leads:[],gaps:0,covered:0,limited:false });
  assert.deepEqual(identifierLeads(rows), {
    leads:[
      { id:'RV39',seq:9,purpose:'answer',field:'content',gaps:0 },
      { id:'CASE-AB42',seq:17,purpose:'answer',field:'arguments',gaps:0 },
      { id:'REV66',seq:25,purpose:'summary',field:'reasoning',gaps:1 },
    ],gaps:1,covered:3,limited:false,
  });
  assert.deepEqual(identifierLeads(rows.slice(0,1)).leads, identifierLeads(rows).leads.slice(0,1));
  const many = Array.from({ length:8200 }, (_,i) => 'REF'+i).join(' ');
  const limited = identifierLeads([capture(1,'x',{content:many})]);
  assert(limited.limited);
  assert.equal(limited.leads.length,64);
  const capped = identifierLeads([capture(1,many,{content:'REF8198'})]);
  assert(capped.limited);
  assert.deepEqual(capped.leads,[]);
});

test('historical reasoning follows exact earlier returns, separates system changes and breaks uncertain links', () => {
  const old = 'code ORBIT-A75 in a longer returned field';
  function row(seq, leading, thought, prior, extra = [], partial = false) {
    const messages = [{ role:'system', content:leading }, ...(prior ? [{ role:'assistant', reasoning_content:prior }] : []), ...extra];
    const body = JSON.stringify({ messages });
    return { seq, purpose:'answer', partial, saved:{ state:'ended', reasoning_content:thought, inputs:[
      { seq:seq-1, source:'forwarded', body },
    ] } };
  }
  const one = row(4, 'use ORBIT-A75', old);
  const two = row(8, 'use EAST-T4', 'new', old);
  const three = row(10, 'use EAST-T4', 'later', old, [{ role:'tool',content:'count ORBIT-A75 too' }]);
  const result = historicalReasoning([one,two,three]);
  assert.deepEqual(result, { covered:3,gaps:0,limited:false,groups:[{ id:'ORBIT-A75',steps:[
    { seq:8,input:7,boundary:'forwarded',origin:4,message:2,previousInstruction:4,only:true },
    { seq:10,input:9,boundary:'forwarded',origin:4,message:2,previousInstruction:4,only:false },
  ] }] });
  assert.ok(!JSON.stringify(result).includes('longer returned field'));
  assert.deepEqual(historicalReasoning([one]).groups,[]);
  assert.deepEqual(historicalReasoning([two]).groups,[]);
  assert.equal(historicalReasoning([two], 'ORBIT-A75').groups[0].steps[0].origin, null);
  assert.deepEqual(historicalReasoning([one,row(6,'ORBIT-A75','',old)]).groups,[]);
  assert.deepEqual(historicalReasoning([one,row(7,'use X','',old.replace('75','74'))]).groups,[]);
  assert.equal(historicalReasoning([{...one,partial:true},two]).groups[0].steps[0].origin,null);
  assert.equal(historicalReasoning([one,row(6,'still ORBIT-A75',old),two]).groups[0].steps[0].origin,null);
  assert.equal(historicalReasoning([one,row(8,'','',old+'!')],'ORBIT').groups[0].steps[0].origin,null);
  assert.equal(historicalReasoning([one,row(8,'x','',old),{...row(12,'x','',old),purpose:'summary'}]).covered,2);
  const overlap = structuredClone(two);
  overlap.saved.inputs[0].seq = one.seq;
  assert.equal(historicalReasoning([one,overlap]).groups[0].steps[0].origin,null);
  const gap = structuredClone(two);
  gap.saved.inputs.push({ skipped:'size' });
  assert.deepEqual(historicalReasoning([one,gap]),{covered:1,gaps:1,limited:false,groups:[]});
  assert.throws(() => historicalReasoning([two,one]),/UNORDERED_ATTEMPTS/);
  assert.throws(() => historicalReasoning([],''),/INVALID_LITERAL/);
});

test('unsupported input, inline images and excessive size are explicit gaps, not silent substitutions', async t => {
  const h = harness(t, true);
  const request = { ...base, messages: [{ role: 'user', content: 'PHOTO', contentBlocks: [
    { type: 'image', mimeType: 'image/png', data: 'AAAB' },
  ] }] };
  await h.send(done, {}, undefined, request);
  const frame = localFrame(h.export(), h.directory);
  const saved = Object.values(frame.local)[0];
  assert.equal(saved.inputs[0].skipped, 'nontext');
  assert.ok(!JSON.stringify(saved).includes('PHOTO'));
  assert.equal(saved.content, 'visible');
  for (const invalid of [null, {}, '{', '[]', JSON.stringify({ ...JSON.parse(h.wire[0]), headers: { secret } })]) {
    assert.deepEqual(localInput(invalid), { skipped: 'format' });
  }
  const ordinary = { ...JSON.parse(h.wire[0]), messages: [{ role: 'user', content: 'hello' }] };
  for (const extra of [
    { stream_options: { include_usage: true, headers: { secret } } },
    { thinking: { type: 'enabled', authorization: secret } },
    { tools: [{ type: 'function', function: { name: 'read', headers: { secret } } }] },
    { messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function',
      function: { name: 'read', arguments: '{}', cookie: secret } }] }] },
  ]) assert.deepEqual(localInput(JSON.stringify({ ...ordinary, ...extra })), { skipped: 'format' });
  assert.deepEqual(localInput(h.wire[0], 10), { skipped: 'size' });
  assert.deepEqual(localInput('a'.repeat(2 * 1024 * 1024 + 1)), { skipped: 'size' });
  assert.deepEqual(h.errors, []);
});

test('capture loss is observable without changing the call result', async t => {
  const h = harness(t);
  rmSync(h.directory, { recursive: true });
  assert.ok((await h.send(done)).includes('turn'));
  assert.deepEqual(h.errors, ['open']);
  assert.equal(h.export().events.filter(v => v.kind === 'provider.finished').length, 1);
});
