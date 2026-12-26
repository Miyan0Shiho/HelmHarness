import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createDeepSeekProvider } from '../../packages/runtime/dist/index.js';
import { createApplication } from '../../apps/server/src/application.ts';
import { recording, parseRecording } from './record.mjs';
import { rebuildRecording } from './local-rebuild.mjs';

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
  for (const folder of ['dist', 'public']) {
    assert.throws(() => parsed.recorder.open(join(root, folder, 'store'), root), /PUBLIC_DIRECTORY/);
  }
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
    const files = readdirSync(dirname(host.output));
    assert.equal(files.filter(f => f.endsWith('.jsonl')).length, 2);
    assert.ok(files.includes('recording.meta'));
    assert.ok(!files.some(f => f.endsWith('.tmp')));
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

test('a newly created Web session can inspect an ask_user proposal while the application still awaits an answer', async t => {
  const root = sandbox(t), dataDir = join(root, 'data'), workspace = join(root, 'ws');
  mkdirSync(workspace);
  const sessionId = randomUUID(), logs = [];
  let calls = 0;
  const tool = { id: 'fixture-question', type: 'function', index: 0, function: { name: 'ask_user',
    arguments: JSON.stringify({ questions: [{ id: 'decision', question: 'WHICH-PRIVATE-ITEM?', options: [] }] }) } };
  const provider = createDeepSeekProvider({
    apiKey: 'private-fixture-key', baseURL: 'https://example.invalid', maxRetries: 0,
    fetch: async () => {
      const first = ++calls === 1;
      const delta = first ? { tool_calls: [tool] } : { content: 'Acknowledged' };
      const parts = [
        { choices: [{ index: 0, delta: { reasoning_content: first ? 'WAITING-PRIVATE' : 'FINISHED-PRIVATE' } }] },
        { choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] },
        { choices: [], usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 } },
      ];
      return new Response(parts.map(r => 'data: ' + JSON.stringify(r) + '\n\n').join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const host = recording({ sessionId, includeInputs: true, log: m => logs.push(m) });
  const app = await createApplication({ dataDir, workspace, webRoot: root, environment: {}, authToken: 'fixture-token',
    localRecording: host.open(dataDir, root), providerFactory: () => provider,
    instructions: { userInstructionFiles: [], userSkillDirectories: [] } });
  const stop = host.watch(app.service);
  try {
    await app.service.createSession({ sessionId, title: 'new fixture' });
    await app.service.submit({ sessionId, text: 'collect input', requestId: randomUUID() });
    for (let i = 0; i < 500; i++) {
      if (app.service.questions.listPending(sessionId).length && existsSync(host.output)) break;
      await delay(10);
    }
    const [question] = app.service.questions.listPending(sessionId);
    assert.ok(question && existsSync(host.output), logs.join('\n'));
    assert.equal(calls, 1);
    assert.notEqual((await app.service.getSession({ sessionId })).activity.kind, 'idle');
    const waiting = unpack(host.output);
    const [proposal] = Object.values(waiting.local);
    assert.equal(proposal.reasoning_content, 'WAITING-PRIVATE');
    assert.equal(proposal.tools[0].name, 'ask_user');
    assert.equal(proposal.tools[0].id, 'fixture-question');
    assert.match(proposal.tools[0].arguments, /WHICH-PRIVATE-ITEM/);
    assert.equal(proposal.inputs[0].source, 'sdk');
    app.service.questions.resolve(question.questionId,
      { action: 'answer', answers: [{ id: 'decision', selected: [], customText: 'USER-PRIVATE-REPLY' }] });
    for (let i = 0; i < 500; i++) {
      if ((await app.service.getSession({ sessionId })).activity.kind === 'idle') break;
      await delay(10);
    }
    await stop();
    const finished = unpack(host.output);
    assert.equal(calls, 2);
    assert.equal(Object.values(finished.local).at(-1).reasoning_content, 'FINISHED-PRIVATE');
    assert.ok(Object.values(finished.local).at(-1).inputs[0].body.includes('USER-PRIVATE-REPLY'));
    assert.doesNotMatch(JSON.stringify(waiting), /FINISHED-PRIVATE|USER-PRIVATE-REPLY/);
    assert.doesNotMatch(JSON.stringify([finished.data, logs]), /WAITING-PRIVATE|FINISHED-PRIVATE|WHICH-PRIVATE|USER-PRIVATE|fixture-key|fixture-token/);
  } finally {
    await stop();
    await app.close();
  }
});

test('host shutdown seals the stream first, then reports cancellation and offers explicit prefix recovery', { timeout: 20_000 }, async t => {
  const root = sandbox(t), dataDir = join(root, "fixture's data"), workspace = join(root, 'ws');
  mkdirSync(workspace);
  const sessionId = randomUUID(), logs = [];
  let calls = 0, release;
  const adapter = createDeepSeekProvider({
    apiKey: 'fixture-key', baseURL: 'https://example.invalid', maxRetries: 0,
    fetch: async (_url, init) => {
      calls++;
      const encode = delta => new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n');
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encode({ reasoning_content: 'SYNTHETIC-FIRST' }));
          release = () => controller.close();
          init.signal.addEventListener('abort', () => controller.error(new Error('fixture cancelled')), { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const options = { dataDir, workspace, webRoot: root, authToken: 'fixture', environment: {}, providerFactory: () => adapter,
    instructions: { userInstructionFiles: [], userSkillDirectories: [] } };
  const host = recording({ sessionId, includeInputs: true, log: s => logs.push(s) });
  const app = await createApplication({ ...options, localRecording: host.open(dataDir, root) });
  const stop = host.watch(app.service);
  try {
    await app.service.createSession({ sessionId, title: 'fixture' });
    await app.service.submit({ sessionId, text: 'SYNTHETIC-USER', requestId: randomUUID() });
    for (let n = 0; n < 250; n++) {
      if ((await app.service.exportTrace({ sessionId })).events.some(e => e.kind === 'provider.progress')) break;
      await delay(10);
    }
    const events = (await app.service.exportTrace({ sessionId })).events;
    assert.ok(events.some(e => e.kind === 'provider.progress'));
    assert.ok(!events.some(e => e.kind === 'provider.finished'));
  } finally {
    // This is the same order as the CLI's SIGINT/SIGTERM handler.
    await stop('shutdown');
    try { await app.close(); }
    finally { try { release?.(); } catch { /* normal cancellation already closed the stream */ } }
  }
  assert.equal(calls, 1);
  const frame = unpack(host.output), [record] = frame.recording.records;
  const end = frame.data.events.find(e => e.kind === 'provider.finished');
  assert.equal(end?.fields.issue, 'cancelled');
  assert.equal(end?.fields.validTerminal, false);
  assert.equal(record.seq, end.traceSeq);
  assert.equal(record.status, 'closed');
  assert.deepEqual(frame.local, {});
  assert.deepEqual(frame.prefixes, {});
  assert.ok(logs.some(s => s.includes('有效终态 0 次') && s.includes('未核对到收口 0 次')));
  assert.doesNotMatch(JSON.stringify([frame,logs]), /SYNTHETIC-FIRST|SYNTHETIC-USER/);

  const reopened = await createApplication(options);
  const directory = dirname(host.output), file = join(directory, 'trace.json');
  try {
    const trace = await reopened.service.exportTrace({ sessionId });
    assert.equal(frame.through, trace.manifest.through);
    assert.ok(!trace.overview.gaps.includes('interrupted'));
    writeFileSync(file, JSON.stringify(trace));
  } finally { await reopened.close(); }
  const quote = s => "'" + s.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''") + "'";
  const expected = 'node scripts/trace/local-rebuild.mjs ' + quote(file) + ' ' + quote(directory);
  assert.ok(logs.includes(expected) && logs.includes(expected + ' --include-partial'));
  const cli = spawnSync(process.execPath, ['scripts/trace/local-rebuild.mjs', file, directory], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), windowsHide: true, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(cli.status, 0);
  assert.match(cli.stdout, /--include-partial/);
  const normal = JSON.parse(cli.stdout.trim().split('\n').at(-1));
  assert.deepEqual([normal.attached, normal.prefixes, normal.gaps], [0,0,1]);
  const partial = await rebuildRecording(file, directory, { includePartial: true });
  assert.deepEqual([partial.attached, partial.prefixes, partial.gaps], [0,1,1]);
  const [verified] = Object.values(unpack(partial.output).prefixes);
  assert.equal(verified.reasoning_content, 'SYNTHETIC-FIRST');
  assert.equal(verified.inputs, undefined);
  assert.doesNotMatch(cli.stdout + cli.stderr + JSON.stringify(unpack(normal.output)), /SYNTHETIC-FIRST|SYNTHETIC-USER/);
});

test('a throwing or stalled private finalizer cannot hold the service open or keep a live reader', { timeout: 15_000 }, async t => {
  for (const mode of ['throw','stall']) {
    const root = sandbox(t), workspace = join(root, 'ws'), dataDir = join(root, 'data');
    mkdirSync(workspace);
    const sessionId = randomUUID(), other = randomUUID();
    const options = { dataDir, workspace, webRoot: root, environment: {}, authToken: 'fixture',
      instructions: { userInstructionFiles: [], userSkillDirectories: [] } };
    let probe, reader, signal;
    const app = await createApplication({ ...options, localRecording: { sessionId, wrap: p => p,
      async beforeTraceClose(read, scope) {
        reader = read;
        signal = scope;
        probe = await read({ after: 0 });
        if (mode === 'throw') throw Error('synthetic write failure');
        await new Promise(() => {});
      },
    } });
    let chosen, sibling;
    try {
      await app.service.createSession({ sessionId, title: 'chosen' });
      await app.service.createSession({ sessionId: other, title: 'sibling' });
      chosen = await app.service.getTrace({ sessionId });
      sibling = await app.service.getTrace({ sessionId: other });
    } finally { await app.close(); }
    assert.equal(probe.overview.traceId, chosen.traceId);
    assert.notEqual(probe.overview.traceId, sibling.traceId);
    assert.ok(signal.aborted);
    await assert.rejects(reader({ after: 0 }), { name: 'AbortError' });
    const reopened = await createApplication(options);
    try {
      for (const id of [sessionId, other]) {
        assert.ok(!(await reopened.service.getTrace({ sessionId: id })).gaps.includes('interrupted'));
      }
    } finally { await reopened.close(); }
  }
});
