import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { observeModel } from '../../packages/runtime/dist/index.js';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';
import { collectTraceArchive } from '../../apps/web/src/lib/trace-archive.ts';
import { asLines, sha } from './format.mjs';
import { recording } from './record.mjs';
import { localFrame } from './local-view.mjs';
import { rebuildRecording } from './local-rebuild.mjs';
import { diagnose } from './diagnose.mjs';

function packet(path) {
  const text = readFileSync(path, 'utf8');
  return JSON.parse(Buffer.from(text.match(/id="packet"[^>]*>([^<]+)/)[1], 'base64'));
}

async function fixture(t, includeInputs = false) {
  const root = mkdtempSync(join(tmpdir(), 'hh-private-book-'));
  const store = new TraceStore(root);
  const sessionId = randomUUID(), logs = [], ranges = [];
  const host = recording({ sessionId, minutes: 1, includeInputs, log: s => logs.push(s) });
  const { wrap, beforeTraceClose } = host.open(root, root);
  const directory = dirname(host.output);
  const stop = host.watch({
    getTrace: query => store.overview(query, 0),
    subscribe: () => () => {}, // No run-status event. The page must appear while the run is still active.
    exportTrace(query) {
      assert.equal(query.sessionId, sessionId);
      assert.ok(Number.isSafeInteger(query.after));
      ranges.push(query);
      return store.export(query, 0);
    },
  });
  t.after(async () => { await stop(); store.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  await delay(0);
  const send = async (lead, { mid = '', tail = 'reply', change, turn = {}, capture = true } = {}) => {
    const request = { model: 'deepseek-flash', instructions: 'fixture', messages: [{ role: 'user', content: 'start' }], tools: [] };
    const adapter = {
      id: 'deepseek-chat-completions',
      async *stream(_request, { observer }) {
        observer.dispatch(JSON.stringify({
          model: request.model, stream: true, max_tokens: 200, reasoning_effort: 'high', thinking: { type: 'enabled' },
          messages: [{ role: 'user', content: 'INPUT-PRIVATE' }],
        }), 'offline_replay');
        yield { type: 'reasoning', delta: lead };
        change?.();
        if (mid) yield { type: 'reasoning', delta: mid };
        yield { type: 'content', delta: tail };
        yield { type: 'turn', message: { role: 'assistant', content: tail, reasoning: lead + mid, toolCalls: [], finishReason: 'stop' } };
      },
    };
    const scope = { sessionId, purpose: 'answer', modelCallId: randomUUID(), ...turn };
    let final;
    for await (const e of observeModel(store.port, scope, capture ? wrap(adapter) : adapter, request,
      new AbortController().signal)) final = e;
    assert.equal(final?.message.content, tail);
  };
  const trace = query => store.export({ sessionId, ...query }, 0);
  const save = (data, name = 'trace.json') => {
    const path = join(root, name);
    writeFileSync(path, name.endsWith('.jsonl') ? asLines(data) : JSON.stringify(data));
    return path;
  };
  return { directory, host, stop, root, store, sessionId, send, trace, save, ranges, logs, beforeTraceClose };
}

test('publishes before run termination, keeps good siblings and reports missing or corrupt private attempts', async t => {
  const h = await fixture(t, true);
  await h.send('NEVER-CAPTURE', { capture: false });
  await h.send('NEVER-CAPTURE', { turn: { sessionId: randomUUID() } });
  await h.send('NEVER-CAPTURE', { turn: { purpose: 'memory' } });
  await h.send('LOCAL-FIRST');
  for (let i = 0; i < 250 && !existsSync(h.host.output); i++) await delay(10);
  assert.ok(existsSync(h.host.output), h.logs.join('\n'));
  assert.equal(Object.values(packet(h.host.output).local)[0].reasoning_content, 'LOCAL-FIRST');
  await h.send('LOCAL-MISSING');
  await h.send('LOCAL-ALTERED');
  await h.send('LOCAL-LAST', { turn: { purpose: 'summary' } });
  const trace = h.trace();
  const files = trace.events.filter(e => e.kind === 'provider.finished').slice(-4)
    .map(e => join(h.directory, e.attemptId + '.jsonl'));
  unlinkSync(files[1]);
  writeFileSync(files[2], readFileSync(files[2], 'utf8').replace('LOCAL-ALTERED', 'LOCAL-CHANGED'));
  assert.throws(() => localFrame(trace, h.directory));
  await h.stop();
  const input = h.save(trace, 'export.jsonl');
  const recovered = await rebuildRecording(input, h.directory, { includePartial: true });
  assert.equal(recovered.gaps, 2);
  assert.equal(recovered.prefixes, 0);
  assert.notEqual(recovered.output, h.host.output);
  for (const path of [h.host.output, recovered.output]) {
    const frame = packet(path);
    assert.deepEqual(Object.values(frame.local).map(v => v.reasoning_content), ['LOCAL-FIRST', 'LOCAL-LAST']);
    assert.deepEqual(frame.recording.records.map(v => v.status), ['attached', 'missing', 'invalid', 'attached']);
    assert.ok(Object.values(frame.local).every(v => v.inputs[0].body.includes('INPUT-PRIVATE')));
    assert.doesNotMatch(JSON.stringify(frame), /NEVER-CAPTURE|LOCAL-(ALTERED|CHANGED|MISSING)/);
    assert.doesNotMatch(JSON.stringify(diagnose(frame.data, frame.through)), /LOCAL-|INPUT-PRIVATE/);
  }
  assert.doesNotMatch(JSON.stringify([trace, h.logs]), /LOCAL-|INPUT-PRIVATE|NEVER-CAPTURE/);
  assert.doesNotMatch(readFileSync(join(h.directory, 'recording.meta'), 'utf8'), /LOCAL-|INPUT-PRIVATE/);
});

test('explicit prefix recovery stops at the last provable progress row even with a longer file and torn UTF-8', async t => {
  const h = await fixture(t, true);
  await h.send('EARLY-🌿', { mid: 'LATER-REASONING', tail: 'LATER-CONTENT' });
  await h.stop();
  const first = h.trace().events.find(e => e.kind === 'provider.progress');
  const data = h.trace({ through: first.traceSeq });
  const input = h.save(data);
  const ordinary = await rebuildRecording(input, h.directory);
  assert.equal(ordinary.attached, 0);
  assert.equal(ordinary.prefixes, 0);
  assert.doesNotMatch(JSON.stringify(packet(ordinary.output)), /EARLY-|LATER-|INPUT-PRIVATE/);
  const file = join(h.directory, first.attemptId + '.jsonl');
  const bytes = readFileSync(file, 'utf8');
  for (const version of [bytes, Buffer.concat([Buffer.from(bytes.split('\n').slice(0, 3).join('\n') + '\n'), Buffer.from([0xe2, 0x82])])]) {
    writeFileSync(file, version);
    const result = await rebuildRecording(input, h.directory, { includePartial: true });
    assert.equal(result.prefixes, 1);
    const frame = packet(result.output);
    assert.equal(frame.prefixes[first.traceSeq].reasoning_content, 'EARLY-🌿');
    assert.doesNotMatch(JSON.stringify(frame), /LATER-|INPUT-PRIVATE/);
    assert.equal(Object.keys(frame.local).length, 0);
    assert.doesNotMatch(JSON.stringify(diagnose(frame.data, frame.through)), /EARLY-|LATER-|INPUT-PRIVATE/);
  }
  writeFileSync(file, bytes.replace('EARLY-', 'WRONG-'));
  const bad = await rebuildRecording(input, h.directory, { includePartial: true });
  assert.equal(bad.prefixes, 0);
  assert.throws(() => localFrame(h.trace(), h.directory));
});

test('a shutdown without an observable terminal stays pending and the final reader does not reveal later attempts', async t => {
  const h = await fixture(t, true);
  await h.send('ONLY-WITHIN-WINDOW');
  const through = h.trace().events.find(e => e.kind === 'provider.progress').traceSeq;
  await h.stop('shutdown');
  await h.send('AFTER-SHUTDOWN');
  await h.beforeTraceClose(range => h.trace({ ...range, through }), new AbortController().signal);
  const data = packet(h.host.output);
  assert.equal(data.through, through);
  assert.deepEqual(data.recording.records.map(r => r.status), ['pending']);
  assert.deepEqual(data.local, {});
  assert.deepEqual(data.prefixes, {});
  assert.ok(h.logs.some(s => s.includes('未核对到收口 1 次')));
  assert.ok(h.logs.some(s => s.endsWith('--include-partial')));
  assert.equal(readdirSync(h.directory).filter(n => n.endsWith('.jsonl')).length, 1);
  assert.doesNotMatch(JSON.stringify([data, h.logs]), /ONLY-WITHIN-WINDOW|AFTER-SHUTDOWN|INPUT-PRIVATE/);
});

test('a normal shutdown includes completed attempts once and cannot attach later work', async t => {
  const h = await fixture(t, true);
  await h.send('FIRST-SEALED');
  await h.stop('shutdown');
  await h.send('OUTSIDE-WINDOW');
  await h.beforeTraceClose(range => h.trace(range), new AbortController().signal);
  const frame = packet(h.host.output);
  assert.deepEqual(Object.values(frame.local).map(saved => saved.reasoning_content), ['FIRST-SEALED']);
  assert.deepEqual([frame.recording.matched, frame.recording.attached], [1,1]);
  assert.ok(h.logs.some(s => s.includes('有效终态 1 次') && s.includes('未核对到收口 0 次')));
  assert.doesNotMatch(JSON.stringify([frame, h.logs]), /OUTSIDE-WINDOW/);
});

test('an aborted last read cannot replace a page or be reused after its deadline', async t => {
  const h = await fixture(t);
  await h.send('ONLY-RECORDED');
  await h.stop('shutdown');
  const stop = new AbortController();
  await h.beforeTraceClose(range => {
    const result = h.trace(range);
    stop.abort();
    return result;
  }, stop.signal);
  assert.ok(!existsSync(h.host.output));
  assert.ok(h.logs.some(s => s.includes('最后刷新超时')));
  let calls = 0;
  await h.beforeTraceClose(() => { calls++; return h.trace(); }, new AbortController().signal);
  assert.equal(calls, 0);
});

test('a window expiring midstream seals only earlier data and cannot admit a later call', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const h = await fixture(t, true);
  await h.send('BEFORE-EXPIRY', { change: () => { now += 61_000; }, mid: 'TOO-LATE', tail: 'TOO-LATE' });
  await h.send('TOO-LATE');
  await h.stop();
  const input = h.save(h.trace());
  const frame = packet(h.host.output);
  assert.deepEqual(frame.recording.records.map(v => v.status), ['expired']);
  assert.equal(Object.keys(frame.local).length, 0);
  const result = await rebuildRecording(input, h.directory, { includePartial: true });
  assert.equal(result.prefixes, 1);
  assert.equal(Object.values(packet(result.output).prefixes)[0].reasoning_content, 'BEFORE-EXPIRY');
  const files = readdirSync(h.directory).filter(f => f.endsWith('.jsonl'));
  assert.equal(files.length, 1);
  assert.doesNotMatch(readFileSync(join(h.directory, files[0]), 'utf8'), /TOO-LATE/);
  assert.doesNotMatch(JSON.stringify(packet(result.output)), /TOO-LATE|INPUT-PRIVATE/);
  const before = readFileSync(h.host.output);
  let late = 0;
  await h.stop('shutdown');
  await h.beforeTraceClose(() => { late++; return h.trace(); }, new AbortController().signal);
  assert.equal(late, 0);
  assert.deepEqual(readFileSync(h.host.output), before);
});

async function splitArchive(h, data, cut) {
  const blob = await collectTraceArchive(data.overview, async after => {
    if (after) return h.trace({ after, through: data.manifest.through });
    const b = h.trace({ after, through: cut });
    b.manifest.range = { after: 0, target: data.manifest.through, next: cut };
    b.overview.gaps.push('window');
    const body = JSON.stringify({ overview: b.overview, events: b.events, evidence: b.evidence });
    b.manifest.sha256 = sha(body);
    b.manifest.size = Buffer.byteLength(body);
    return b;
  });
  return Buffer.from(await blob.arrayBuffer());
}

test('a valid multi-volume archive retains a dispatch from the previous part and a broken seal never publishes', async t => {
  const h = await fixture(t, true);
  await h.send('PRIVATE-A');
  await h.send('PRIVATE-B');
  await h.stop();
  const data = h.trace(), cut = data.events.filter(e => e.kind === 'transport.dispatched').at(-1).traceSeq;
  const path = join(h.root, 'parts.jsonl.gz');
  const original = await splitArchive(h, data, cut);
  writeFileSync(path, original);
  const result = await rebuildRecording(path, h.directory);
  assert.equal(result.volumes, 2);
  assert.equal(result.attached, 2);
  const first = packet(join(dirname(result.output), 'private-1.html')), second = packet(result.output);
  assert.equal(Object.values(first.local)[0].reasoning_content, 'PRIVATE-A');
  assert.equal(Object.values(second.local)[0].reasoning_content, 'PRIVATE-B');
  assert.equal(Object.values(second.local)[0].inputs[0].seq, cut);
  assert.equal(second.recording.prior.length, 1);
  const before = readdirSync(h.directory);
  const lines = gunzipSync(original).toString().trimEnd().split('\n');
  lines.pop();
  writeFileSync(path, gzipSync(lines.join('\n') + '\n'));
  await assert.rejects(rebuildRecording(path, h.directory), /MISSING_SEAL/);
  const foreign = h.store.export({ sessionId: randomUUID() }, 0);
  await assert.rejects(rebuildRecording(h.save(foreign), h.directory), /SCOPE_MISMATCH/);
  assert.deepEqual(readdirSync(h.directory), before);
});

test('over 32 MiB of captured text stays available once across ordered, bounded volumes', async t => {
  const h = await fixture(t);
  const length = 8 * 1024 * 1024;
  for (const marker of ['A', 'B', 'C', 'D']) await h.send(marker.repeat(length) + '-end');
  await h.stop();
  const cols = ['private-1.html', 'private-2.html', 'private-3.html', 'private.html'];
  const trace = h.trace();
  assert.throws(() => localFrame(trace, h.directory), /LOCAL_OUTPUT_TOO_LARGE/);
  const seqs = [];
  for (const [i, path] of cols.entries()) {
    const frame = packet(join(h.directory, path));
    assert.equal(frame.recording.number, i + 1);
    assert.equal(frame.recording.prior.length, i === 3 ? 3 : 0);
    assert.equal(Object.keys(frame.local).length, 1);
    const [saved] = Object.values(frame.local);
    assert.equal(saved.reasoning_content.length, length + 4);
    assert.equal(saved.reasoning_content[0], 'ABCD'[i]);
    assert.ok(saved.reasoning_content.endsWith('-end'));
    assert.doesNotThrow(() => diagnose(frame.data, frame.through));
    seqs.push(...frame.data.events.map(e => e.traceSeq));
  }
  assert.deepEqual(seqs, trace.events.map(e => e.traceSeq));
  assert.ok(h.logs.some(v => v.includes('4 / 4')));
});

test('a killed process leaves a verified in-flight checkpoint and no invented terminal response', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hh-private-killed-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const sessionId = randomUUID();
  const child = [
    "import { TraceStore } from './apps/server/src/observability/trace-store.ts';",
    "import { observeModel } from './packages/runtime/dist/index.js';",
    "import { recording } from './scripts/trace/record.mjs';",
    "import { randomUUID } from 'node:crypto';",
    "const [root, sessionId] = process.argv.slice(1);",
    "const store = new TraceStore(root), recorder = recording({ sessionId, log(){} });",
    "const { wrap } = recorder.open(root, root);",
    "recorder.watch({getTrace: q => store.overview(q, 0), subscribe: () => () => {}});",
    "await new Promise(resolve => setImmediate(resolve));",
    "const provider = wrap({ id: 'deepseek-chat-completions', async *stream() {",
    "  yield {type:'reasoning', delta:'BEFORE-CRASH'};",
    "  throw Error('unreachable');",
    "} });",
    "const request = { model:'deepseek-flash', instructions:'fixture', messages:[], tools:[] };",
    "const scope = {sessionId, purpose:'answer', modelCallId:randomUUID()};",
    "for await (const _ of observeModel(store.port, scope, provider, request, new AbortController().signal)) process.exit(73);",
  ].join('\n');
  const repo = fileURLToPath(new URL('../..', import.meta.url));
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', child, root, sessionId],
    { cwd: repo, windowsHide: true, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 73, result.stderr);
  const dir = join(root, readdirSync(root).find(n => n.startsWith('private-review-')));
  assert.equal(existsSync(join(dir, 'private.html')), false);
  const reopened = new TraceStore(root);
  const exportFile = join(root, 'after.json');
  try {
    const trace = reopened.export({ sessionId }, 0);
    assert.ok(trace.events.some(e => e.kind === 'provider.progress'));
    assert.ok(!trace.events.some(e => e.kind === 'provider.finished'));
    writeFileSync(exportFile, JSON.stringify(trace));
  } finally { reopened.close(); }
  const cli = spawnSync(process.execPath, ['scripts/trace/local-rebuild.mjs', exportFile, dir, '--include-partial'],
    { cwd: repo, windowsHide: true, encoding: 'utf8', timeout: 30_000 });
  assert.equal(cli.status, 0, cli.stderr);
  assert.doesNotMatch(cli.stdout + cli.stderr + readFileSync(exportFile, 'utf8'), /BEFORE-CRASH/);
  const recovered = JSON.parse(cli.stdout.trim().split('\n').at(-1));
  assert.equal(recovered.attached, 0);
  assert.equal(recovered.prefixes, 1);
  const frame = packet(recovered.output);
  assert.equal(Object.values(frame.prefixes)[0].reasoning_content, 'BEFORE-CRASH');
  assert.deepEqual(frame.local, {});
  assert.equal(frame.recording.records[0].status, 'pending');
});

test('a live session larger than the ordinary export limit uses a fixed cursor and preserves both ends', async t => {
  const h = await fixture(t);
  await h.send('FIRST-WINDOW');
  // Real SQLite compression and page selection. Repeated public placeholders
  // keep this test small on disk while exceeding 72 MiB when exported.
  const refs = Array(13500).fill('h_' + 'a'.repeat(32));
  for (let i = 0; i < 162; i++) h.store.record({ sessionId: h.sessionId }, 'transport.forwarded', () => ({ refs }));
  await h.send('LAST-WINDOW');
  const overview = h.store.overview({ sessionId: h.sessionId }, 0);
  assert.ok(overview.eventBytes > 72 * 1024 ** 2);
  assert.throws(() => h.trace(), RangeError);
  await h.stop();
  assert.ok(h.ranges.length >= 4);
  assert.equal(h.ranges[0].after, 0);
  for (const [i, query] of h.ranges.slice(1).entries()) {
    assert.equal(query.through, overview.through);
    assert.ok(query.after > h.ranges[i].after);
  }
  const last = packet(h.host.output);
  assert.ok(last.recording.omitted > 0);
  assert.equal(Object.values(last.local)[0].reasoning_content, 'LAST-WINDOW');
  assert.equal(last.recording.prior.length, 1);
  const first = packet(join(h.directory, 'private-1.html'));
  assert.equal(Object.values(first.local)[0].reasoning_content, 'FIRST-WINDOW');
  assert.doesNotMatch(JSON.stringify(first.local), /LAST-WINDOW/);
  assert.ok(h.logs.some(v => v.includes('2 / 2')));
});

test('a torn multibyte suffix does not suppress an earlier verified checkpoint when a finish event survives', async t => {
  const h = await fixture(t, true);
  await h.send('EARLY-PROVED', { mid: 'LATE-LOST', tail: 'FINAL-LOST' });
  await h.stop();
  const trace = h.trace(), end = trace.events.find(v => v.kind === 'provider.finished');
  const file = join(h.directory, end.attemptId + '.jsonl');
  const lines = readFileSync(file, 'utf8').split('\n').slice(0, 3);
  writeFileSync(file, Buffer.concat([Buffer.from(lines.join('\n') + '\n'), Buffer.from([0xe2, 0x82])]));
  assert.throws(() => localFrame(trace, h.directory));
  const result = await rebuildRecording(h.save(trace), h.directory, { includePartial: true });
  assert.equal(result.prefixes, 1);
  assert.equal(result.attached, 0);
  const frame = packet(result.output);
  assert.equal(frame.recording.records[0].status, 'unsealed');
  assert.equal(frame.prefixes[end.traceSeq].reasoning_content, 'EARLY-PROVED');
  assert.doesNotMatch(JSON.stringify(frame), /LATE-LOST|FINAL-LOST|INPUT-PRIVATE/);
});

test('recomputed portable hashes never authorize a duplicate end, a changed process, or a disconnected input', async t => {
  const h = await fixture(t, true);
  await h.send('MUST-WITHHOLD');
  await h.send('GOOD-SIBLING');
  await h.stop();
  for (const scenario of ['duplicate', 'process', 'dispatch', 'length']) {
    const data = h.trace();
    const end = data.events.find(v => v.kind === 'provider.finished');
    const wire = data.events.find(v => v.kind === 'transport.dispatched');
    if (scenario === 'duplicate') {
      data.events.push({ ...end, eventId: randomUUID(), traceSeq: ++data.overview.through });
      data.overview.rows++;
      data.manifest.through = data.overview.through;
    } else if (scenario === 'process') end.processInstanceId = randomUUID();
    else if (scenario === 'dispatch') wire.dispatchId = randomUUID();
    else end.fields.opaqueChars++;
    const body = JSON.stringify({ overview: data.overview, events: data.events, evidence: data.evidence });
    data.manifest.sha256 = sha(body);
    data.manifest.size = Buffer.byteLength(body);
    assert.throws(() => localFrame(data, h.directory));
    const result = await rebuildRecording(h.save(data), h.directory, { includePartial: true });
    assert.equal(result.gaps, 1);
    assert.equal(result.prefixes, 0);
    const frame = packet(result.output);
    assert.deepEqual(Object.values(frame.local).map(v => v.reasoning_content), ['GOOD-SIBLING']);
    assert.doesNotMatch(JSON.stringify(frame), /MUST-WITHHOLD/);
  }
});

test('private trailer edits, substituted hardlinks and a corrupt grant fail closed', async t => {
  const h = await fixture(t);
  await h.send('LOCAL-PROTECTED');
  await h.stop();
  const trace = h.trace(), input = h.save(trace);
  const end = trace.events.find(v => v.kind === 'provider.finished');
  const file = join(h.directory, end.attemptId + '.jsonl');
  const bytes = readFileSync(file, 'utf8');
  const blocked = async () => {
    assert.throws(() => localFrame(trace, h.directory));
    const result = await rebuildRecording(input, h.directory, { includePartial: true });
    assert.equal(result.attached + result.prefixes, 0);
    assert.doesNotMatch(JSON.stringify(packet(result.output)), /LOCAL-PROTECTED/);
  };
  writeFileSync(file, bytes.replace('"state":"ended"', '"state":"failed"'));
  await blocked();
  writeFileSync(file, bytes);
  const link = join(h.root, 'foreign.jsonl');
  linkSync(file, link);
  await blocked();
  unlinkSync(link);
  const ledger = join(h.directory, 'recording.meta');
  writeFileSync(ledger, readFileSync(ledger, 'utf8').replace('"inputs":false', '"inputs":true'));
  const before = readdirSync(h.directory);
  await assert.rejects(rebuildRecording(input, h.directory), /INVALID_LOCAL_RECORDING/);
  assert.deepEqual(readdirSync(h.directory), before);
});

// Run explicitly with node scripts/trace/local-rebuild.test.mjs --verify-ui on a host with Chrome.
if (process.argv.includes('--verify-ui')) test('private volumes and partial recovery stay local and obey the visible cursor', async t => {
  const { chromium } = await import('playwright');
  const h = await fixture(t, true);
  const payload = '</script><img src="https://example.invalid/" onerror="alert(1)">';
  await h.send('EARLIER-ONLY');
  await h.send('CROSSING-' + payload);
  await h.send('EARLY-ONLY-' + payload, { mid: 'NEVER-REVEAL' });
  await h.stop();
  const trace = h.trace();
  const cut = trace.events.filter(e => e.kind === 'transport.dispatched')[1].traceSeq;
  const last = trace.events.filter(e => e.kind === 'provider.progress' && e.fields.stage === 'first_opaque').at(-1);
  const path = join(h.root, 'cut.jsonl.gz');
  writeFileSync(path, await splitArchive(h, h.trace({ through: last.traceSeq }), cut));
  const { output } = await rebuildRecording(path, h.directory, { includePartial: true });
  const first = pathToFileURL(join(dirname(output), 'private-1.html')).href;
  const latest = pathToFileURL(output).href;
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const errors = [], blocked = [];
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 912 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 120)); });
    page.on('dialog', async d => { errors.push('unexpected dialog'); await d.dismiss(); });
    await page.route('**/*', route => {
      const req = route.request();
      if (req.isNavigationRequest() && [first, latest].includes(req.url())) return route.continue();
      blocked.push(req.resourceType());
      return route.abort();
    });
    await page.goto(latest);
    await page.locator('#coverage').click();
    assert.match(await page.locator('#coverage').innerText(), /已附原文 1 \/ 2 次.*1 次可核对片段/);
    const titles = page.locator('#recorded > div > details > summary');
    await titles.first().click();
    await page.getByText('CROSSING-' + payload, { exact: true }).waitFor();
    await titles.last().click();
    await page.getByText('EARLY-ONLY-' + payload, { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator('#reader').textContent(), /NEVER-REVEAL|EARLIER-ONLY/);
    assert.equal(await page.locator('img').count(), 0);
    await page.locator('#follow > summary').click();
    await page.locator('#literal').fill('CROSSING-');
    await page.locator('#literal').press('Enter');
    assert.match(await page.locator('#local-count').innerText(), /命中 1 次/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    const download = page.waitForEvent('download');
    await page.locator('#report').click();
    assert.doesNotMatch(readFileSync(await (await download).path(), 'utf8'), /CROSSING-|EARLY-ONLY|INPUT-PRIVATE/);
    await page.locator('#walk').click();
    assert.doesNotMatch(await page.locator('#reader').textContent(), /CROSSING-|EARLY-ONLY|INPUT-PRIVATE/);
    await page.locator('#full').click();
    await page.locator('#volumes summary').click();
    await page.locator('#volumes a').first().click();
    await page.waitForURL(url => url.href.split('#')[0] === first);
    assert.match(await page.locator('#coverage').innerText(), /第 1 页/);
    await page.locator('#coverage').click();
    await page.locator('#volumes a').last().click();
    await page.waitForURL(url => url.href.split('#')[0] === latest);
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, []);
  } finally { await browser.close(); }
});
