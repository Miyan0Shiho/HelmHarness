import { isNativeError } from 'node:util/types';
import { describe, expect, it, vi } from 'vitest';
import type { TraceFields, TraceKind } from '@helmharness/contracts';
import type { DiagnosticPort, EvidenceEncoder, TraceScope } from '../src/diagnostics.js';
import { renderSummaryUnit } from '../src/context/compaction.js';
import { noteRender } from '../src/context/provenance.js';
import { describeMessage, describeRequest, describeWire } from '../src/context/diagnostics.js';
import { ProviderError } from '../src/domain/errors.js';
import type { Provider, ProviderRequest } from '../src/ports/provider.js';
import { createDeepSeekProvider } from '../src/provider/deepseek.js';
import { observeModel } from '../src/provider/observe.js';
import { createRuntime } from '../src/runtime.js';
import { ToolObservation } from '../src/loop/tool-observation.js';
import { contentChunk, finishChunk, reasoningChunk, toolDeltaChunk, usageChunk } from './support/chat-fixture.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedTools } from './support/scripted-tools.js';

const mask = (value: string) => 'redacted-' + value.length;
const encoder: EvidenceEncoder = { ref: mask, tool: mask, model: mask, text: (_, value) => ({ size: value.length }) };
function capture(policy: EvidenceEncoder = encoder) {
  const rows: { scope: TraceScope; kind: TraceKind; fields: TraceFields }[] = [];
  const port: DiagnosticPort = {
    record(scope, kind, fields) { rows.push({ scope, kind, fields: fields(policy) }); },
  };
  return {
    port, rows,
    select: (kind: TraceKind) => rows.filter(row => row.kind === kind),
    last: () => rows.findLast(row => row.kind === 'provider.finished')?.fields,
  };
}
const request: ProviderRequest = {
  model: 'fake-model', instructions: 'PRIVATE-INSTRUCTIONS', tools: [],
  messages: [{ role: 'user', content: 'PRIVATE-QUESTION' }],
};
const meta = { sessionId: 's', runId: 'r', purpose: 'answer' as const, step: 1, modelCallId: 'c' };
function response(...chunks: unknown[]) {
  const stream = [...chunks.map((part) => 'data: ' + JSON.stringify(part)), 'data: [DONE]', ''].join('\n\n');
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'x-sensitive': 'PRIVATE-HEADER' } });
}
function fake(fetch: typeof globalThis.fetch, config: { maxRetries?: number; maxRequestBytes?: number } = {}) {
  return createDeepSeekProvider({ apiKey: 'PRIVATE-SECRET', baseURL: 'http://invalid.example/v1',
    fetch, legacyErrorBrand: isNativeError, ...config });
}
const normal = [contentChunk('hello'), finishChunk('stop'), usageChunk(100, 23)];
const half = [
  reasoningChunk('PRIVATE-REASONING'), toolDeltaChunk(0, { id: 'x', name: 'write_file', arguments: '{"PRIVATE-BROKEN":' }),
  finishChunk('length'), usageChunk(100, 23),
];
async function run(provider: Provider, controller = new AbortController()) {
  const cap = capture();
  let failed = false;
  try {
    for await (const _event of observeModel(cap.port, meta, provider, request, controller.signal)) { /* consume */ }
  } catch { failed = true; }
  return { ...cap, failed };
}

describe('tool errors in diagnostics', () => {
  it('distinguishes identical text at execution, journal, request and compaction boundaries', () => {
    const policy: EvidenceEncoder = { ...encoder, text: (category, value) => ({ category, size: value.length }) };
    const cap = capture(policy);
    const content = 'controlled-public-sample';
    const group = new ToolObservation(cap.port, meta);
    for (const isError of [true, false]) {
      const id = isError ? 'bad' : 'ok';
      const call = { id, name: 'read_file', argumentsJson: '{}' };
      const message = { role: 'tool' as const, toolCallId: id, content, isError };
      const category = isError ? 'error' : 'result';
      group.start({ call, input: {} }, {}, null);
      group.returned(call, { content, isError }, false);
      expect(cap.select('tool.returned').at(-1)?.fields['rawResult']).toEqual({ category, size: content.length });
      expect(describeMessage(policy, message)).toMatchObject({ content: { category } });
      const input = { ...request, messages: [message] };
      expect(describeRequest(policy, input)).toMatchObject({ messages: [{ content: { category } }] });
      const unit = renderSummaryUnit(message, 8);
      noteRender(cap.port, meta, { ok: true, prefix: [message], cutIndex: 1, retained: [], priorSummary: null,
        estimatedTokensBefore: 9, estimatedTokensAfterSummaryPlaceholder: 8, estimatedSuffixTokens: 0 },
      [unit.text], [unit], 8, 8);
      expect(cap.select('context.segment').at(-1)?.fields).toMatchObject({ sources: [{
        content: { category }, rendered: { category: isError ? 'error' : 'summary' }, reason: 'maxToolResultChars',
      }] });
      const summary = { ...request, messages: [{ role: 'user' as const, content: unit.text }] };
      expect(describeRequest(policy, summary, 'summary')).toMatchObject({ messages: [{ content: { category: 'schema' } }] });
    }
  });
});

describe('read_file line metadata', () => {
  it('propagates false, zero and null as evidence and leaves older adapters unchanged', () => {
    const call = { id: 'read', name: 'read_file', argumentsJson: '{}' };
    const base = { relativePath: 'private.txt', sha256: 'private-digest', bytes: 0, exactUtf8: true, lines: 1,
      start: 0, end: 1, selectedChars: 0, returnedChars: 0 };
    const facts = { physicalLines: 0, endsWithLf: false, lastPhysicalLineEmpty: null };
    for (const extra of [{}, facts, { ...facts, headerMode: 'physical' as const }, { ...facts, headerMode: 'positions' as const }]) {
      const cap = capture(), group = new ToolObservation(cap.port, meta);
      group.start({ call, input: {} }, {}, null);
      group.fileRead(call)!({ ...base, ...extra });
      group.returned(call, { content: 'private-receipt', isError: false }, false);
      const row = cap.select('tool.returned')[0]!;
      expect(row.fields['read']).toStrictEqual({
        path: { size: base.relativePath.length }, fileVersion: mask(base.sha256), bytes: 0, exactUtf8: true,
        lines: 1, start: 0, end: 1, selectedChars: 0, returnedChars: 0, ...extra,
      });
      expect(JSON.stringify(row)).not.toContain('private');
    }
  });

  it('withholds malformed read flags and counts instead of logging free-form values', () => {
    const call = { id: 'read', name: 'read_file', argumentsJson: '{}' };
    for (const field of ['headerMode','physicalLines','endsWithLf','lastPhysicalLineEmpty','exactUtf8',
      'lines','start','end','selectedChars','returnedChars','bytes']) {
      const cap = capture(), group = new ToolObservation(cap.port, meta);
      group.start({ call, input: {} }, {}, null);
      group.fileRead(call)!({ relativePath: 'file', sha256: 'digest', bytes: 1, exactUtf8: true, lines: 1,
        start: 0, end: 1, selectedChars: 1, returnedChars: 1, [field]: 'private-text' });
      group.returned(call, { content: 'private-receipt', isError: false }, false);
      const row = cap.select('tool.returned')[0]!;
      expect(row.fields['outcome']).toBe('returned');
      expect(row.fields).not.toHaveProperty('read');
      expect(JSON.stringify(row)).not.toContain('private');
    }
  });
});

describe('tool observer time is included in post-processing', () => {
  it.each([false, true])('separates a delayed synchronous observer even on failure (%s)', fails => {
    const call = { id: 'c', name: 'read_file', argumentsJson: '{}' };
    let clock = 100;
    const timer = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const cap = capture();
    try {
      const group = new ToolObservation({ record(scope, kind, fields) {
        if (kind === 'tool.returned') {
          clock += 42;
          if (fails) throw new Error('observer unavailable');
        }
        cap.port.record(scope, kind, fields);
      } }, meta);
      group.start({ call, input: {} }, {}, null);
      clock += 3;
      group.returned(call, { content: 'receipt', isError: false }, false);
      // A late error in processing must not move the original boundary.
      group.returned(call, null, true);
      clock += 5;
      group.ready(call);
      clock += 8;
      group.delivered(call, 47);
      group.delivered({ ...call, id: 'not-started' }, 48);
    } finally { timer.mockRestore(); }
    expect(cap.select('tool.returned')).toHaveLength(fails ? 0 : 1);
    expect(cap.select('tool.decision').map(r => r.fields)).toMatchObject([
      { stage: 'delivery', started: true, elapsedMs: 3, postProcessMs: 47, returnCaptureMs: 42,
        readyToJournalMs: 8, returnToJournalMs: 55 },
      { stage: 'delivery', started: false, elapsedMs: null, postProcessMs: null, returnCaptureMs: null },
    ]);
  });
});

describe('per-attempt trace contract', () => {
  it('keeps usage provisional when the adapter emits another delta after its terminal turn', async () => {
    const cap = await run({ id: 'synthetic', async *stream() {
      yield { type: 'turn', message: {
        role: 'assistant', finishReason: 'stop', content: 'ok', reasoning: '', toolCalls: [],
      }, usage: { promptTokens: 10, completionTokens: 3, totalTokens: 13 } };
      yield { type: 'content', delta: 'late' };
    } });
    expect(cap.last()).toMatchObject({ issue: 'after_finish', validTerminal: false,
      usageState: 'provisional', usage: { totalTokens: 13 }, output: null });
  });

  it.each([
    { label: 'stop', frames: normal, issue: null, finish: 'stop', state: 'settled', total: 123 },
    { label: 'length', frames: [contentChunk('half'), finishChunk('length'), usageChunk(100, 23)],
      issue: null, finish: 'length', state: 'settled', total: 123 },
    { label: 'half a tool', frames: half, issue: 'incomplete_arguments', finish: 'length', state: 'provisional', total: 123 },
    { label: 'missing finish', frames: [contentChunk('hi'), usageChunk(100, 23)], issue: 'no_finish',
      finish: null, state: 'provisional', total: 123 },
    { label: 'conflict with tools', frames: [finishChunk('tool_calls'), usageChunk(100, 23)], issue: 'finish_conflict',
      finish: 'tool_calls', state: 'provisional', total: 123 },
    { label: 'missing usage', frames: [contentChunk('hello'), finishChunk('stop')], issue: null,
      finish: 'stop', state: 'missing', total: null },
    { label: 'two equal reports', frames: [...normal, usageChunk(100, 23)], issue: null,
      finish: 'stop', state: 'settled', total: 123 },
    { label: 'two different reports', frames: [...normal, usageChunk(100, 24)], issue: null,
      finish: 'stop', state: 'conflicting', total: null },
    { label: 'conflicting cache aliases', frames: [finishChunk('stop'), { choices: [], usage: {
      prompt_tokens: 100, completion_tokens: 23, total_tokens: 123,
      prompt_cache_hit_tokens: 80, prompt_tokens_details: { cached_tokens: 90 },
    } }], issue: 'invalid_usage', finish: 'stop', state: 'conflicting', total: null },
    { label: 'late frame', frames: [...normal, contentChunk('late')], issue: 'after_finish',
      finish: 'stop', state: 'provisional', total: 123 },
    { label: 'unexpected alternative', frames: [{ choices: [
      { index: 1, delta: { content: 'alternative' }, finish_reason: 'stop' },
    ] }], issue: 'invalid_frame', finish: null, state: 'missing', total: null },
    { label: 'ambiguous choices', frames: [{ choices: [
      { index: 0, delta: { content: 'first' }, finish_reason: 'stop' },
      { index: 1, delta: { content: 'second' }, finish_reason: 'stop' },
    ] }], issue: 'invalid_frame', finish: null, state: 'missing', total: null },
  ])('$label', async ({ frames, issue, finish, state, total }) => {
    const cap = await run(fake(async () => response(...frames)));
    expect(cap.failed).toBe(issue !== null);
    for (const kind of ['model.requested', 'provider.attempted', 'transport.dispatched', 'transport.headers',
      'provider.finished'] as const) expect(cap.select(kind)).toHaveLength(1);
    expect(cap.last()).toMatchObject({ validTerminal: issue === null, status: 200, issue, finish,
      usageState: state, usage: total === null ? null : { totalTokens: total } });
    expect(cap.select('transport.dispatched')[0]?.fields['bytes']).toBeGreaterThan(0);
    expect(JSON.stringify(cap.rows)).not.toContain('PRIVATE-');
  });

  it('captures a zero-argument slot and the output cap without trusting a name or call id', async () => {
    const cap = await run(fake(async () => response(
      reasoningChunk('PRIVATE-OPAQUE'),
      toolDeltaChunk(0, { id: 'PRIVATE-ID', name: 'PRIVATE-FUNCTION', arguments: '' }),
      finishChunk('length'), usageChunk(4967, 2048),
    )));
    expect(cap.failed).toBe(true);
    expect(cap.last()).toMatchObject({
      validTerminal: false, status: 200, issue: 'missing_arguments', finish: 'length', contentChars: 0,
      slots: [{ index: 0, argumentChars: 0, parts: 1, tool: mask('PRIVATE-FUNCTION'), call: mask('PRIVATE-ID'), offered: false }],
      slotsTruncated: false, usageState: 'provisional', usage: { totalTokens: 7015 },
    });
    expect(JSON.stringify(cap.rows)).not.toContain('PRIVATE-');
  });

  it('keeps a bounded record of fragments and counters with no raw streamed values', async () => {
    const cap = await run(fake(async () => response(...half)));
    const rows = cap.select('provider.progress');
    expect(rows.map(r => r.fields['stage'])).toEqual(['first_opaque', 'first_tool']);
    expect(rows[1]?.fields).toMatchObject({ slots: [{ tool: mask('write_file'), argumentChars: 18 }] });
    expect(rows[0]?.scope.dispatchId).toBe(rows[1]?.scope.dispatchId);
    expect(cap.select('usage.observed')[0]?.fields).toMatchObject({ observedFinish: 'length',
      snapshot: { slots: [{ tool: mask('write_file'), argumentChars: 18 }] } });
    expect(JSON.stringify(cap.rows)).not.toContain('PRIVATE-');

    const chatty = await run({
      id: 'synthetic', async *stream(_req, opts) {
        for (let i = 0; i < 40; i++) {
          for (let j = 0; j < 4096; j++) opts.observer?.frame();
          yield { type: 'content', delta: 'PRIVATE-DELTA' };
        }
      },
    });
    expect(chatty.select('provider.progress')).toHaveLength(33);
    expect(chatty.last()).toMatchObject({ frames: 163840, contentChars: 520 });
    expect(JSON.stringify(chatty.rows)).not.toContain('PRIVATE-');
  });

  it('keeps a partial tool out of durable history even when usage arrived', async () => {
    const cap = capture();
    const tools = new ScriptedTools();
    const store = new MemoryStore();
    const runtime = createRuntime({
      provider: fake(async () => response(...half)), tools, store, diagnostics: cap.port,
      config: { model: 'fake', maxProviderRetries: 0 },
    });
    try {
      const handle = await runtime.submit({ sessionId: 's', requestId: 'req', text: 'hello' });
      expect((await handle.done).status).toBe('failed');
      expect(store.eventsOfType('message.assistant')).toHaveLength(0);
      expect(store.eventsOfType('tool.started')).toHaveLength(0);
      expect(cap.last()).toMatchObject({ slots: [{ index: 0, argumentChars: 18 }], usageState: 'provisional' });
      expect(JSON.stringify(cap.rows)).not.toContain('PRIVATE-');
    } finally { await runtime.close(); }
  });

  it('separates preflight, network failure, HTTP failure and cancellation', async () => {
    const short = await run(fake(async () => response(...normal), { maxRequestBytes: 1 }));
    expect(short.last()).toMatchObject({ issue: 'preflight', usageState: 'notDispatched', dispatches: 0 });
    const net = await run(fake(async () => { throw new TypeError('PRIVATE-SECRET'); }));
    expect(net.last()).toMatchObject({ issue: 'network', dispatches: 1, usageState: 'missing' });
    expect(net.select('transport.failure')[0]?.fields).toMatchObject({ remoteAccepted: null, failureKind: 'unknown' });
    const http = await run(fake(async () => new Response('PRIVATE-BODY', { status: 429 })));
    expect(http.last()).toMatchObject({ issue: 'http', status: 429, usageState: 'missing' });
    expect(short.select('transport.failure')).toHaveLength(0);
    expect(http.select('transport.failure')).toHaveLength(0);
    const controller = new AbortController();
    const cancelled = await run(fake(async () => { controller.abort(); return response(...normal); }), controller);
    expect(cancelled.last()).toMatchObject({ issue: 'cancelled', validTerminal: false });
    expect(JSON.stringify([net.rows, http.rows, cancelled.rows])).not.toContain('PRIVATE-');
  });

  it('links a nested transport signal to the forwarded dispatch without assuming acceptance or usage', async () => {
    const cap = await run({
      id: 'wrapped',
      stream(input, options) {
        return fake(async (_url, init) => {
          options.observer?.forwarded?.(String(init?.body), 'guarded', 'unchanged');
          const cause = Object.assign(new Error('PRIVATE-HOST'), {
            code: 'ECONNRESET', path: 'PRIVATE-PATH', headers: { value: 'PRIVATE-HEADER' },
          });
          throw new TypeError('PRIVATE-MESSAGE ENOTFOUND', { cause });
        }).stream(input, options);
      },
    });
    expect(cap.failed).toBe(true);
    expect(cap.select('provider.attempted')).toHaveLength(1);
    const failure = cap.select('transport.failure');
    expect(failure).toHaveLength(1);
    expect(failure[0]?.fields).toEqual({
      failureKind: 'reset', aborted: false, remoteAccepted: null, elapsedMs: expect.any(Number),
    });
    expect(failure[0]?.scope).toEqual(cap.select('transport.forwarded')[0]?.scope);
    expect(failure[0]?.scope).toEqual(cap.select('transport.dispatched')[0]?.scope);
    expect(cap.select('transport.headers')).toHaveLength(0);
    expect(cap.select('usage.observed')).toHaveLength(0);
    expect(cap.last()).toMatchObject({
      dispatches: 1, blocks: 0, status: null, headersMs: null, issue: 'network', errorCode: 'provider_network',
      retriable: false, validTerminal: false, reports: 0, usageState: 'missing', usage: null,
    });
    expect(JSON.stringify(cap.rows)).not.toMatch(/ECONNRESET|ENOTFOUND|PRIVATE-/);
  });

  it.each([
    ['disconnect', 'provider_network'],
    ['408', 'provider_unknown'],
    ['502', 'provider_unavailable'],
    ['no finish', 'provider_protocol'],
    ['incomplete tool', 'provider_protocol'],
  ])('never retries an ambiguous %s even with a host retry budget', async (mode, code) => {
    const transport = vi.fn(async () => {
      if (mode === 'disconnect') throw new TypeError('PRIVATE-ERROR');
      if (mode === 'no finish') return response(contentChunk('partial'));
      if (mode === 'incomplete tool') return response(
        toolDeltaChunk(0, { id: 'a', name: 'PRIVATE-TOOL', arguments: '{' }), finishChunk('tool_calls'));
      return new Response('PRIVATE-BODY', { status: Number(mode) });
    });
    const store = new MemoryStore();
    const runtime = createRuntime({
      provider: fake(transport), tools: new ScriptedTools(), store,
      config: { model: 'fake', maxProviderRetries: 2 },
    });
    try {
      const result = await (await runtime.submit({ sessionId: 's', requestId: 'r', text: 'one request' })).done;
      expect(result).toMatchObject({
        status: 'failed', error: { code, details: { providerOutcome: 'unknown' }, message: expect.stringMatching(/核对.*手动/) },
      });
      expect(JSON.stringify(result.error)).not.toContain('PRIVATE-');
      expect(transport).toHaveBeenCalledTimes(1);
      expect(store.eventsOfType('provider.retrying')).toHaveLength(0);
      expect(store.eventsOfType('tool.started')).toHaveLength(0);
    } finally { await runtime.close(); }
  });

  it.each(['recorded', 'disconnect', 'lost-ack', 'preflight'])(
    'preserves the automatic summary outcome across failure journal and replay (%s)', async mode => {
      const local = mode === 'preflight';
      const transport = vi.fn(async () => { throw new TypeError('PRIVATE-TRANSPORT'); });
      const provider = fake(transport, local ? { maxRequestBytes: 1 } : {});
      const cap = capture();
      const store = new MemoryStore();
      store.seed('s', [
        { role: 'user', content: 'old '.repeat(740) },
        { role: 'assistant', content: 'prior', reasoning: '', toolCalls: [], finishReason: 'stop' },
      ]);
      const append = store.appendEvent.bind(store);
      let writes = 0;
      store.appendEvent = async event => {
        if (event.type !== 'compaction.failed') return append(event);
        writes++;
        if (mode === 'recorded') return append(event);
        if (mode === 'lost-ack') await append(event);
        throw new Error('PRIVATE-DATABASE');
      };
      const open = () => createRuntime({
        store, provider, tools: new ScriptedTools(), diagnostics: cap.port,
        config: {
          model: 'fake', maxProviderRetries: 2, systemPrompt: 'answer',
          contextWindowTokens: 512, reservedOutputTokens: 64, contextSafetyMarginTokens: 16,
          compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 0, summaryInstructions: 'summarize' },
        },
      });
      const input = { sessionId: 's', requestId: 'r', text: 'continue' };
      const runtime = open();
      const result = await runtime.submit(input).then(handle => handle.done).finally(() => runtime.close());
      const [start] = store.eventsOfType('compaction.started');
      expect(start?.trigger).toBe('auto_budget');
      expect(result).toMatchObject({
        status: 'failed',
        error: {
          code: mode === 'recorded' ? 'CONTEXT_BUDGET_EXCEEDED' : 'STORE_FAILURE',
          details: {
            compactionId: start!.compactionId, summaryCode: local ? 'provider_bad_request' : 'provider_network',
          },
        },
      });
      expect(result.error?.details?.['providerOutcome']).toBe(local ? undefined : 'unknown');
      if (local) expect(result.error?.message).not.toMatch(/费用|手动重试/);
      else expect(result.error?.message).toMatch(/核对.*手动/);
      expect(JSON.stringify([store.events, cap.rows])).not.toContain('PRIVATE-');
      const events = store.events.map(row => row.event.type);
      expect(events.slice(events.indexOf('compaction.started'))).toEqual([
        'compaction.started',
        ...(mode === 'recorded' || mode === 'lost-ack' ? ['compaction.failed'] : []),
        'run.status',
      ]);
      expect(store.events.at(-1)?.event).toMatchObject({ status: 'failed', error: result.error });
      expect(store.eventsOfType('provider.retrying')).toHaveLength(0);
      expect(store.eventsOfType('message.assistant')).toHaveLength(0);
      expect(store.checkpointOf('s')).toBeNull();

      const count = store.events.length;
      const restarted = open();
      try {
        const replay = await restarted.submit(input);
        expect(replay.duplicate).toBe(true);
        expect(await replay.done).toMatchObject({ runId: result.runId, status: 'failed', error: result.error });
        expect(store.events).toHaveLength(count);
      } finally { await restarted.close(); }
      expect(writes).toBe(1);
      expect(cap.select('provider.attempted').map(row => row.scope.purpose)).toEqual(['summary']);
      expect(transport).toHaveBeenCalledTimes(local ? 0 : 1);
    },
  );

  it('keeps explicit retry opt-in for an actual rate-limit rejection', async () => {
    let attempts = 0;
    const provider = fake(async () => ++attempts === 1
      ? new Response('PRIVATE-BODY', { status: 429 }) : response(...normal));
    const store = new MemoryStore();
    const runtime = createRuntime({
      provider, tools: new ScriptedTools(), store, config: { model: 'fake', maxProviderRetries: 1 },
    });
    try {
      const result = await (await runtime.submit({ sessionId: 's', requestId: 'r', text: 'try once' })).done;
      expect(result.status).toBe('completed');
      expect(attempts).toBe(2);
      expect(store.eventsOfType('provider.retrying')).toHaveLength(1);
    } finally { await runtime.close(); }
  });

  it('observes explicit cancellation separately from a transport timeout and never settles either', async () => {
    const controller = new AbortController();
    const cancelled = await run(fake(async () => {
      controller.abort();
      throw new Error('PRIVATE-ABORT');
    }), controller);
    expect(cancelled.select('transport.failure')[0]?.fields).toMatchObject({
      failureKind: 'cancelled', aborted: true, remoteAccepted: null,
    });
    expect(cancelled.last()).toMatchObject({ issue: 'cancelled', usageState: 'missing', errorCode: 'provider_aborted' });

    const timeout = await run(fake(async () => {
      throw Object.assign(new Error('PRIVATE-MESSAGE'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
    }));
    expect(timeout.select('transport.failure')[0]?.fields).toMatchObject({
      failureKind: 'timeout', aborted: false, remoteAccepted: null,
    });
    expect(timeout.last()).toMatchObject({ usageState: 'missing', dispatches: 1 });
    expect(JSON.stringify([cancelled.rows, timeout.rows])).not.toMatch(/UND_ERR_CONNECT_TIMEOUT|PRIVATE-/);
  });

  it('does not equate the SDK deadline signal alone with caller cancellation', async () => {
    // Simulate the native abort response without opening a socket.
    const cap = await run(createDeepSeekProvider({
      apiKey: 'PRIVATE-FIXTURE', baseURL: 'http://invalid.example/v1', timeoutMs: 25, maxRetries: 0,
      fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(new DOMException('PRIVATE-ABORT', 'AbortError'));
        if (init?.signal?.aborted) abort();
        else init?.signal?.addEventListener('abort', abort, { once: true });
      }),
    }));
    expect(cap.select('transport.failure')[0]?.fields).toMatchObject({
      failureKind: 'unknown', aborted: true, remoteAccepted: null,
    });
    expect(cap.last()).toMatchObject({ issue: 'timeout', errorCode: 'provider_network', usageState: 'missing' });
    expect(JSON.stringify(cap.rows)).not.toContain('PRIVATE-');
  });

  it('preserves legacy observations and rechecks failure fields from untyped providers', async () => {
    const cap = await run({
      id: 'untyped',
      async *stream(_req, { observer: o }) {
        o?.dispatch('one');
        o?.failed(false);
        o?.dispatch('two');
        o?.failed('PRIVATE-ABORTED' as never, 'PRIVATE-REASON' as never);
        o?.dispatch('three');
        o?.failed(false, { code: 'ENOTFOUND' } as never);
        yield* [];
        throw new ProviderError('provider_network', 'PRIVATE-ERROR');
      },
    });
    const rows = cap.select('transport.failure');
    expect(rows).toHaveLength(3);
    expect(rows[0]?.fields).not.toHaveProperty('failureKind');
    for (const row of rows.slice(1)) {
      expect(row.fields).toMatchObject({ aborted: false, failureKind: 'unknown', remoteAccepted: null });
    }
    expect(cap.last()).toMatchObject({ issue: 'network', usageState: 'missing', dispatches: 3 });
    expect(JSON.stringify(cap.rows)).not.toMatch(/ENOTFOUND|PRIVATE-/);
  });

  it('does not let a throwing failure observer replace the original provider failure', async () => {
    const provider = fake(async () => { throw Object.assign(new Error('PRIVATE-DNS'), { code: 'ENOTFOUND' }); });
    const failed = vi.fn(() => { throw new DOMException('PRIVATE-OBSERVER', 'AbortError'); });
    const stream = provider.stream(request, { signal: new AbortController().signal, observer: {
      dispatch() {}, headers() {}, failed, frame() {}, finish() {}, issue() {},
    } });
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      code: 'provider_network', retriable: false, message: expect.stringMatching(/^Provider connection failed.*核对/),
      details: { providerOutcome: 'unknown' },
    });
    expect(failed).toHaveBeenCalledExactlyOnceWith(false, 'dns');
  });

  it('links a block to one SDK dispatch and leaves prior unknown calls unresolved', async () => {
    for (const prior of ['none', 'network', 'rejection']) {
      const cap = await run({
        id: 'wrapped',
        async *stream(_req, { observer: o }) {
          if (prior !== 'none') {
            o?.dispatch('one');
            if (prior === 'rejection') o?.blocked?.('body_limit');
            o?.failed(false);
          }
          o?.dispatch('two');
          o?.blocked?.('request_limit', 100);
          o?.blocked?.('request_limit', 100);
          o?.failed(false);
          o?.issue('network');
          yield* [];
          throw new ProviderError('provider_network', 'PRIVATE-ERROR');
        },
      });
      expect(cap.last()).toMatchObject({ issue: 'guard_blocked', blocks: prior === 'rejection' ? 2 : 1,
        usageState: prior === 'network' ? 'missing' : 'notDispatched' });
      expect(cap.select('transport.failure')).toHaveLength(Number(prior === 'network'));
      expect(cap.select('transport.blocked')).toHaveLength(prior === 'rejection' ? 2 : 1);
      expect(JSON.stringify(cap.rows)).not.toContain('PRIVATE-');
    }
  });

  it('does not accept a retrospective block after forwarding and never records arbitrary guard text', async () => {
    const cap = await run({
      id: 'wrapped',
      async *stream(_req, { observer: o }) {
        o?.dispatch('one');
        o?.blocked?.('PRIVATE-CONTENT' as 'request_limit');
        o?.forwarded?.('body', 'replay');
        o?.blocked?.('private_input');
        o?.failed(false);
        yield* [];
        throw new ProviderError('provider_network', 'PRIVATE-ERROR');
      },
    });
    expect(cap.last()).toMatchObject({ issue: 'network', blocks: 0, usageState: 'missing' });
    expect(cap.select('transport.blocked')).toHaveLength(0);
    expect(cap.select('transport.failure')).toHaveLength(1);
    expect(JSON.stringify(cap.rows)).not.toContain('PRIVATE-');
  });

  it('closes an attempt after usage followed by a broken SSE stream', async () => {
    let count = 0;
    const cap = await run(fake(async () => new Response(new ReadableStream({
      pull(controller) {
        if (count++ === 0) controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(usageChunk(100, 23)) + '\n\n'));
        else controller.error(new Error('PRIVATE-IO'));
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } })));
    expect(cap.failed).toBe(true);
    expect(cap.last()).toMatchObject({ status: 200, usageState: 'provisional', validTerminal: false });
  });

  it('distinguishes an SDK retry from a second logical call', async () => {
    let hits = 0;
    const cap = await run(fake(async () => hits++ === 0
      ? new Response('', { status: 503, headers: { 'retry-after-ms': '1' } }) : response(...normal), { maxRetries: 1 }));
    const dispatches = cap.select('transport.dispatched');
    expect(cap.select('provider.attempted')).toHaveLength(1);
    expect(dispatches).toHaveLength(2);
    expect(dispatches[1]?.fields['retryOf']).toBe(dispatches[0]?.scope.dispatchId);
    expect(cap.select('transport.headers').map(row => row.fields['status'])).toEqual([503, 200]);
    expect(cap.last()).toMatchObject({ dispatches: 2, usageState: 'settled' });
  });

  it('runtime retries preserve the logical id and start fresh attempts', async () => {
    const cap = capture();
    let entered = 0;
    const runtime = createRuntime({
      provider: { id: 'custom', async *stream() {
        if (entered++ === 0) throw new ProviderError('provider_network', 'failure', { retriable: true });
        yield { type: 'turn', message: {
          role: 'assistant', finishReason: 'stop', content: 'ok', reasoning: '', toolCalls: [],
        }, usage: null };
      } },
      tools: new ScriptedTools(), store: new MemoryStore(), diagnostics: cap.port,
      config: { model: 'fake', maxProviderRetries: 1 },
    });
    try {
      const handle = await runtime.submit({ sessionId: 's', requestId: 'r', text: 'test' });
      expect((await handle.done).status).toBe('completed');
      const attempts = cap.select('provider.attempted');
      expect(cap.select('model.requested')).toHaveLength(1);
      expect(attempts.map(row => row.fields['retryOfIndex'])).toEqual([null, 0]);
      expect(attempts[0]?.scope.modelCallId).toBe(attempts[1]?.scope.modelCallId);
      expect(attempts[0]?.scope.attemptId).not.toBe(attempts[1]?.scope.attemptId);
      expect(cap.select('transport.dispatched')).toHaveLength(0);
    } finally { await runtime.close(); }
  });

  it('does not change a wire byte or the emitted events when storage throws', async () => {
    const bodies: unknown[] = [];
    const provider = fake(async (_url, init) => { bodies.push(init?.body); return response(...normal); });
    const broken: DiagnosticPort = { record() { throw new Error('full'); } };
    const outputs = [];
    for (const port of [undefined, broken]) {
      const events = [];
      for await (const event of observeModel(port, meta, provider, request, new AbortController().signal)) events.push(event);
      outputs.push(events);
    }
    expect(outputs[0]).toEqual(outputs[1]);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBe(bodies[1]);
  });
});

describe('metadata message chunk identity', () => {
  function track() {
    const source: EvidenceEncoder = {
      ref: v => 'id-' + v, text: (kind, v) => ({ kind, key: 'encoded-' + v }),
      tool: name => 'tool-' + name, model: name => name,
    };
    const seen: { kind: string; offset: number; body: string; result: readonly TraceFields[] }[] = [];
    const cached: EvidenceEncoder = { ...source, metadataChunk: (kind, offset, body, render) => {
      const prev = seen.find(r => r.kind === kind && r.offset === offset && r.body === body);
      const result = prev?.result ?? render();
      seen.push({ kind, offset, body, result });
      return result;
    } };
    return { source, cached, seen };
  }

  it('tracks rewrites, position, call references, errors and private lengths without collecting hidden text', () => {
    const { source, cached, seen } = track();
    const calls = [{ name: 'read_file', id: 'a', argumentsJson: '{"path":"x"}' }];
    const model: ProviderRequest = { ...request, messages: [
      { role: 'assistant', content: '', reasoning: 'NEVER-LEAVE', toolCalls: calls, finishReason: 'tool_calls' },
      { role: 'tool', content: 'old', isError: false, toolCallId: 'a' },
      ...Array.from({ length: 63 }, (_, i) => ({ role: 'user' as const, content: 'row-' + i })),
    ] };
    function check(input: ProviderRequest) {
      const actual = describeRequest(cached, input);
      expect(actual).toEqual(describeRequest(source, input));
      expect(JSON.stringify(actual)).not.toContain('NEVER-LEAVE');
      expect(seen.at(-2)?.offset).toBe(0);
      expect(seen.at(-1)?.offset).toBe(32);
    }
    check(model);
    check(model);
    expect(seen[0]!.result).toBe(seen[2]!.result);
    const a = model.messages[0]!, t = model.messages[1]!;
    if (a.role !== 'assistant' || t.role !== 'tool') throw new Error('Fixture');
    for (const changed of [
      [{ ...a, reasoning: 'NEVER-LEAVE-*' }, t],
      [{ ...a, toolCalls: [{ ...calls[0]!, id: 'b' }] }, t],
      [{ ...a, toolCalls: [{ ...calls[0]!, argumentsJson: '{"path":"y"}' }] }, t],
      [a, { ...t, isError: true }], [a, { ...t, content: 'new' }], [a, { ...t, toolCallId: 'b' }], [t, a],
    ]) {
      check({ ...model, messages: [...changed, ...model.messages.slice(2)] });
      expect(seen.at(-2)!.body).not.toBe(seen[0]!.body);
      expect(seen.at(-1)!.result).toBe(seen[1]!.result);
    }
    expect(JSON.stringify(seen)).not.toContain('NEVER-LEAVE');
  });

  it('keeps categories distinct and excludes unobserved fields, blocks and oversized values from keys', () => {
    const { source, cached, seen } = track();
    const tail = Array.from({ length: 30 }, () => ({ role: 'user' as const, content: 'line' }));
    const tool = { role: 'tool' as const, content: 'text', toolCallId: 'linked', isError: false,
      structuredContent: { internal: 'NEVER-STRUCTURED' } };
    const user = { role: 'user' as const, content: 'user', origin: { kind: 'automation' as const, label: 'NEVER-ORIGIN' } };
    const check = (first: ProviderRequest['messages'][number], purpose?: 'summary' | 'memory') => {
      const input = { ...request, messages: [first, user, ...tail] };
      expect(describeRequest(cached, input, purpose)).toEqual(describeRequest(source, input, purpose));
    };
    check(tool);
    check(tool, 'summary');
    check(tool, 'memory');
    expect(new Set(seen.map(s => s.body)).size).toBe(3);
    check({ ...tool, content: 'x'.repeat(8192) });
    const n = seen.length;
    expect(n).toBe(4);
    check({ ...tool, content: 'x'.repeat(8193) });
    check({ ...tool, contentBlocks: [{ type: 'image', mimeType: 'image/png', data: 'NEVER-IMAGE' }] });
    check({ role: 'assistant', content: '', reasoning: 'NEVER-OPAQUE', finishReason: 'tool_calls',
      toolCalls: [{ id: 'same', name: 'read_file', argumentsJson: 'a'.repeat(8193) }] });
    // A forged value that serializes like a prior call ID cannot hit that row.
    check({ ...tool, toolCallId: { toJSON: () => 'linked' } as unknown as string });
    expect(seen).toHaveLength(n);
    expect(JSON.stringify(seen.map(s => s.body))).not.toContain('NEVER-');
  });

  it('keeps the unshared tail after the 2,048-message reuse limit', () => {
    const { cached, seen } = track();
    const messages = Array.from({ length: 2080 }, (_, i) => ({ role: 'user' as const, content: 'i' + i }));
    const result = describeRequest(cached, { ...request, messages });
    expect(seen).toHaveLength(64);
    expect(seen.at(-1)?.offset).toBe(2016);
    expect((result['messages'] as TraceFields[]).at(-1)).toEqual({
      role: 'user', content: { kind: 'user', key: 'encoded-i2079' },
    });
  });

  it('keeps partial SDK calls and opaque estimates distinct from hidden text and unknown properties', () => {
    const { source, cached, seen } = track();
    const history = Array.from({ length: 31 }, () => ({ role: 'user', content: 'q' }));
    const check = (reasoning: string) => {
      const body = JSON.stringify({ messages: [{
        role: 'assistant', content: null, reasoning_content: reasoning, ignored: 'NEVER-SDK',
        tool_calls: [{ id: 'a', function: { arguments: 'partial' } }, null],
      }, ...history] });
      const result = describeWire(cached, body);
      expect(result).toEqual(describeWire(source, body));
      expect((result['messages'] as TraceFields[])[0]).toMatchObject({
        contentKind: 'null', opaqueChars: 2,
        calls: [{ call: 'id-a', tool: 'tool-', arguments: { kind: 'schema', key: 'encoded-partial' } },
          { call: 'id-', tool: 'tool-', arguments: { kind: 'schema', key: 'encoded-' } }],
      });
      expect(describeWire(cached, body.slice(0, -1))['format']).toBe('unrecognized');
    };
    check('甲乙');
    check('丙丁');
    check('xy');
    expect(seen).toHaveLength(3);
    expect(seen[0]!.result).toBe(seen[1]!.result);
    expect(seen[0]!.result).not.toBe(seen[2]!.result);
    expect(seen.map(s => s.body).join('')).not.toMatch(/甲乙|丙丁|xy|NEVER-SDK/);
  });

  it('uses a transient exact-string digest for bounded wire reuse only', () => {
    const seen: string[] = [];
    const cached: EvidenceEncoder = { ...encoder, metadataWire(digest, render) {
      seen.push(digest);
      return render();
    } };
    const body = (tail: string) => '{"messages":[{"role":"user","content":"' + 'x'.repeat(8300) + tail + '"}]}';
    // Distinct lone surrogates have the same UTF-8 replacement bytes.
    for (const input of [body('\ud800'), body('\ud800'), body('\ud801'), body('\ufffd')]) {
      expect(describeWire(cached, input)).toEqual(describeWire(encoder, input));
    }
    expect(seen[0]).toBe(seen[1]);
    expect(new Set(seen).size).toBe(3);
    expect(seen.every(d => /^[a-f0-9]{64}$/.test(d))).toBe(true);
    for (const input of [undefined, '{}', body('x'.repeat(1024 * 1024))]) describeWire(cached, input);
    expect(seen).toHaveLength(4);
  });

  it('keeps wire order and empty versus absent content, skipping attachment and oversize blocks', () => {
    const { source, cached, seen } = track();
    const history = Array.from({ length: 31 }, (_, i) => ({ role: 'tool', content: 'ok', tool_call_id: String(i) }));
    const turn = { role: 'assistant', content: null, reasoning_content: 'DO-NOT-RETAIN',
      tool_calls: [{ id: 'one', function: { name: 'write_file', arguments: '{}' } }] };
    const check = (value: unknown) => {
      const body = JSON.stringify({ messages: [value, ...history] });
      const result = describeWire(cached, body);
      expect(result).toEqual(describeWire(source, body));
      expect(JSON.stringify(result)).not.toContain('DO-NOT-RETAIN');
    };
    check(turn);
    check({ ...turn, content: '' });
    check({ ...turn, reasoning_content: '这是等长以外的材料' });
    check({ ...turn, tool_calls: [] });
    expect(new Set(seen.map(s => s.body)).size).toBe(4);
    expect(JSON.stringify(seen)).not.toContain('DO-NOT-RETAIN');
    const n = seen.length;
    check({ role: 'assistant' });
    check({ role: 'user', content: [{ type: 'image_url', image_url: 'opaque' }] });
    check({ ...turn, content: 'A'.repeat(9000) });
    expect(seen).toHaveLength(n);
  });
});
