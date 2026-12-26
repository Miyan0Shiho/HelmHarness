import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import Database from 'better-sqlite3';
import type { TraceFields } from '@helmharness/contracts';
import { observeModel, type DiagnosticPort, type Provider } from '@helmharness/runtime';
import { enforceCapacity, openTraceDatabase, prepareWrites } from '../src/observability/trace-database.ts';
import { checkFields } from '../src/observability/trace-policy.ts';
import { TraceStore } from '../src/observability/trace-store.ts';

const dirs: string[] = [];
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'helm-trace-'));
  dirs.push(root);
  return root;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
const s = { sessionId: 'EXAMPLE-PERSONAL-SESSION' };
const other = { sessionId: 's2' };
const run = { ...s, runId: 'run_' + randomUUID() };
const secret = 'sk-' + 'dummy'.repeat(8);
const privatePath = 'C:\\Users\\example\\local.txt';
function start(store: TraceStore) { store.record(s, 'session.opened', e => ({ id: e.ref(s.sessionId) })); }

test('metadata is per session and private on disk, including sensitive low entropy inputs and errors', () => {
  const dir = sandbox();
  const store = new TraceStore(dir);
  try {
    start(store);
    store.record(other, 'session.opened', e => ({ id: e.ref(s.sessionId) }));
    store.record(run, 'tool.returned', e => ({
      result: e.text('result', secret), path: e.text('path', privatePath),
      input: e.text('arguments', JSON.stringify({ sub: { password: secret } })),
      tool: e.tool('private_extension_data'), call: e.ref('private_call_id'),
    }));
    store.record(s, 'tool.returned', () => ({ error: 'PRIVATE' + ' MESSAGE' }));
    store.record(s, 'tool.returned', () => ({ headers: { authorization: secret } }));
    const first = store.export(s, 0);
    const second = store.export(other, 0);
    assert.notEqual(first.events[0]?.fields['id'], second.events[0]?.fields['id']);
    assert.equal(first.evidence.length, 0);
    assert.equal(first.overview.dropped, 2);
    const gaps = first.events.filter(r => r.kind === 'capture.gap');
    assert.equal(gaps.length, 2);
    assert.ok(gaps.every(r => r.fields['lostKind'] === 'tool.returned' && r.fields['stage'] === 'policy'));
    assert.ok(first.overview.gaps.includes('dropped'));
    assert.equal(first.overview.coverage, 'partial');
    for (const sample of [JSON.stringify(first), ...readdirSync(dir).map(p => readFileSync(join(dir, p)).toString())]) {
      for (const forbidden of [secret, privatePath, s.sessionId, 'private_extension_data', 'private_call_id', 'PRIVATE MESSAGE']) {
        assert.ok(!sample.includes(forbidden), 'private value in trace');
      }
    }
  } finally { store.close(); }
  const reopened = new TraceStore(dir);
  try { assert.equal(reopened.overview(s, 0).dropped, 2); } finally { reopened.close(); }
});

test('descriptor literals never authorize an adjacent key, an arbitrary string or an invalid reference', () => {
  const version = 'h_' + 'a'.repeat(32), catalog = 'h_' + 'b'.repeat(32), detail = 'h_' + 'c'.repeat(32);
  const seen = new Set<string>();
  checkFields({
    calls: [{ tool: 'read_file', arguments: { version, catalog, detail, state: 'reviewed' } }],
    content: { version, chars: 0, bytes: 0, state: 'not_captured' },
    ['x'.repeat(64)]: 'a_'.repeat(70),
  }, seen);
  assert.deepEqual([...seen], [catalog, detail]);

  for (const name of ['headers', 'COOKIE', '__proto__', 'tool.', 'x'.repeat(65)]) {
    assert.throws(() => checkFields({ [name]: 'read_file' }, new Set()), /Unsafe trace key/);
  }
  for (const value of ['browser_cookies', 'not_captured_secret', 'read_file/private_key', 'a_'.repeat(70) + 'z']) {
    assert.throws(() => checkFields({ content: value }, new Set()), /Unsafe diagnostic value/);
  }
  assert.throws(() => checkFields({ version, state: 'positions', detail: 'reviewed' }, new Set()),
    /Invalid diagnostic reference/);
  assert.throws(() => checkFields({ state: 'not_captured' }, new Set(), 16), /Trace depth exceeded/);
});

test('built-in browser tool names do not erase requests, unsafe values leave a scoped diagnostic gap', () => {
  const store = new TraceStore(sandbox());
  const scope = { ...run, attemptId: randomUUID(), purpose: 'answer' as const };
  try {
    start(store);
    store.record(scope, 'model.requested', e => ({ tools: [{ tool: e.tool('browser_cookies') }] }));
    store.record(scope, 'provider.attempted', () => ({}));
    store.record(scope, 'transport.dispatched', () => ({ tool: 'browser_cookies_PRIVATE' }));
    store.record(scope, 'provider.finished', () => { throw new Error(secret); });
    const { overview, events } = store.export(s, 0);
    assert.equal(overview.dropped, 2);
    assert.equal(overview.overall.modelCalls, 1);
    assert.equal(overview.overall.dispatches, 1);
    assert.equal(overview.overall.pending, 1);
    assert.equal(overview.overall.settled, 0);
    assert.equal(events.at(-1)?.fields['stage'], 'encode');
    assert.equal(events.at(-2)?.fields['stage'], 'policy');
    assert.equal(events.at(-2)?.attemptId, scope.attemptId);
    assert.equal(JSON.stringify(events).includes(secret), false);
    assert.equal(JSON.stringify(events).includes('PRIVATE'), false);
  } finally { store.close(); }
});

test('an exact text grant for success cannot publish a tool failure or a combined summary prompt', async () => {
  const content = 'TEST_42 same input';
  const prompt = 'TOOL RESULT (error):\n' + content;
  const policy = { ...s, expiresAt: 20_000, publicText: [content, prompt],
    markers: [{ label: 'TEST_42', literal: 'TEST_42' }] };
  const provider: Provider = { id: 'local', async *stream() {
    yield { type: 'turn', message: {
      role: 'assistant', content: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop',
    }, usage: { promptTokens: 4, completionTokens: 1, totalTokens: 5 } };
  } };
  for (const review of [undefined, policy]) {
    const store = new TraceStore(sandbox(), { now: () => 10_000, ...(review ? { review } : {}) });
    try {
      start(store);
      const query = async (purpose: 'summary' | 'answer', isError: boolean) => {
        const scope = { ...run, purpose, modelCallId: randomUUID() };
        const message = purpose === 'summary' ? { role: 'user' as const, content: prompt }
          : { role: 'tool' as const, content, toolCallId: 't', isError };
        const req = { model: 'deepseek-flash', instructions: '', tools: [], messages: [message] };
        for await (const _ of observeModel(store, scope, provider, req, new AbortController().signal)) { /* drain */ }
        const out = store.export(s, 0);
        const row = out.events.findLast(e => e.kind === 'model.requested');
        assert.equal(row?.modelCallId, scope.modelCallId);
        const body = (row.fields['messages'] as readonly TraceFields[])[0]!['content'] as TraceFields;
        return { out, body };
      };
      const error = await query('answer', true);
      assert.equal(error.body['state'], 'not_captured');
      assert.equal(error.body['detail'], undefined);
      const mixed = await query('summary', false);
      assert.equal(mixed.body['state'], review ? 'positions' : 'not_captured');
      assert.equal(JSON.stringify(mixed.out).includes(content), false);
      assert.equal(mixed.out.evidence.some(x => x.publicText), false);
      const success = await query('answer', false);
      assert.equal(success.out.overview.dropped, 0);
      assert.equal(success.body['version'], error.body['version']);
      assert.equal(success.body['state'], review ? 'reviewed' : 'not_captured');
      assert.deepEqual(success.out.evidence.flatMap(x => x.publicText ?? []), review ? [content] : []);
      const repeated = await query('answer', true);
      assert.deepEqual(repeated.body, error.body);
    } finally { store.close(); }
  }
});

test('review requires predeclared literals, task scope and a live lease, with independent expiry and erasure', () => {
  let now = 10_000;
  const dir = sandbox();
  const store = new TraceStore(dir, { now: () => now, review: {
    ...s, expiresAt: 100_000, markers: [
      { label: 'REF_006', literal: 'REF_006' }, { label: 'BAD', literal: secret },
    ], publicText: ['public facts', privatePath, secret, 'private memory'],
  } });
  try {
    start(store);
    for (const session of [s, other]) {
      store.record(session, 'context.sources', e => ({
        input: e.text('user', 'public facts'), memory: e.text('memory', 'private memory'),
        result: e.text('result', 'x'.repeat(2707) + 'REF_006' + secret),
        path: e.text('path', privatePath), value: e.text('assistant', secret),
      }));
    }
    const data = store.export(s, 0);
    assert.equal(data.evidence.filter(x => !x.markers).length, 2);
    assert.deepEqual(data.evidence.flatMap(x => (x.markers ?? []).map(m => m.label)), ['REF_006']);
    assert.equal(data.evidence.find(t => t.publicText)?.publicText, 'public facts');
    assert.deepEqual(data.evidence.flatMap(t => t.tags), [{ label: 'REF_006', start: 2707, end: 2714 }]);
    for (const forbidden of [secret, privatePath, 'private memory']) assert.ok(!JSON.stringify(data).includes(forbidden));
    assert.deepEqual(store.export(other, 0).evidence, []);
    now = 100_001;
    const expired = store.export(s, 0);
    assert.equal(expired.overview.mode, 'metadata');
    assert.equal(expired.events.length, 2);
    assert.deepEqual(expired.evidence, []);
    assert.ok(expired.overview.gaps.includes('expired'));
    assert.equal(store.deleteSession(s.sessionId), true);
    assert.equal(store.export(s, 0).events.length, 0);
    assert.equal(store.export(other, 0).events.length, 1);
  } finally { store.close(); }
});

test('controlled artifacts require a separate exact allowlist, with no disclosure to instruction or user fields', () => {
  const store = new TraceStore(sandbox(), { review: { ...s, expiresAt: Date.now() + 60_000,
    publicText: ['only a public message'], publicArtifacts: ['only a controlled file', privatePath, secret] } });
  try {
    start(store);
    store.record(s, 'tool.effect', e => ({
      artifact: e.text('artifact', 'only a controlled file'),
      notExact: e.text('artifact', 'only a controlled file followed by private facts'),
      ordinary: e.text('artifact', 'only a public message'),
      user: e.text('user', 'only a controlled file'),
      instruction: e.text('instructions', 'only a controlled file'),
      untrusted: e.text('artifact', privatePath), sensitive: e.text('artifact', secret),
    }));
    const bundle = store.export(s, 0);
    const fields = bundle.events.at(-1)!.fields;
    assert.deepEqual(bundle.evidence.flatMap(e => e.publicText ?? []), ['only a controlled file']);
    for (const key of Object.keys(fields)) {
      assert.equal((fields[key] as TraceFields)['state'], key === 'artifact' ? 'reviewed' : 'redacted');
    }
    for (const forbidden of [privatePath, secret, 'followed by private', 'only a public message']) {
      assert.ok(!JSON.stringify(bundle).includes(forbidden));
    }
  } finally { store.close(); }
});

test('only immutable validated metadata is reused within the active session, never on review or after erasure', () => {
  const dir = sandbox();
  let now = 1000;
  const store = new TraceStore(dir, { now: () => now, review: {
    ...s, expiresAt: 2000, markers: [{ label: 'ONLY', literal: 'REVIEW' }], publicText: ['REVIEW'],
  } });
  let renders = 0;
  let first: readonly TraceFields[] | undefined;
  function capture(scope: typeof s, value: string, kind: 'model.requested' | 'transport.dispatched' = 'model.requested') {
    store.record(scope, kind, e => {
      const build = () => {
        renders++;
        return Array.from({ length: 32 }, () => ({ role: 'user', content: e.text('user', value) }));
      };
      const messages = e.metadataChunk?.(kind === 'model.requested' ? 'request' : 'transport', 0, value, build) ?? build();
      if (e.metadataChunk && !first) first = messages;
      return { messages };
    });
  }
  try {
    capture(s, 'REVIEW');
    capture(s, 'REVIEW');
    assert.equal(renders, 2);
    assert.ok(store.export(s, 0).evidence.some(r => r.publicText === 'REVIEW'));
    now = 3000;
    capture(s, secret);
    capture(s, secret);
    assert.equal(renders, 3);
    assert.ok(first && Object.isFrozen(first) && Object.isFrozen(first[0]!) && Object.isFrozen(first[0]!['content']));
    assert.throws(() => Object.assign(first![0]!['content'] as object, { state: 'reviewed' }));
    capture(s, secret, 'transport.dispatched');
    assert.equal(renders, 4);
    const before = store.export(s, 0);
    assert.equal(before.evidence.length, 0);
    assert.ok(!JSON.stringify(before).includes(secret));
    assert.deepEqual(before.events[2]!.fields, before.events[3]!.fields);
    capture(s, privatePath);
    capture(other, privatePath);
    capture(s, privatePath);
    assert.equal(renders, 7);
    const latest = store.export(s, 0).events.at(-1)!.fields;
    assert.notDeepEqual(before.events[2]!.fields, latest);
    assert.notDeepEqual(store.export(other, 0).events[0]!.fields, latest);
    capture(s, privatePath);
    assert.equal(renders, 8);
    assert.ok(store.deleteSession(s.sessionId));
    start(store);
    capture(s, privatePath);
    assert.equal(renders, 9);
    const restored = store.export(s, 0);
    assert.deepEqual(restored.events.at(-1)!.fields, latest);
    assert.ok(!JSON.stringify(restored).includes('example'));
    for (const file of readdirSync(dir)) {
      const bytes = readFileSync(join(dir, file));
      assert.ok(!bytes.includes(secret) && !bytes.includes(privatePath));
    }
  } finally { store.close(); }
});

test('a forward reuses only the verified projection for this dispatch and exact body', async () => {
  const dir = sandbox();
  let now = 10_000;
  const store = new TraceStore(dir, { now: () => now, review: { ...s, expiresAt: 11_000 } });
  const lines = Array.from({ length: 65 }, (_, i) => ({ role: 'user', content: secret.repeat(4) + i }));
  const original = JSON.stringify({ model: 'deepseek-flash', max_tokens: 112, messages: lines });
  const renders: string[] = [];
  const hits: string[] = [];
  const expected: TraceFields[] = [];
  const diagnostics: DiagnosticPort = { record(scope, kind, fields) {
    store.record(scope, kind, e => {
      if (kind !== 'transport.dispatched' && kind !== 'transport.forwarded') return fields(e);
      const { metadataWire, metadataChunk: _, ...plain } = e;
      const direct = fields(plain);
      expected.push(direct);
      if (!metadataWire) return fields(e);
      return fields({ ...e, metadataWire(tag, render) {
        let rendered = false;
        const value = metadataWire(tag, () => { rendered = true; renders.push(kind); return render(); });
        if (!rendered) hits.push(kind);
        return value;
      } });
    });
  } };
  async function send(body: string, scope = s) {
    const provider: Provider = { id: 'local', async *stream(_, { observer }) {
      observer!.dispatch(original, 'custom');
      observer!.forwarded!(body, 'replay', 'unchanged'); // A label alone cannot establish equality.
      observer!.headers(200);
      yield { type: 'turn', message: {
        role: 'assistant', content: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop',
      }, usage: { promptTokens: 7, completionTokens: 1, totalTokens: 8 } };
    } };
    const model = { ...scope, purpose: 'answer' as const, modelCallId: randomUUID() };
    const req = { model: 'deepseek-flash', instructions: '', tools: [], messages: [] };
    for await (const _ of observeModel(diagnostics, model, provider, req, new AbortController().signal)) { /* consume */ }
  }
  try {
    start(store);
    await send(original);
    assert.equal(renders.length, 0); // review
    now = 12_000;
    await send(original);
    await send(original);
    assert.deepEqual(hits, ['transport.forwarded']);
    const changed = original.replace(secret, 'Z'.repeat(secret.length));
    for (const body of [changed, original.replace('112', '113'), original.replace('64"', '63"')]) {
      assert.notEqual(body, original);
      assert.equal(body.length, original.length);
      await send(body);
    }
    await send(original, other);
    await send(original);
    assert.deepEqual(hits, ['transport.forwarded']);
    assert.ok(renders.includes('transport.forwarded'));
    const bundle = store.export(s, 0);
    const wires = [...bundle.events, ...store.export(other, 0).events]
      .filter(r => r.kind === 'transport.dispatched' || r.kind === 'transport.forwarded').sort((a, b) => a.traceSeq - b.traceSeq);
    assert.equal(wires.length, 16);
    for (const [i, wire] of wires.entries()) {
      assert.deepEqual({ ...wire.fields, elapsedMs: 0 }, { ...expected[i], elapsedMs: 0 });
      if (i % 2) assert.equal(wire.dispatchId, wires[i - 1]!.dispatchId);
    }
    const totals = bundle.overview.overall;
    assert.deepEqual([totals.attempts, totals.dispatches, totals.forwardedDispatches,
      totals.replayedDispatches, totals.totalTokens], [7, 7, 7, 7, 56]);
    assert.equal(bundle.overview.dropped, 0);
    assert.equal(JSON.stringify(bundle).includes(secret), false);
    for (const file of readdirSync(dir)) assert.equal(readFileSync(join(dir, file)).includes(secret), false);
  } finally { store.close(); }
});

test('partial and capped wire inventories cannot borrow a cached manifest or conceal usage', async () => {
  const dir = sandbox();
  const store = new TraceStore(dir);
  const call = { id: 'sample', name: 'read_file', argumentsJson: JSON.stringify({ path: secret }) };
  const assistant = { role: 'assistant' as const, content: '', reasoning: secret,
    toolCalls: [call], finishReason: 'tool_calls' as const };
  const wire = { role: 'assistant', content: null, reasoning_content: secret,
    tool_calls: [{ id: call.id, function: { name: call.name, arguments: call.argumentsJson } }] };
  const counts = [65, 65, 2200, 65];
  let partialBytes = 0;
  try {
    start(store);
    for (const [step, count] of counts.entries()) {
      const request = { model: 'deepseek-flash', instructions: '', tools: [],
        messages: Array.from({ length: count }, () => assistant) };
      const body = JSON.stringify({ model: request.model, messages: Array.from({ length: count }, () => wire) });
      const provider: Provider = { id: 'local', async *stream(_, { observer }) {
        observer!.dispatch(body, 'custom');
        const forwarded = step === 1 ? body.slice(0, -1) : body;
        observer!.forwarded!(forwarded, 'replay', 'unchanged');
        if (step === 1) {
          partialBytes = Buffer.byteLength(forwarded);
          observer!.headers(400);
          return;
        }
        observer!.headers(200);
        yield { type: 'turn', usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 },
          message: { role: 'assistant', content: 'done', reasoning: '', toolCalls: [], finishReason: 'stop' } };
      } };
      const scope = { ...run, step, purpose: 'answer' as const, modelCallId: randomUUID() };
      for await (const _ of observeModel(store, scope, provider, request, new AbortController().signal)) { /* drain */ }
    }
  } finally { store.close(); }
  const reader = new TraceStore(dir, { enabled: false });
  try {
    const { events, overview } = reader.export(run, 0);
    const totals = overview.overall;
    assert.deepEqual([totals.modelCalls, totals.dispatches, totals.forwardedDispatches, totals.replayedDispatches], [4, 4, 4, 4]);
    assert.deepEqual([totals.totalTokens, totals.settled, totals.missing, totals.pending], [33, 3, 1, 0]);
    assert.equal(overview.dropped + overview.removed, 0);
    assert.ok(overview.gaps.includes('capped'));
    const requested = events.filter(e => e.kind === 'model.requested');
    const dispatched = events.filter(e => e.kind === 'transport.dispatched');
    const forwarded = events.filter(e => e.kind === 'transport.forwarded');
    assert.equal(requested[2]!.fields['messageCount'], 2200);
    for (const list of [requested, dispatched, forwarded]) {
      assert.equal((list[0]!.fields['messages'] as unknown[]).length, 65);
      assert.equal(list[2]!.fields['manifestOmitted'], true);
      assert.equal(list[2]!.fields['messages'], undefined);
      assert.deepEqual(list[3]!.fields['messages'], list[0]!.fields['messages']);
    }
    assert.deepEqual(dispatched[1]!.fields['messages'], dispatched[0]!.fields['messages']);
    assert.equal(forwarded[1]!.fields['format'], 'unrecognized');
    assert.equal(forwarded[1]!.fields['messages'], undefined);
    assert.equal(forwarded[1]!.fields['bytes'], partialBytes);
    assert.ok(!JSON.stringify(events).includes(secret));
  } finally { reader.close(); }
});

test('a wire snapshot detaches its tail, refuses a different dispatch and preserves policy failures', () => {
  const store = new TraceStore(sandbox());
  const first = { ...run, dispatchId: randomUUID() };
  const second = { ...run, dispatchId: randomUUID() };
  const digest = 'a'.repeat(64);
  let renders = 0;
  const tail = { role: 'user' };
  function emit(scope: typeof first, kind: 'transport.dispatched' | 'transport.forwarded', invalid = false) {
    store.record(scope, kind, e => e.metadataWire!(digest, () => {
      renders++;
      const prefix = e.metadataChunk!('transport', 0, 'fixed', () =>
        Array.from({ length: 32 }, () => ({ role: 'user' })));
      return { format: 'chat_completions', messages: [...prefix, invalid ? { password: secret } : tail] };
    }));
  }
  try {
    store.record(first, 'transport.forwarded', () => ({}));
    emit(first, 'transport.dispatched');
    tail.role = 'assistant';
    emit(first, 'transport.forwarded');
    assert.equal(renders, 1);
    emit(first, 'transport.dispatched');
    emit(second, 'transport.forwarded');
    assert.equal(renders, 3);
    emit(first, 'transport.dispatched', true);
    emit(first, 'transport.forwarded');
    assert.equal(renders, 5);
    const { events } = store.export(run, 0);
    assert.equal(events.length, 7);
    assert.deepEqual(events[1]!.fields, events[2]!.fields);
    assert.notDeepEqual(events[1]!.fields, events[3]!.fields);
    assert.equal(events[5]!.kind, 'capture.gap');
    assert.equal(events[5]!.fields['stage'], 'policy');
    assert.ok(!JSON.stringify(events).includes(secret));
  } finally { store.close(); }
});

test('invalid fields never enter the verified message set or displace a valid chunk', () => {
  const store = new TraceStore(sandbox());
  let calls = 0;
  try {
    function attempt(key: string, unsafe: boolean) {
      store.record(run, 'model.requested', e => ({ messages: e.metadataChunk!('request', 0, key, () => {
        calls++;
        return Array.from({ length: 32 }, () => ({ role: 'tool', content: unsafe ? { password: secret } : e.text('result', 'ok') }));
      }) }));
    }
    attempt('same', true);
    attempt('same', false);
    attempt('different', true);
    attempt('same', false);
    const { events } = store.export(run, 0);
    assert.deepEqual(events.map(e => e.kind), ['capture.gap', 'model.requested', 'capture.gap', 'model.requested']);
    assert.equal(calls, 3);
    assert.deepEqual(events[1]!.fields, events[3]!.fields);
    assert.ok(!JSON.stringify(events).includes(secret));
  } finally { store.close(); }
});

test('encoded prefixes preserve exact JSON on partial tails, reordering, edits and ambiguous keys', () => {
  const dir = sandbox();
  const store = new TraceStore(dir);
  const expected: string[] = [];
  try {
    start(store);
    for (const scenario of ['one', 'two', 'tail', 'swap', 'edit', 'collision']) {
      store.record(run, 'model.requested', e => {
        const block = (n: number) => e.metadataChunk!('request', n, String(n), () =>
          Array.from({ length: 32 }, (_, i) => ({ role: 'user', pos: n + i, content: e.text('user', secret + i) })));
        const messages = [...block(0), ...(scenario === 'one' ? [] : block(32))];
        if (scenario === 'swap') [messages[0], messages[1]] = [messages[1]!, messages[0]!];
        if (scenario === 'edit') messages[35] = { role: 'tool', pos: 999 };
        if (scenario === 'tail') messages.push({ role: 'user', pos: 64 });
        const fields = { scenario, messages, nested: { messages: scenario === 'collision' ? null : [] }, end: true };
        expected.push(JSON.stringify(fields));
        return fields;
      });
    }
    const bundle = store.export(run, 0);
    assert.deepEqual(bundle.overview.gaps, []);
    assert.deepEqual(bundle.events.map(e => JSON.stringify(e.fields)), expected);
    assert.equal(bundle.overview.eventBytes, bundle.events.reduce((bytes, { traceSeq: _, ...row }) =>
      bytes + Buffer.byteLength(JSON.stringify(row)), 0));
    assert.ok(!JSON.stringify(bundle).includes(secret));
    store.record(run, 'model.requested', e => ({
      messages: [...e.metadataChunk!('request', 0, '0', () => []), ...Array<string>(6000).fill('row.'.repeat(25))],
    }));
    const last = store.export(run, 0);
    assert.ok(last.overview.gaps.includes('capped'));
    assert.equal(last.events.at(-1)!.fields['messageCount'], 6032);
  } finally { store.close(); }
});

test('large metadata manifests remain independently readable by step and charge compressed storage only', () => {
  const dir = sandbox();
  let store = new TraceStore(dir, { retention: { perSession: 64 * 1024 } });
  const items = Array.from({ length: 3600 }, () => ({ role: 'user', content: 'msg.'.repeat(18) }));
  try {
    start(store);
    const events = ['model.requested', 'transport.dispatched', 'transport.forwarded'] as const;
    for (let step = 0; step < 3; step++) {
      for (const kind of events) store.record({ ...run, step }, kind, e => ({
        messages: items, instructions: e.text('instructions', secret), index: step,
      }));
    }
    store.close();
    store = new TraceStore(dir);
    const bundle = store.export(run, 0);
    assert.equal(bundle.overview.removed, 0);
    assert.deepEqual(bundle.overview.gaps, []);
    assert.equal(bundle.events.length, 9);
    assert.ok(bundle.manifest.size > 2 * 1024 * 1024);
    assert.ok(!JSON.stringify(bundle).includes(secret));
    for (const row of bundle.events) assert.deepEqual(row.fields['messages'], items);
    const first = store.page(run, 0);
    assert.ok(first.next);
    const next = store.page({ ...run, after: first.next }, 0);
    assert.equal(next.next, null);
    assert.deepEqual([...first.events, ...next.events], bundle.events);
    assert.deepEqual(store.page({ ...run, step: 1 }, 0).events.map(e => e.kind), events);
    assert.deepEqual(store.page({ ...run, step: 2 }, 0).events.map(e => e.fields['index']), [2, 2, 2]);
    const db = new Database(join(dir, 'diagnostics.sqlite'));
    try {
      assert.equal(db.prepare('SELECT COUNT(*) FROM packed_observations').pluck().get(), 9);
      db.prepare('UPDATE packed_observations SET body=zeroblob(length(body)) WHERE seq=?').run(first.events[0]!.traceSeq);
      db.prepare('DELETE FROM packed_observations WHERE seq=?').run(first.events[1]!.traceSeq);
      const broken = store.export(run, 0);
      assert.ok(broken.overview.gaps.includes('corrupt'));
      assert.deepEqual(broken.events, bundle.events.slice(2));
      assert.equal(store.deleteSession(s.sessionId), true);
      assert.equal(db.prepare('SELECT COUNT(*) FROM packed_observations').pluck().get(), 0);
      assert.equal(db.prepare('SELECT bytes FROM capacity').pluck().get(), 0);
    } finally { db.close(); }
  } finally { store.close(); }
});

test('opening a populated diagnostic database preserves the page layout, evidence and cursors', () => {
  for (const pageSize of [2048, 4096]) {
    const dir = sandbox();
    const path = join(dir, 'diagnostics.sqlite');
    if (pageSize === 4096) {
      const old = new Database(path);
      old.pragma('page_size=4096');
      old.exec('CREATE TABLE old_setting(a INTEGER)');
      old.close();
    }
    const store = new TraceStore(dir);
    start(store);
    const saved = store.export(s, 0).events;
    assert.equal(saved.length, 1);
    store.close();
    const other = new TraceStore(dir);
    assert.deepEqual(other.export(s, 0).events, saved);
    other.close();
    const check = new Database(path, { readonly: true });
    try { assert.equal(check.pragma('page_size', { simple: true }), pageSize); }
    finally { check.close(); }
  }
});

test('a frequent tag cannot starve a later tag at the position limit', () => {
  const store = new TraceStore(sandbox(), { review: { ...s, expiresAt: Date.now() + 60_000,
    markers: [{ label: 'common', literal: 'big' }, { label: 'rare', literal: 'tail' }, { label: 'miss', literal: 'other' }] } });
  try {
    start(store);
    store.record(s, 'model.requested', e => ({ value: e.text('user', 'big'.repeat(600) + 'tail') }));
    const d = store.export(s, 0).evidence.find(x => x.clipped)!;
    assert.equal(d.completePresence, true);
    assert.equal(d.tags.length, 256);
    assert.deepEqual(d.tags.find(x => x.label === 'rare'), { label: 'rare', start: 1800, end: 1804 });
    assert.ok(!d.tags.some(x => x.label === 'miss'));
    assert.equal(d.publicText, undefined);
  } finally { store.close(); }
});

test('a later review does not inherit text, markers or expiration from a different consent lease', () => {
  const dir = sandbox();
  const content = 'aaaa public';
  let now = 50_000;
  const record = (store: TraceStore) => store.record(s, 'model.requested', e => ({
    content: e.text('user', content), instructions: e.text('instructions', content),
  }));
  const first = new TraceStore(dir, { now: () => now, review: { ...s, expiresAt: 60_000,
    markers: [{ label: 'A', literal: 'aaa' }], publicText: [content] } });
  start(first);
  record(first);
  const a = first.export(s, 0);
  assert.equal(a.evidence.filter(x => x.publicText).length, 1);
  assert.deepEqual(a.evidence.find(x => x.publicText)?.tags.map(t => t.start), [0, 1]);
  first.close();
  const second = new TraceStore(dir, { now: () => now, review: { ...s, expiresAt: 70_000,
    markers: [{ label: 'B', literal: 'bbb' }] } });
  try {
    record(second);
    const b = second.page({ ...s, after: a.manifest.through }, 0);
    assert.equal(b.evidence.length, 1);
    assert.deepEqual(b.evidence[0]!.markers?.map(m => m.label), ['B']);
    assert.equal((b.events[0]!.fields['content'] as TraceFields)['state'], 'redacted');
    now = 65_000;
    const retained = second.export(s, 0);
    assert.equal(retained.evidence.length, 1);
    assert.ok(!JSON.stringify(retained).includes(content));
    assert.ok(retained.overview.gaps.includes('expired'));
  } finally { second.close(); }
});

test('host facts join by exact run and call only, ambiguous ids stay unassigned', () => {
  const store = new TraceStore(sandbox());
  try {
    start(store);
    const call = 'reused';
    store.record({ ...run, step: 2 }, 'tool.decision', e => ({ call: e.ref(call) }));
    store.record({ ...run, runId: randomUUID() }, 'tool.effect', e => ({ call: e.ref(call) }));
    store.record(run, 'tool.effect', e => ({ call: e.ref(call) }));
    store.record({ ...run, step: 3 }, 'tool.decision', e => ({ call: e.ref(call) }));
    store.record(run, 'tool.effect', e => ({ call: e.ref(call) }));
    assert.deepEqual(store.export(s, 0).events.filter(r => r.kind === 'tool.effect').map(r => r.step), [null, 2, null]);
    assert.equal(store.page({ ...run, step: 2, section: 'action' }, 0).events.length, 2);
  } finally { store.close(); }
});

test('fixed high water pages isolate concurrent runs, retain order, and export a verifiable projection', () => {
  const dir = sandbox();
  const store = new TraceStore(dir);
  try {
    start(store);
    const sibling = { ...s, runId: 'run_' + randomUUID() };
    for (let i = 0; i < 70; i++) {
      store.record(run, 'control.changed', () => ({ index: i }));
      store.record(sibling, 'control.changed', () => ({ index: 2000 + i }));
    }
    const head = store.page({ ...run, limit: 7 }, 0);
    assert.ok(head.next);
    store.record(run, 'control.changed', () => ({ index: 999 }));
    const rest = store.page({ ...run, limit: 200, after: head.next, through: head.through }, 0);
    assert.equal(rest.next, null);
    const combined = [...head.events, ...rest.events];
    assert.deepEqual(combined.map(r => r.fields['index']), Array.from({ length: 70 }, (_, i) => i));
    const { manifest, ...content } = store.export({ ...run, through: head.through }, 0);
    assert.deepEqual(content.events, combined);
    assert.equal(manifest.sha256, createHash('sha256').update(JSON.stringify(content)).digest('hex'));
    assert.equal(manifest.size, Buffer.byteLength(JSON.stringify(content)));
    assert.equal(store.overview(run, 0).rows, 71);
    assert.equal(store.overview(s, 0).rows, 142);
    assert.equal(store.export({ ...other, runId: run.runId }, 0).events.length, 0);
  } finally { store.close(); }
  const reader = new TraceStore(dir);
  try {
    assert.equal(reader.overview(run, 0).rows, 71);
    assert.deepEqual(reader.overview(run, 0).gaps, []);
    assert.ok(reader.overview(run, 91).gaps.includes('journal_ahead'));
  } finally { reader.close(); }
});

test('an unclosed writer, unconfirmed usage, duplicate journal links and inherited sessions remain explicit', () => {
  const dir = sandbox();
  const store = new TraceStore(dir);
  const call = { ...run, modelCallId: randomUUID(), purpose: 'answer' as const };
  const attempt = { ...call, attemptId: randomUUID() };
  start(store);
  store.record(call, 'model.requested', () => ({}));
  store.record(attempt, 'provider.attempted', () => ({ retryOfIndex: null }));
  store.record(attempt, 'usage.observed', () => ({ usage: { totalTokens: 19 } }));
  const observer = new TraceStore(dir);
  try {
    const snapshot = observer.overview(s, 0);
    assert.ok(snapshot.gaps.includes('pending') && snapshot.gaps.includes('interrupted'));
    assert.equal(snapshot.overall.provisionalTokens, 19);
    assert.equal(snapshot.overall.totalTokens, 0);
    for (let i = 0; i < 2; i++) {
      observer.record({ ...run, journalSeq: 3 }, 'journal.link', () => ({ type: 'run.status', status: 'interrupted' }));
    }
    assert.equal(observer.overview(s, 3).rows, 5);
    observer.record({ ...other, journalSeq: 15 }, 'session.forked', () => ({ parentTraceId: store.traceId(s.sessionId) }));
    const child = observer.overview(other, 15);
    assert.equal(child.overall.attempts, 0);
    assert.deepEqual(child.gaps, ['inherited']);
  } finally { observer.close(); store.close(); }
});

test('SQL writer contention and unavailable files degrade observability only', () => {
  const dir = sandbox();
  const store = new TraceStore(dir);
  const db = new Database(join(dir, 'diagnostics.sqlite'));
  try {
    start(store);
    db.exec('BEGIN IMMEDIATE');
    store.record(run, 'tool.executing', () => ({ tool: 'write_file' }));
    assert.equal(store.overview(s, 0).dropped, 1);
    db.exec('ROLLBACK');
    store.record(run, 'tool.returned', () => ({ tool: 'write_file' }));
    const after = store.export(s, 0);
    assert.equal(after.overview.dropped, 1);
    assert.equal(after.events.length, 2);
    assert.equal(after.events[1]?.kind, 'tool.returned');
  } finally { db.close(); store.close(); }
  const blocked = join(dir, 'occupied');
  writeFileSync(blocked, 'private');
  const fallback = new TraceStore(blocked);
  assert.equal(fallback.port, undefined);
  assert.deepEqual(fallback.overview(s, 33).gaps, ['unavailable']);
  fallback.close();
});

test('a rolled-back batch keeps every session loss until a successful commit', () => {
  const dir = sandbox();
  const store = new TraceStore(dir);
  const db = new Database(join(dir, 'diagnostics.sqlite'));
  try {
    start(store);
    store.record(other, 'session.opened', () => ({}));
    db.exec(`CREATE TRIGGER reject_last BEFORE INSERT ON observations
      WHEN new.kind='tool.returned' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    store.record(s, 'context.sources', () => ({ index: 1 }));
    store.record(other, 'context.sources', () => ({ index: 2 }));
    store.record(s, 'tool.returned', () => ({ index: 3 }));
    assert.equal(store.overview(s, 0).dropped, 2);
    assert.equal(store.overview(other, 0).dropped, 1);
    db.exec('DROP TRIGGER reject_last');
    store.record(s, 'context.sources', () => ({ index: 4 }));
    store.record(other, 'tool.returned', () => ({ index: 5 }));
    store.record(s, 'tool.returned', () => ({ index: 6 }));
  } finally { db.close(); store.close(); }
  const reader = new TraceStore(dir);
  try {
    const one = reader.export(s, 0);
    const two = reader.export(other, 0);
    assert.equal(one.overview.dropped, 2);
    assert.equal(two.overview.dropped, 1);
    assert.deepEqual(one.events.slice(1).map(e => e.fields['index']), [4, 6]);
    assert.deepEqual(two.events.slice(1).map(e => e.fields['index']), [5]);
    assert.ok(one.events[1]!.traceSeq < two.events[1]!.traceSeq && two.events[1]!.traceSeq < one.events[2]!.traceSeq);
  } finally { reader.close(); }
});

test('a capacity check distinguishes the session from the global total and requires both accounts', () => {
  const db = openTraceDatabase(sandbox(), false)!;
  try {
    const writes = prepareWrites(db);
    const append = (trace: string, payload: string) => {
      writes.touch.run(trace, 'writer', 0, 0, 0);
      writes.append.run(trace, randomUUID(), null, null, null, 'session.opened', 1,
        null, payload, null, null, Buffer.byteLength(payload));
    };
    const check = db.transaction((trace: string, perSession: number, total: number) =>
      enforceCapacity(db, writes, trace, { perSession, total, metadataDays: 30, detailDays: 7 }));
    const remaining = () => db.prepare('SELECT trace FROM observations ORDER BY seq').pluck().all();
    append('older', '{}');
    append('current', '{"step":1}');
    check('current', 10, 12);
    assert.deepEqual(remaining(), ['older', 'current']);
    check('current', 10, 11);
    assert.deepEqual(remaining(), ['current']);
    append('newest', '{"step":22}');
    check('newest', 10, 21);
    assert.deepEqual(remaining(), ['current']);
    assert.throws(() => check('missing', 10, 10), /accounting unavailable/);
    db.prepare('DELETE FROM capacity').run();
    assert.throws(() => check('current', 10, 10), /accounting unavailable/);
  } finally { db.close(); }
});

test('capacity and time limits evict old rows, explicitly marking incomplete coverage', () => {
  let now = 200;
  const dir = sandbox();
  const store = new TraceStore(dir, { now: () => now, retention: { perSession: 3200, total: 4800, metadataDays: 1 } });
  try {
    start(store);
    for (let i = 0; i < 20; i++) store.record(s, 'context.sources', () => ({ index: i }));
    const before = store.export(s, 0);
    assert.ok(before.overview.removed > 0);
    assert.ok(before.overview.gaps.includes('capped'));
    assert.equal(before.events.at(-1)?.fields['index'], 19);
    assert.equal(before.overview.removed + before.events.length, 21);
    for (let i = 0; i < 20; i++) store.record(other, 'context.sources', () => ({ index: i }));
    assert.ok(store.overview(other, 0).removed > 0);
    assert.ok(store.overview(s, 0).removed > before.overview.removed);
    now += 86_400_001;
    assert.equal(store.overview(s, 0).rows, 0);
    assert.equal(store.overview(other, 0).rows, 0);
  } finally { store.close(); }
});

test('oversized manifests drop optional detail without losing the terminal charge or claiming completeness', () => {
  const store = new TraceStore(sandbox());
  try {
    start(store);
    const scope = { ...run, purpose: 'summary' as const, attemptId: randomUUID() };
    store.record(scope, 'provider.attempted', () => ({}));
    store.record(scope, 'provider.finished', (): TraceFields => ({
      validTerminal: true, finish: 'stop', usageState: 'settled', dispatches: 0,
      usage: { totalTokens: 23, promptTokens: 20, completionTokens: 3 },
      chunks: new Array(6000).fill('order-'.repeat(17)),
    }));
    const data = store.export(s, 0);
    assert.equal(data.overview.purposes.summary.totalTokens, 23);
    assert.ok(data.overview.gaps.includes('capped'));
    assert.equal(data.events.at(-1)?.fields['manifestOmitted'], true);
    assert.equal(data.overview.overall.unobservedTransports, 1);
  } finally { store.close(); }
});

test('disabled capture creates no database, reopens historical data for erasure and reports legacy sessions', () => {
  const dir = sandbox();
  const disabled = new TraceStore(dir, { enabled: false });
  assert.equal(disabled.port, undefined);
  assert.deepEqual(disabled.overview(s, 0).gaps, ['disabled']);
  assert.equal(readdirSync(dir).length, 0);
  disabled.close();
  const enabled = new TraceStore(dir);
  assert.deepEqual(enabled.overview(s, 9).gaps, ['legacy']);
  start(enabled);
  enabled.close();
  const again = new TraceStore(dir, { enabled: false });
  assert.equal(again.deleteSession(s.sessionId), true);
  assert.equal(again.overview(s, 0).rows, 0);
  again.close();
});

test('public rate snapshots retain cache and holiday uncertainty, without pricing unconfirmed use', () => {
  const store = new TraceStore(sandbox());
  start(store);
  const emit = (time: string, split: TraceFields, state = 'settled', route = 'official', model = 'deepseek-flash') => {
    const scope = { ...run, attemptId: randomUUID(), purpose: 'answer' as const };
    store.record(scope, 'provider.attempted', () => ({}));
    store.record(scope, 'provider.finished', () => ({
      dispatches: 1, usageState: state, validTerminal: state === 'settled', finish: 'stop',
      model, route, dispatchedAt: Date.parse(time + '+08:00'),
      usage: { promptTokens: 1000, completionTokens: 5, totalTokens: 1005, ...split },
    }));
  };
  try {
    emit('2026-12-25T08:59', { cachedPromptTokens: 200 });
    emit('2026-12-25T09:00', {});
    emit('2026-12-25T12:00', { cacheMissPromptTokens: 800 }, 'settled', 'official_injected');
    emit('2026-12-26T10:00', { cachedPromptTokens: 1000 }, 'settled', 'official', 'deepseek-v4-pro');
    emit('2026-12-25T11:00', {}, 'provisional');
    emit('2026-12-25T11:00', {}, 'settled', 'custom');
    emit('2026-12-25T11:00', {}, 'settled', 'official', 'unknown');
    const { overview, events } = store.export(s, 0);
    const prices = events.filter(x => x.kind === 'provider.finished').map(x => x.fields['price'] as TraceFields | null);
    assert.equal(prices[0]?.['min'], 824000);
    assert.equal(prices[1]?.['max'], 2040000);
    assert.equal(prices[1]?.['min'], 40000);
    assert.equal(prices[2]?.['max'], 824000);
    assert.equal(prices[3]?.['max'], 217500);
    assert.equal(prices[4]?.['min'], undefined);
    assert.equal(prices[5], null);
    assert.equal(prices[6], null);
    assert.equal(overview.overall.settled, 6);
    assert.equal(overview.overall.priced, 4);
    assert.equal(overview.overall.injectedPrices, 1);
    assert.equal(overview.overall.priceMinNanoCny, 1905500);
    assert.equal(overview.overall.priceMaxNanoCny, 3905500);
    assert.equal(overview.purposes.answer.priceMaxNanoCny, 3905500);
  } finally { store.close(); }
});

test('a blocked SDK resend cannot clear an earlier attempt of unknown outcome', () => {
  const store = new TraceStore(sandbox());
  start(store);
  try {
    for (const [i, lastBlocked] of [true, false].entries()) {
      const scope = { ...run, attemptId: randomUUID(), purpose: 'answer' as const };
      store.record(scope, 'provider.attempted', () => ({}));
      for (const j of [0, 1]) {
        const current = { ...scope, dispatchId: randomUUID() };
        store.record(current, 'transport.dispatched', () => ({ retryOf: j === 0 ? null : 'prior' }));
        store.record(current, (j === 1) === lastBlocked ? 'transport.blocked' : 'transport.failure', () => ({}));
      }
      store.record(scope, 'provider.finished', () => ({
        usageState: 'missing', dispatches: 2, blocks: 1, lastBlocked, validTerminal: false, issue: lastBlocked ? 'guard_blocked' : 'network',
      }));
      const m = store.overview(s, 0).overall;
      assert.equal(m.unresolvedDispatches, 1);
      assert.equal(m.blockedDispatches, i + 1);
      assert.equal(m.missing, i + 1);
      assert.equal(m.notDispatched, 0);
    }
  } finally { store.close(); }
});
