/** No live inputs. Distinguish entering the SDK wrapper from passing a local admission guard. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDeepSeekProvider, observeModel, type ProviderRequest } from '../../packages/runtime/dist/index.js';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';
import { Budget, guardedProvider, model, type Call } from './transport.ts';
import { saveTrace } from './trace-fixtures.ts';
import { fixture } from './run-case.ts';

const cases = [
  '31999', '32000', '32001', 'private', 'exhausted', 'accounting', 'shape', 'tool', 'preflight', 'network', 'http', 'cancel',
  'after-usage', 'no-usage', 'conflict', 'sdk-retry', 'duplicate',
] as const;
type Sample = (typeof cases)[number];
const key = 'fixture-never-forward-this';
const text = 'PRIVATE-TEST-VALUE';
const headers = { 'content-type': 'text/event-stream' };
const message = { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] };
const observation = (n = 23) => ({ choices: [], usage: { prompt_tokens: 100, completion_tokens: n, total_tokens: 100 + n } });
const data = (item: object) => 'data: ' + JSON.stringify(item) + '\n\n';
const request = (content: string): ProviderRequest => ({ model, instructions: 'dispatch audit', messages: [{ role: 'user', content }], tools: [] });
function response(mode: Sample, status: number) {
  if (status === 429 || status === 503) return new Response(text, { status, headers: { 'retry-after-ms': '1' } });
  if (mode === 'after-usage') {
    let sent = false;
    return new Response(new ReadableStream({ pull(controller) {
      if (sent) return controller.error(new Error(text));
      sent = true;
      controller.enqueue(new TextEncoder().encode(data(observation())));
    } }), { headers });
  }
  const usage = mode === 'no-usage' ? [] : mode === 'duplicate' || mode === 'conflict'
    ? [observation(), observation(mode === 'duplicate' ? 23 : 24)] : [observation()];
  return new Response([message, ...usage].map(data).join('') + 'data: [DONE]\n\n', { headers });
}
async function measure(mode: Sample, sizeOverhead?: number) {
  const temp = fixture({ id: 'transport', files: {}, prompt: 'none', replay: [], answer: '' });
  const trace = new TraceStore(temp.dataDir);
  const sid = randomUUID();
  const attempts: number[] = [];
  const statuses: number[] = [];
  const controller = new AbortController();
  const transport: typeof fetch = async (_url, init) => {
    attempts.push(Buffer.byteLength(String(init?.body)));
    if (mode === 'network') throw new TypeError(text);
    if (mode === 'cancel') controller.abort();
    const code = mode === 'http' ? 429 : mode === 'sdk-retry' && attempts.length === 1 ? 503 : 200;
    statuses.push(code);
    return response(mode, code);
  };
  const budget = new Budget('offline_replay', { workflows: 1 });
  const calls: Call[] = [];
  if (mode === 'exhausted') budget.attempts = budget.maxRequests;
  const guarded = ['31999', '32000', '32001', 'private', 'exhausted', 'accounting', 'shape', 'tool'].includes(mode);
  const adapter = guarded
    ? guardedProvider({ budget, calls, key, allowed: [], workspace: temp.workspace, taskId: 'transport', transport,
      onAttempt() { if (mode === 'accounting') throw new Error(text); } })
    : createDeepSeekProvider({ apiKey: key, baseURL: 'https://invalid.example', fetch: transport,
      maxRetries: mode === 'sdk-retry' ? 1 : 0, ...(mode === 'preflight' ? { maxRequestBytes: 1 } : {}) });
  const size = Number(mode);
  const content = sizeOverhead === undefined ? 'a' : mode === 'private' ? key : Number.isFinite(size)
    ? 'x'.repeat(size - sizeOverhead) : text;
  try {
    trace.record({ sessionId: sid }, 'session.opened', () => ({ origin: 'fixture' }));
    const signals: string[] = [];
    let failed = false;
    const input = mode === 'shape' ? { ...request(content), model: 'wrong' } : mode === 'tool'
      ? { ...request(content), tools: [{ name: 'write_file', description: text, requiresApproval: true, inputSchema: {} }] }
      : request(content);
    try {
      for await (const event of observeModel(trace.port, {
        sessionId: sid, runId: 'transport', purpose: 'answer', modelCallId: randomUUID(), step: 0,
      }, adapter, input, controller.signal)) signals.push(event.type);
    } catch { failed = true; }
    if (sizeOverhead === undefined) {
      assert.equal(attempts.length, 1);
      return attempts[0]! - 1;
    }
    const expected = mode === 'sdk-retry' ? 2 : ['32001', 'private', 'exhausted', 'preflight', 'accounting', 'shape', 'tool'].includes(mode) ? 0 : 1;
    assert.equal(attempts.length, expected);
    if (mode === '31999' || mode === '32000') assert.equal(attempts[0], size);
    const bundle = trace.export({ sessionId: sid }, 0);
    const wire = JSON.stringify(bundle);
    assert(!wire.includes(key) && !wire.includes(text));
    saveTrace('transport-' + mode, bundle, { mode, guarded, attempts, statuses, failed, signals, blocked: budget.stopped });
    const state = bundle.overview.overall;
    return { mode, sent: attempts.length, sdk: state.dispatches, unsettled: state.provisionalTokens, tokens: state.totalTokens,
      notDispatched: state.notDispatched, missing: state.missing, guard: budget.stopped, failed };
  } finally { trace.close(); temp.dispose(); }
}

const prev = globalThis.fetch;
try {
  globalThis.fetch = async () => { throw new Error('Network disabled'); };
  const overhead = await measure('31999');
  assert(typeof overhead === 'number');
  const results = [];
  for (const mode of cases) results.push(await measure(mode, overhead));
  console.log(JSON.stringify({ source: 'offline', results }, null, 2));
} finally { globalThis.fetch = prev; }
