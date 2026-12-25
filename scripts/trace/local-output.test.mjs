import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createDeepSeekProvider, observeModel } from '../../packages/runtime/dist/index.js';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';
import { localOutputs, readLocalOutput } from './local-output.mjs';
import { localFrame, writeLocalPage } from './local-view.mjs';
import { page, snapshot } from './view.mjs';
import { diagnose } from './diagnose.mjs';

const secret = 'fixture-credential-DO-NOT-LOG';
const marker = 'LOCAL-ONLY-例🌿</script><script>throw 1</script>';
const base = { model: 'deepseek-flash', instructions: 'test', messages: [{ role: 'user', content: 'start' }], tools: [] };
const usage = { prompt_tokens: 11, completion_tokens: 9, total_tokens: 20, completion_tokens_details: { reasoning_tokens: 4 } };
const delta = (v, finish = null) => ({ choices: [{ index: 0, delta: v, finish_reason: finish }] });
const call = (name, args) => ({ tool_calls: [{ index: 0, id: 't', type: 'function', function: { name, arguments: args } }] });
function harness(t) {
  const root = mkdtempSync(join(tmpdir(), 'hh-local-output-'));
  const store = new TraceStore(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  assert.ok(store.port);
  const sessionId = randomUUID();
  const directory = join(root, 'private');
  const errors = [];
  const attach = localOutputs({ directory, sessionId, expiresAt: Date.now() + 60_000, onError: v => errors.push(v) });
  const send = async (frames, changes = {}, wrapper = attach) => {
    const provider = createDeepSeekProvider({
      apiKey: secret, baseURL: 'https://api.deepseek.com', maxRetries: 0,
      fetch: async () => new Response(frames.map(x => 'data: ' + JSON.stringify(x) + '\n\n').join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } }),
    });
    const received = [];
    for await (const event of observeModel(store.port, { sessionId, purpose: 'answer', modelCallId: randomUUID(), ...changes },
      wrapper(provider), base, new AbortController().signal)) received.push(event.type);
    return received;
  };
  return { root, store, directory, send, sessionId, errors, export: () => store.export({ sessionId }, 0) };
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
  const final = rows[2];
  assert.equal(final.fields.issue, 'missing_arguments');
  assert.equal(final.fields.usageState, 'provisional');
  assert.deepEqual(frame.local[final.traceSeq].tools, [{ name: 'write_file', index: 0, arguments: '' }]);
  assert.equal(frame.local[final.traceSeq].state, 'failed');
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

test('capture loss is observable without changing the call result', async t => {
  const h = harness(t);
  rmSync(h.directory, { recursive: true });
  assert.ok((await h.send(done)).includes('turn'));
  assert.deepEqual(h.errors, ['open']);
  assert.equal(h.export().events.filter(v => v.kind === 'provider.finished').length, 1);
});
