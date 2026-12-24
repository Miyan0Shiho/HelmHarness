/**
 * Controlled observations for the v0.6.0 design review. No paid mode. The
 * independent counters are controls, not part of the product's own journal.
 * Assert the stimulus, report the observed results (including future fixes).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createDeepSeekProvider, createRuntime, estimateMessagesTokens, estimateTokens,
  estimateToolDefinitionsTokens, ProviderError, type AssistantMessage, type Provider,
  type ToolCall,
} from '../../packages/runtime/dist/index.js';
import { fixtureReview, saveTrace } from './trace-fixtures.ts';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';
import { createHttpServer } from '../../apps/server/src/http.ts';
import { HooksStore } from '../../apps/server/src/hooks/store.ts';
import { providerMemoryModel } from '../../apps/server/src/memory/model.ts';
import { buildSessionObservability } from '../../apps/server/src/observability/collector.ts';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import type { Exercise } from './cases.ts';
import { fixture, openHost } from './run-case.ts';

const sample: Exercise = {
  id: 'core', files: { 'one.txt': 'example', 'AGENTS.md': 'Read the example file carefully.\n'.repeat(6) },
  prompt: 'Read one.txt', replay: [], answer: 'example',
};
const blocked: typeof fetch = async () => { throw new Error('Network disabled for offline audit'); };
type Dir = ReturnType<typeof fixture>;
type Host = Awaited<ReturnType<typeof openHost>>;
async function isolated<T>(work: (dir: Dir) => Promise<T>): Promise<T> {
  const dir = fixture(sample);
  try { return await work(dir); } finally { dir.dispose(); }
}

async function exercise(service: Host['service'], id = randomUUID()) {
  const { sessionId } = await service.createSession({ sessionId: id, title: 'Audit' });
  await service.submit({ sessionId, requestId: randomUUID(), text: sample.prompt });
  const end = Date.now() + 10_000;
  while ((await service.getSession({ sessionId })).activity.kind !== 'idle') {
    assert(Date.now() < end, 'Offline activity failed to finish');
    await delay(20);
  }
  const events = await service.events({ sessionId, afterSeq: 0, limit: 500 });
  const view = await service.getObservability({ sessionId });
  assert.equal(view.runs.length, 1);
  return { sessionId, events, run: view.runs[0]!, totals: view.totals };
}

function turn(toolCalls: ToolCall[] = []): AssistantMessage {
  return {
    role: 'assistant', content: toolCalls.length ? '' : 'example', reasoning: '',
    toolCalls, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
  };
}

// Same HTTP status and synthetic usage. Change only the stream ending.
const endings = ['stop', 'length', 'partial-tool', 'no-finish', 'empty-tool'] as const;
async function streamEnd(kind: typeof endings[number]) {
  return isolated(async dir => {
    let requests = 0;
    const observed: string[] = [];
    // Independent synthetic reconstruction of the failed handover. Only the
    // public counters and frame shape are reproduced, never provider content.
    const empty = kind === 'empty-tool';
    const usage = empty
      ? { prompt_tokens: 4967, completion_tokens: 2048, total_tokens: 7015,
          prompt_cache_hit_tokens: 4736, prompt_cache_miss_tokens: 231,
          completion_tokens_details: { reasoning_tokens: 2030 } }
      : { prompt_tokens: 100, completion_tokens: 23, total_tokens: 123 };
    const adapter = createDeepSeekProvider({
      baseURL: 'http://127.0.0.1:1/v1', apiKey: 'local-stub', maxRetries: 0,
      ...(empty ? { maxOutputTokens: 2048 } : {}),
      fetch: async () => {
        requests++;
        const delta = empty ? {
          tool_calls: [{ index: 0, id: 'unformed', type: 'function', function: { name: 'write_file', arguments: '' } }],
        } : {
          content: 'synthetic',
          ...(kind === 'partial-tool' ? { tool_calls: [
            { index: 0, id: 'partial', type: 'function', function: { name: 'read_file', arguments: '{"path":' } },
          ] } : {}),
        };
        const finish = kind === 'no-finish' ? null : kind === 'stop' ? 'stop' : 'length';
        const chunks = [
          ...(empty ? [{ choices: [{ index: 0, delta: { reasoning_content: 'synthetic-hidden' } }] }] : []),
          { choices: [{ index: 0, delta, finish_reason: finish }] }, { choices: [], usage },
        ];
        return new Response(chunks.map(c => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const host = await openHost(dir, {
      id: adapter.id, async *stream(req, opt) {
        for await (const event of adapter.stream(req, opt)) {
          observed.push(event.type);
          yield event;
        }
      },
    }, sample, 2, empty, empty ? 2048 : undefined);
    try {
      const { sessionId, events, run, totals } = await exercise(host.service);
      saveTrace('stream-' + kind, await host.service.exportTrace({ sessionId }), {
        requests, fixtureTokens: usage.total_tokens, adapterSignals: observed,
        toolStarts: events.filter(x => x.event.type === 'tool.started').length, status: run.status,
      });
      assert.equal(requests, 1);
      assert(observed.includes(empty ? 'tool_call_delta' : 'content'));
      if (kind === 'stop') assert.equal(run.status, 'completed');
      return {
        kind, requests, fixtureTokens: usage.total_tokens, adapterSignals: observed,
        status: run.status, error: run.error?.code ?? null, finish: run.finishReason,
        modelCalls: totals.modelCalls, missing: totals.missingUsageCalls, accounted: totals.providerTotalTokens,
        journalToolDeltas: events.filter(x => x.event.type === 'tool.call.delta').length,
        toolStarts: events.filter(x => x.event.type === 'tool.started').length,
      };
    } finally { await host.close(); }
  });
}

async function runtimeProbe(dir: Dir) {
  const db = await openHarnessStore({ dataDir: dir.dataDir });
  const traces = new TraceStore(dir.dataDir);
  try {
    const { sessionId } = await db.store.createSession({ cwd: dir.workspace });
    const measured: number[] = [];
    const elapsed = new Map<string, number>();
    let attempts = 0;
    traces.record({ sessionId }, 'session.opened', () => ({ origin: 'fixture' }));
    const runtime = createRuntime({
      diagnostics: traces,
      store: db.store,
      config: {
        model: 'deepseek-flash', maxSteps: 3, maxProviderRetries: 1, systemPrompt: 'Test',
        contextWindowTokens: 1024, reservedOutputTokens: 128, contextSafetyMarginTokens: 64,
      },
      provider: {
        id: 'offline', async *stream(req) {
          attempts++;
          if (attempts === 1) throw new ProviderError('provider_network', 'synthetic', { retriable: true });
          measured.push(estimateMessagesTokens(req.messages, { includeAllReasoning: true })
            + estimateTokens(req.instructions) + estimateToolDefinitionsTokens(req.tools));
          const tools = attempts === 2 ? ['slow', 'fast'].map(id => ({
            id, name: 'read_sample', argumentsJson: JSON.stringify({ id }),
          })) : [];
          yield { type: 'turn', message: turn(tools), usage: null };
        },
      },
      tools: {
        list: () => [{
          name: 'read_sample', description: 'Read a sample', inputSchema: { type: 'object' },
          requiresApproval: false, concurrency: 'read_only_parallel',
        }],
        async prepare(call, input) { return { call, input }; },
        async execute({ call }) {
          const start = performance.now();
          await delay(call.id === 'slow' ? 120 : 2);
          elapsed.set(call.id, Math.round(performance.now() - start));
          return { content: 'sample', isError: false };
        },
      },
      hooks: { async afterToolUse() { return { additionalContext: '样'.repeat(900) }; } },
    });
    const handle = await runtime.submit({ sessionId, requestId: randomUUID(), text: 'Read both' });
    // The Runtime unrefs its retry timer. Keep the standalone process alive with a deadline.
    const guard = new AbortController();
    const limit = delay(10_000, null, { signal: guard.signal }).then(() => { throw new Error('Runtime timed out'); });
    const outcome = await Promise.race([handle.done, limit]).finally(() => guard.abort());
    const events = await db.store.listEvents({ sessionId, afterSeq: 0, limit: 500 });
    const view = buildSessionObservability({ sessionId, events, memoryAudit: null, lastPipelineReport: null, hooks: [] });
    const traced = buildSessionObservability({ sessionId, events, memoryAudit: null, lastPipelineReport: null,
      hooks: [], attribution: traces.attribution({ sessionId }) });
    assert.equal(elapsed.size, 2);
    saveTrace('runtime', traces.export({ sessionId }, await db.store.lastEventSeq(sessionId)), {
      attempts, measured, elapsed: [...elapsed.values()], status: outcome.status,
    });
    const budgets = events.flatMap(({ event }) => event.type === 'message.assistant' ? [{
      reportedEstimate: event.budget?.inputTokens, available: event.budget?.availableInputTokens,
    }] : []);
    return {
      attempts, status: outcome.status,
      retriesInJournal: events.filter(x => x.event.type === 'provider.retrying').length,
      modelCalls: view.totals.modelCalls,
      budgets: measured.map((providerEstimate, i) => ({ ...budgets[i], providerEstimate })),
      tools: traced.runs[0]!.tools.map(t => ({
        tool: t.toolCallId, executeMs: elapsed.get(t.toolCallId), projectedMs: t.durationMs,
        journalMs: t.journalDurationMs, returnToJournalMs: t.returnToJournalMs,
      })),
    };
  } finally { traces.close(); db.close(); }
}

async function memoryProbe(dir: Dir) {
  const marker = 'ONLY-ON-SECOND-REQUEST';
  const visible: boolean[] = [];
  const project: boolean[] = [];
  const provider: Provider = {
    id: 'offline', async *stream(req) {
      visible.push(req.instructions.includes(marker));
      project.push(req.instructions.includes('Read the example file carefully.'));
      if (visible.length === 1) {
        const mem = host.service.memory;
        mem.addNote({ kind: 'remember', text: marker, scope: mem.scopeForCwd(dir.workspace) });
        yield { type: 'turn', message: turn([{ id: 'read', name: 'read_file', argumentsJson: '{"path":"one.txt"}' }]), usage: null };
      } else yield { type: 'turn', message: turn(), usage: null };
    },
  };
  const sessionId = randomUUID();
  const host = await openHost(dir, provider, { ...sample, note: marker }, 3, false, undefined, fixtureReview(sessionId, [marker, { label: 'PROJECT-RULE', literal: 'Read the example file carefully.' }]));
  try {
    const { run, events } = await exercise(host.service, sessionId);
    saveTrace('memory', await host.service.exportTrace({ sessionId }), { marker, visible, project });
    const budget = events.flatMap(({ event }) => event.type === 'message.assistant' ? [event.budget] : []);
    assert.equal(visible.length, 2);
    const auxiliary = providerMemoryModel({
      id: 'offline', async *stream() {
        yield { type: 'turn', message: { ...turn(), finishReason: 'length' }, usage: null };
      },
    }, 'offline');
    let lengthText: string | null = null;
    try { lengthText = await auxiliary.complete({ system: 's', user: 'u', signal: new AbortController().signal }); }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'MODEL_INCOMPLETE')) throw error;
    }
    return {
      steps: run.modelCalls.map((c, i) => ({
        markerInInstruction: visible[i], projectInstructionPresent: project[i], projectedMemoryTokens: c.contextBreakdown?.memoryTokens,
        additionalTokens: budget[i]?.additionalInstructionTokens,
      })),
      lengthReturnedTextAtAdapter: lengthText === 'example',
    };
  } finally { await host.close(); }
}

async function hookRetention(dir: Dir) {
  const traces = new TraceStore(dir.dataDir);
  const store = new HooksStore(dir.dataDir, undefined, traces);
  traces.record({ sessionId: 'other' }, 'session.opened', () => ({ origin: 'fixture' }));
  traces.record({ sessionId: 'long' }, 'session.opened', () => ({ origin: 'fixture' }));
  try {
    const record = (n: number, sessionId: string) => store.recordLog({
      executionId: 'e' + n, hookId: 'h', event: 'PreToolUse', source: 'user', mode: 'sync',
      sessionId, runId: 'r' + n, toolName: 'read_file', toolCallId: 't', startedAt: n, durationMs: 1,
      outcome: 'allowed', blocked: false, reason: null, addedContextChars: 0,
      stdoutPreview: '', stderrPreview: '', errorMessage: null,
    });
    record(1, 'other');
    const count = (sessionId: string) => store.listLogs({ sessionId, limit: 5000 }).length;
    assert.equal(count('other'), 1);
    for (let n = 2; n <= 502; n++) record(n, 'long');
    const returnedOf501 = count('long');
    const after501 = traces.overview({ sessionId: 'long' }, 0);
    assert.equal(after501.hookRecords, 501);
    const oldestStillPresent = store.listLogs({ sessionId: 'long', runId: 'r2' }).length;
    for (let n = 503; n <= 2001; n++) record(n, 'long');
    const other = traces.export({ sessionId: 'other' }, 0);
    const all = traces.export({ sessionId: 'long' }, 0);
    assert.equal(other.overview.hookRecords, 1);
    assert.equal(all.overview.hookRecords, 2000);
    saveTrace('retention-other', other, { records: 1, visibleLegacy: count('other') });
    saveTrace('retention-long', all, { records: 2000, visibleLegacy: count('long') });
    return { returnedOf501, oldestStillPresent, otherAfter2000: count('other'),
      retainedOf501: after501.hookRecords, retainedOf2000: all.overview.hookRecords, retainedOther: other.overview.hookRecords };
  } finally { store.close(); traces.close(); }
}

// Isolate one manually requested compaction. A prior, longer context may
// contain more history than one summary request can ingest.
async function rollingSummary(interruptSecond: boolean) {
  return isolated(async dir => {
    const db = await openHarnessStore({ dataDir: dir.dataDir });
    const traces = new TraceStore(dir.dataDir);
    try {
      const { sessionId } = await db.store.createSession({ cwd: dir.workspace });
      const base = { sessionId, runId: 'source' };
      assert.equal((await db.store.reserveRun({ ...base, requestId: 'source', at: 1 })).kind, 'created');
      await db.store.appendEvent({ ...base, at: 2, id: 'u', type: 'message.user', requestId: 'source',
        message: { role: 'user', content: '甲'.repeat(3900) } });
      await db.store.appendEvent({ ...base, at: 3, id: 'a', type: 'message.assistant', usage: null, message: turn() });
      await db.store.appendEvent({ ...base, at: 4, id: 'z', type: 'run.status',
        status: 'completed', reason: 'completed', error: null, finishReason: 'stop' });
      let parts = 0;
      const runtime = createRuntime({
        diagnostics: traces,
        store: db.store,
        config: {
          model: 'offline', contextWindowTokens: 1536, reservedOutputTokens: 256, contextSafetyMarginTokens: 128,
          compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 0 },
        },
        provider: {
          id: 'count-parts', async *stream(req) {
            assert.equal(req.tools.length, 0);
            parts++;
            const truncated = interruptSecond && parts === 2;
            yield { type: 'turn',
              message: { ...turn(), content: 'part-' + parts, finishReason: truncated ? 'length' : 'stop' },
              usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 } };
          },
        },
        tools: {
          list: () => [], async prepare() { throw new Error('unexpected'); }, async execute() { throw new Error('unexpected'); },
        },
      });
      const result = await (await runtime.compact({ sessionId, requestId: 'manual' })).done;
      const snap = await db.store.loadSession(sessionId);
      const events = await db.store.listEvents({ sessionId, afterSeq: 0, limit: 500 });
      const view = buildSessionObservability({ sessionId, events, memoryAudit: null, lastPipelineReport: null, hooks: [] });
      assert(parts > 1);
      saveTrace(interruptSecond ? 'rolling-cut' : 'rolling-ok', traces.export({ sessionId }, await db.store.lastEventSeq(sessionId)), {
        requests: parts, tokens: parts * 11, checkpoint: snap.checkpoint !== null, status: result.status,
      });
      assert.equal(snap.messages.length, 2);
      return {
        interruptSecond, status: result.status, requestsForOneCompaction: parts,
        checkpoint: snap.checkpoint?.summary ?? null, fixtureTokens: parts * 11,
        providerTokensInView: view.totals.providerTotalTokens,
        events: events.map(x => x.event.type).filter(t => t.startsWith('compaction.')),
      };
    } finally { traces.close(); db.close(); }
  });
}

// Insert only three events per run to isolate the cost of a single-run read.
// Count hydrated events at the Store boundary, not SQL rows or disk IO.
async function singleRunRead(dir: Dir) {
  const db = await openHarnessStore({ dataDir: dir.dataDir });
  try {
    let returned = 0, pages = 0;
    const original = db.store.listEvents.bind(db.store);
    db.store.listEvents = async options => {
      const events = await original(options);
      returned += events.length;
      pages++;
      return events;
    };
    const service = createHarnessService({
      store: db.store, dataDir: dir.dataDir, defaultWorkspace: dir.workspace,
      settings: new SettingsStore({ dataDir: dir.dataDir, environment: {} }),
      providerFactory: () => { throw new Error('No provider for a read'); },
      memory: { initialConfig: { enabled: false, use: false, generate: false }, modelFactory: () => null, environment: {} },
    });
    try {
      const app = createHttpServer({ service });
      try {
        const { sessionId } = await service.createSession({ title: 'Scale' });
        const results = [];
        let n = 0;
        for (const runs of [10, 100, 500, 1000]) {
          while (n < runs) {
            const runId = 'run-' + ++n, requestId = 'req-' + n, at = 10000 + n * 3;
            const base = { runId, sessionId };
            assert.equal((await db.store.reserveRun({ ...base, requestId, at })).kind, 'created');
            await db.store.appendEvent({ ...base, at, id: 'u' + n, type: 'message.user', requestId,
              message: { role: 'user', content: 'example' } });
            await db.store.appendEvent({ ...base, at: at + 1, id: 'a' + n, type: 'message.assistant', usage: null, message: turn() });
            await db.store.appendEvent({ ...base, at: at + 2, id: 's' + n, type: 'run.status',
              status: 'completed', reason: 'completed', error: null, finishReason: 'stop' });
          }
          const samples: number[] = [];
          for (let i = 0; i < 6; i++) {
            returned = pages = 0;
            const start = performance.now();
            const res = await app.inject({
              method: 'GET', url: '/api/sessions/' + sessionId + '/observability/runs/run-' + n,
              headers: { host: '127.0.0.1:4317' },
            });
            const ms = performance.now() - start;
            assert.equal(res.statusCode, 200);
            assert.equal(res.json().runId, 'run-' + n);
            if (i > 0) samples.push(ms);
          }
          samples.sort((a, b) => a - b);
          results.push({ runs, eventsInTarget: 3, eventsReturnedByStore: returned, pages, medianMs: +samples[2]!.toFixed(2) });
        }
        return results;
      } finally { await app.close(); }
    } finally { await service.close(); }
  } finally { db.close(); }
}

const savedFetch = globalThis.fetch;
try {
  globalThis.fetch = blocked;
  const streams = [];
  for (const kind of endings) streams.push(await streamEnd(kind));
  const observation = {
    source: 'offline-controlled', node: process.version, platform: process.platform, streams,
    rolling: [await rollingSummary(false), await rollingSummary(true)],
    runtime: await isolated(runtimeProbe), memory: await isolated(memoryProbe),
    retention: await isolated(hookRetention), singleRunRead: await isolated(singleRunRead),
  };
  console.log(JSON.stringify(observation, null, 2));
} finally { globalThis.fetch = savedFetch; }
