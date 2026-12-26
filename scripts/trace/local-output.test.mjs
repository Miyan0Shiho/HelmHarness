import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createDeepSeekProvider, observeModel } from '../../packages/runtime/dist/index.js';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';
import { localOutputs, readLocalOutput } from './local-output.mjs';
import { localMatches } from './local-search.mjs';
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
function harness(t, includeInputs = false) {
  const root = mkdtempSync(join(tmpdir(), 'hh-local-output-'));
  const store = new TraceStore(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  assert.ok(store.port);
  const sessionId = randomUUID();
  const directory = join(root, 'private');
  const errors = [];
  const wire = [];
  const attach = localOutputs({ directory, sessionId, includeInputs, expiresAt: Date.now() + 60_000, onError: v => errors.push(v) });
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
