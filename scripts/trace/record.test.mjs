import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createDeepSeekProvider } from '../../packages/runtime/dist/index.js';
import { createApplication } from '../../apps/server/src/application.ts';
import { recording, parseRecording } from './record.mjs';

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'hh-record-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}
function unpack(path) {
  const packet = readFileSync(path, 'utf8').match(/id="packet"[^>]*>([^<]+)/)[1];
  return JSON.parse(Buffer.from(packet, 'base64'));
}

test('the private launcher requires an exact session and a bounded window outside the static directory', t => {
  for (const args of [[], ['--session', '*'], ['--session', 'a/b'], ['--session', 'a', '--session', 'b'],
    ['--session', 's', '--minutes', '0'], ['--session', 's', '--minutes', '241'],
    ['--session', 's', '--include-inputs', '--include-inputs']]) {
    assert.throws(() => parseRecording(args));
  }
  const root = sandbox(t);
  mkdirSync(join(root, 'dist'));
  const parsed = parseRecording(['--session', 'work-01', '--minutes', '30', '--include-inputs', '--port', '0']);
  assert.deepEqual(parsed.argv, ['--port', '0']);
  assert.throws(() => parsed.recorder.open(join(root, 'dist', 'store'), root), /PUBLIC_DIRECTORY/);
});

test('the real Web host records only future attempts in one session and keeps its HTTP trace redacted', async t => {
  const root = sandbox(t), dataDir = join(root, 'data'), workspace = join(root, 'ws');
  mkdirSync(workspace);
  const sessionId = randomUUID(), other = randomUUID(), logs = [];
  const authToken = 'test-only-token';
  let marker = 'PRIOR_TO_OPT_IN';
  const adapter = createDeepSeekProvider({
    apiKey: 'local-fixture-key', baseURL: 'https://example.invalid', maxRetries: 0,
    fetch: async () => {
      const rows = [
        { choices: [{ index: 0, delta: { reasoning_content: marker } }] },
        { choices: [{ index: 0, delta: { content: 'complete' }, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 40, completion_tokens: 7, total_tokens: 47,
          completion_tokens_details: { reasoning_tokens: 4 } } },
      ];
      return new Response(rows.map(r => 'data: ' + JSON.stringify(r) + '\n\n').join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const options = { dataDir, workspace, webRoot: root, authToken, environment: {}, providerFactory: () => adapter,
    instructions: { userInstructionFiles: [], userSkillDirectories: [] } };
  const send = async (service, id) => {
    await service.submit({ sessionId: id, text: 'exercise', requestId: randomUUID() });
    for (let i = 0; i < 500; i++) {
      if ((await service.getSession({ sessionId: id })).activity.kind === 'idle') return;
      await delay(10);
    }
    assert.fail('timeout');
  };
  const first = await createApplication(options);
  try {
    await first.service.createSession({ sessionId, title: 'chosen' });
    await first.service.createSession({ sessionId: other, title: 'sibling' });
    await send(first.service, sessionId);
  } finally { await first.close(); }

  const host = recording({ sessionId, log: msg => logs.push(msg) });
  const app = await createApplication({ ...options, localRecording: host.open(dataDir, root) });
  const stop = host.watch(app.service);
  try {
    marker = 'SIBLING_SOURCE';
    await send(app.service, other);
    assert.equal(existsSync(host.output), false);
    for (const [i, value] of ['ACTIVE_ONE', 'ACTIVE_TWO'].entries()) {
      marker = value;
      await send(app.service, sessionId);
      for (let n = 0; n < 250; n++) {
        if (existsSync(host.output) && Object.keys(unpack(host.output).local).length === i + 1) break;
        await delay(10);
      }
      assert.ok(existsSync(host.output), logs.join('\n'));
      assert.equal(Object.values(unpack(host.output).local).at(-1).reasoning_content, marker);
    }
    assert.deepEqual(Object.values(unpack(host.output).local).map(r => r.reasoning_content), ['ACTIVE_ONE', 'ACTIVE_TWO']);
    assert.ok(Object.values(unpack(host.output).local).every(r => r.inputs === undefined));
    const all = JSON.stringify(unpack(host.output));
    for (const s of [authToken, 'local-fixture-key', 'SIBLING_SOURCE', 'PRIOR_TO_OPT_IN']) assert.ok(!all.includes(s));
    assert.equal(readdirSync(dirname(host.output)).length, 3);
    const response = await app.app.inject({ method: 'GET', url: '/api/sessions/' + sessionId + '/trace/export',
      headers: { host: '127.0.0.1:4317', authorization: 'Bearer ' + authToken } });
    assert.equal(response.statusCode, 200);
    assert.doesNotMatch(response.body, /ACTIVE_ONE|ACTIVE_TWO|SIBLING_SOURCE|PRIOR_TO_OPT_IN/);
    assert.doesNotMatch(logs.join(' '), /ACTIVE_|SIBLING|PRIOR_TO/);
  } finally { await stop(); await app.close(); }

  // New SDK payloads can carry older messages. Input capture is a second explicit grant.
  const second = recording({ sessionId, includeInputs: true, log: msg => logs.push(msg) });
  const app2 = await createApplication({ ...options, localRecording: second.open(dataDir, root) });
  const finish = second.watch(app2.service);
  try {
    marker = 'ACTIVE_THREE';
    await send(app2.service, sessionId);
    await finish();
    const saved = Object.values(unpack(second.output).local);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].reasoning_content, marker);
    assert.ok(saved[0].inputs[0].body.includes('exercise'));
    assert.equal(saved[0].inputs[0].source, 'sdk');
    for (const s of [authToken, 'local-fixture-key', 'SIBLING_SOURCE']) {
      assert.ok(!JSON.stringify(saved).includes(s));
    }
    const trace = await app2.service.exportTrace({ sessionId });
    assert.doesNotMatch(JSON.stringify(trace), /ACTIVE_ONE|ACTIVE_TWO|SIBLING_SOURCE|PRIOR_TO_OPT_IN|ACTIVE_THREE/);
    assert.ok(logs.some(s => s.includes('历史内容')));
  } finally { await app2.close(); }
});
