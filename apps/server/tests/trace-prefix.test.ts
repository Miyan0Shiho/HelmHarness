import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TraceFields } from '@helmharness/contracts';
import { observeModel, type DiagnosticPort, type Provider } from '@helmharness/runtime';
import { MessageMemo } from '../src/observability/trace-messages.ts';
import { checkFields, encoderFor } from '../src/observability/trace-policy.ts';

const opaque = 'private-prefix-reasoning';
const attachment = 'private-prefix-attachment';
const row = (i: number) => ({ role: 'user', content: 'sample-'.repeat(48) + i });
const history = Array.from({ length: 96 }, (_, i) => i === 1
  ? { role: 'assistant', content: null, reasoning_content: opaque,
    tool_calls: [{ id: 't', function: { name: 'read_file', arguments: '{"path":"sample"}' } }] }
  : i === 2 ? { role: 'tool', content: 'result', tool_call_id: 't' } : row(i));
const wire = (count: number) => JSON.stringify({ model: 'deepseek-flash', messages: history.slice(0, count), max_tokens: 321 });

// The observer intentionally swallows recorder exceptions. Run assertions
// after draining the stream and verify both projection counts on every call.
function capture() {
  const key = randomBytes(32);
  const memo = new MessageMemo();
  return async (body: string, forwarded = body) => {
    const hits: number[] = [], chunks: number[] = [], digests: string[] = [];
    const pairs: [TraceFields, TraceFields][] = [];
    let unsafe = false;
    const port: DiagnosticPort = { record(scope, kind, factory) {
      if (kind !== 'transport.dispatched' && kind !== 'transport.forwarded') return;
      const plain = encoderFor(key, undefined, new Map());
      const e = memo.attach(plain, key, kind, scope.dispatchId);
      const prefix = e.metadataPrefix;
      const value = factory({
        ...e,
        ...(prefix ? { metadataPrefix: {
          ...prefix,
          read(digest) {
            digests.push(digest);
            const rows = prefix.read(digest);
            if (rows) hits.push(rows.length);
            return rows;
          },
          offer(rows, identify) {
            prefix.offer(rows, () => {
              const identity = identify();
              if (identity) digests.push(identity.digest);
              return identity;
            });
          },
        } } : {}),
        metadataChunk(source, offset, input, render) {
          if (kind === 'transport.dispatched') chunks.push(offset);
          unsafe ||= input.includes(opaque) || input.includes(attachment);
          return e.metadataChunk!(source, offset, input, render);
        },
      });
      pairs.push([value, factory(plain)]);
    } };
    const provider: Provider = { id: 'local', async *stream(_, { observer }) {
      observer!.dispatch(body, 'custom');
      observer!.forwarded!(forwarded, 'replay', 'unchanged');
      observer!.headers(200);
      yield { type: 'turn', usage: null, message: {
        role: 'assistant', content: 'ok', reasoning: '', finishReason: 'stop', toolCalls: [],
      } };
    } };
    const scope = { sessionId: 'local', modelCallId: randomUUID(), purpose: 'answer' as const };
    const request = { model: 'deepseek-flash', instructions: '', messages: [], tools: [] };
    for await (const _ of observeModel(port, scope, provider, request, new AbortController().signal)) { /* drain */ }
    assert.equal(pairs.length, 2);
    assert.equal(unsafe, false);
    for (const digest of digests) assert.match(digest, /^[0-9a-f]{64}$/);
    for (const [actual, direct] of pairs) {
      const encoded = JSON.stringify({ ...actual, elapsedMs: 0 });
      assert.equal(encoded, JSON.stringify({ ...direct, elapsedMs: 0 }));
      assert.ok(!encoded.includes(opaque) && !encoded.includes(attachment));
      checkFields(actual, new Set());
    }
    return { hits, chunks, format: pairs[0]![0]['format'] };
  };
}

test('wire prefixes extend by verified chunks, retaining full byte counts and fresh suffix fields', async () => {
  const send = capture();
  assert.deepEqual((await send(wire(32))).hits, []);
  assert.deepEqual(await send(wire(32)), { hits: [32], chunks: [], format: 'chat_completions' });
  assert.deepEqual((await send(wire(35))).hits, [32]);
  assert.deepEqual(await send(wire(65)), { hits: [32], chunks: [32], format: 'chat_completions' });
  const changed = wire(65).replace('321}', '412,"thinking":{"type":"enabled"},"reasoning_effort":"high",' +
    '"tools":[{"function":{"name":"shell"}}]}');
  assert.deepEqual((await send(changed, wire(65))).hits, [64]);
  assert.deepEqual((await send(wire(96))).chunks, [64]);
  assert.deepEqual((await send(wire(96))).hits, [96]);
  assert.deepEqual((await send(wire(32))).hits, []);
  const attachments = capture();
  await attachments(wire(32));
  const parts = { role: 'user', content: [{ type: 'image_url', image_url: { url: attachment } }] };
  const tail = JSON.stringify({ model: 'deepseek-flash', messages: [...history.slice(0, 32), parts] });
  assert.deepEqual((await attachments(tail)).hits, [32]);
  const unshared = JSON.stringify({ model: 'deepseek-flash', messages: [parts, ...history.slice(1, 32)] });
  assert.deepEqual((await attachments(unshared)).hits, []);
  assert.deepEqual((await attachments(unshared)).hits, []);
});

test('after a changed history the complete projection continues and stable prefixes become eligible again', async () => {
  const send = capture();
  const before = wire(32), after = before.replace('sample', 'update');
  await send(before);
  assert.deepEqual((await send(after)).hits, []);
  assert.deepEqual(await send(after), { hits: [], chunks: [0], format: 'chat_completions' });
  let resumed = false;
  for (let i = 0; i < 32; i++) {
    if ((await send(after)).hits.length) { resumed = true; break; }
  }
  assert.ok(resumed);
});

test('wire prefix hints cannot repair malformed JSON or alias rewrites, duplicate keys or nested arrays', async () => {
  const first = wire(32);
  const send = capture();
  await send(first);
  const end = first.indexOf('],"max_tokens"');
  assert.ok(end > 8192);
  for (const suffix of [',]}', ', ]}', ',,{}]}', ']!', ',', '],', '}', '']) {
    assert.equal((await send(first.slice(0, end) + suffix)).format, 'unrecognized');
  }
  // The second root property wins in JSON.parse, even if spelled differently.
  for (const name of ['messages', 'm\\u0065ssages']) {
    const duplicate = first.slice(0, end) + '],"' + name + '":[]}';
    assert.deepEqual((await send(duplicate)).chunks, []);
  }
  const nested = '{"nested":' + first + ',"messages":[' + JSON.stringify(row(0)) + ']}';
  await send(nested);
  await send(nested);
  for (const input of [
    first.replace('flash', 'other'), first.replace('sample', 'update'),
    first.replace(opaque, 'z'.repeat(opaque.length)), first.replace('sample', '👋👍汉字'),
    first.replace('sample', '\ud800abcde'), first.replace('sample', '\ufffdabcde'),
    first.replace('messages', 'm\\u0065ssages'), ' ' + first,
  ]) {
    const changed = capture();
    await changed(first);
    assert.deepEqual((await changed(input, first)).hits, []);
  }
  const beyond = first.slice(0, -1) + ',"extra":"' + 'x'.repeat(1024 * 1024) + '"}';
  assert.deepEqual((await send(beyond)).hits, []);
});

test('only detached transport rows from the original positions may form an immutable prefix', () => {
  const key = randomBytes(32), memo = new MessageMemo();
  const start = () => memo.attach(encoderFor(key, undefined, new Map()), key, 'transport.dispatched');
  const e = start();
  const build = () => Array.from({ length: 32 }, () => ({ role: 'user', content: e.text('schema', 'sample') }));
  const rows = e.metadataChunk!('transport', 0, 'first', build);
  const other = e.metadataChunk!('transport', 32, 'second', build);
  const requests = e.metadataChunk!('request', 0, 'first', build);
  const digest = 'a'.repeat(64);
  const identify = () => ({ start: 20, end: 10240, digest });
  let probes = 0;
  for (const untrusted of [other, requests, rows.slice(1), rows.slice().reverse(), build(), Object.freeze(build())]) {
    e.metadataPrefix!.offer(untrusted, () => { probes++; return identify(); });
    assert.equal(start().metadataPrefix!.read(digest), undefined);
  }
  assert.equal(probes, 0);
  const offered = rows.slice();
  e.metadataPrefix!.offer(offered, identify);
  offered.length = 0;
  const cached = start().metadataPrefix!;
  const otherKey = randomBytes(32);
  const separate = memo.attach(encoderFor(otherKey, undefined, new Map()), otherKey, 'transport.dispatched');
  assert.equal(separate.metadataPrefix!.read(digest), undefined);
  assert.deepEqual([cached.start, cached.end], [20, 10240]);
  assert.equal(cached.read('b'.repeat(64)), undefined);
  assert.equal(cached.read(digest)?.length, 32);
  assert.ok(Object.isFrozen(cached.read(digest)));
  assert.ok(Object.isFrozen(cached.read(digest)?.[0]?.['content']));
  start().metadataChunk!('transport', 0, 'replacement', build);
  assert.equal(cached.read(digest), undefined);
  assert.equal(start().metadataPrefix!.read(digest), undefined);
});
