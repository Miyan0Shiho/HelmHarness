import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRuntime, type ProviderEvent, type StoredRuntimeEvent } from '@helmharness/runtime';
import { buildSessionObservability } from '../src/observability/index.ts';
import { TraceStore } from '../src/observability/trace-store.ts';
import { openHarnessStore } from '../src/storage/index.ts';

test('tool timings require one matching delivery, with nonnegative durations from the same run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-legacy-delivery-'));
  const trace = new TraceStore(dir);
  const sessionId = 'fixture';
  const runId = 'run_' + randomUUID();
  const events: StoredRuntimeEvent[] = [];
  try {
    for (const which of ['old', 'conflict', 'foreign', 'invalid', 'missing']) {
      const base = { sessionId, runId, toolName: 'edit', at: 100 };
      const seq = events.length + 2;
      events.push(
        { seq: seq - 1, event: { ...base, type: 'tool.started', id: 's-' + which, toolCallId: which, input: {}, approvalId: null } },
        { seq, event: { ...base, type: 'tool.finished', id: 'f-' + which, at: 140,
          message: { role: 'tool', toolCallId: which, isError: true, content: 'error' } } },
      );
      const scope = { sessionId, runId: which === 'foreign' ? 'run_' + randomUUID() : runId, journalSeq: seq };
      if (which === 'missing') continue;
      trace.record(scope, 'tool.decision', () => ({
        stage: 'delivery', elapsedMs: which === 'invalid' ? -10 : 10, returnToJournalMs: which === 'invalid' ? -2 : 2,
      }));
      if (which === 'conflict') trace.record(scope, 'tool.decision', () => ({ stage: 'delivery', elapsedMs: 12 }));
    }
    const view = buildSessionObservability({
      sessionId, events, attribution: trace.attribution({ sessionId }), memoryAudit: null, lastPipelineReport: null, hooks: [],
    });
    const tools = view.runs[0]!.tools;
    assert.equal(view.totals.toolFailures, 1);
    assert.equal(tools[0]?.executionMs, 10);
    assert.equal(tools[0]?.returnToJournalMs, 2);
    for (const tool of tools.slice(1)) {
      assert.equal(tool.execution, 'unknown', tool.toolCallId);
      assert.equal(tool.executionMs, null);
      assert.equal(tool.returnToJournalMs, null);
      assert.equal(tool.durationMs, null);
      assert.equal(tool.journalDurationMs, 40);
    }
  } finally {
    trace.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const mode of ['duplicate', 'stopped', 'timeout', 'failure'] as const) {
  test('tool attribution preserves distinct receipts and dispatch evidence in ' + mode + ' mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'helm-tool-attribution-'));
    const db = await openHarnessStore({ dataDir: dir });
    const trace = new TraceStore(dir);
    const { sessionId } = await db.store.createSession({ cwd: dir });
    let turn = 0;
    let executed = 0;
    let entered!: () => void;
    const executing = new Promise<void>(resolve => { entered = resolve; });
    let unblock!: () => void;
    const wait = new Promise<void>(resolve => { unblock = resolve; });
    const runtime = createRuntime({
      store: db.store, diagnostics: trace, config: { cancelTimeoutMs: 1 },
      tools: {
        list() {
          return [{ name: 'edit', description: 'sample', inputSchema: { type: 'object' }, requiresApproval: true }];
        },
        async prepare(call, input) { return { call, input }; },
        async execute() {
          executed++;
          entered();
          if (mode === 'timeout') await wait;
          return { content: 'result', isError: mode === 'failure' };
        },
      },
      provider: {
        id: 'controlled-attribution',
        async *stream(): AsyncIterable<ProviderEvent> {
          const call = turn++ < (mode === 'duplicate' ? 2 : 1);
          yield { type: 'turn', usage: null, message: {
            role: 'assistant', content: call ? '' : 'done', reasoning: '', finishReason: call ? 'tool_calls' : 'stop',
            toolCalls: call ? [{ id: 'proposal', name: 'edit', argumentsJson: '{}' }] : [],
          } };
        },
      },
    });
    runtime.subscribe(({ event }) => {
      if (event.type === 'approval.requested') void runtime.resolveApproval({ approvalId: event.approvalId, decision: 'approve' });
      if (event.type === 'tool.started' && mode === 'stopped' && event.runId) void runtime.cancel(event.runId);
    });
    try {
      const run = await runtime.submit({ sessionId, requestId: 'q', text: 'test' });
      if (mode === 'timeout') {
        await executing;
        await runtime.cancel(run.runId);
      }
      const outcome = await run.done;
      const events = await db.store.listEvents({ sessionId });
      const attribution = trace.attribution({ sessionId });
      const view = buildSessionObservability({
        sessionId, events, attribution, memoryAudit: null, lastPipelineReport: null, hooks: [],
      });
      assert.equal(events.filter(x => x.event.type === 'tool.started').length, 1);
      assert.equal(events.filter(x => x.event.type === 'tool.finished').length, mode === 'duplicate' ? 2 : 1);
      assert.equal(executed, mode === 'stopped' ? 0 : 1);
      const tools = view.runs[0]!.tools;
      assert.equal(tools[0]?.approvalDecision, 'approved');
      if (mode === 'duplicate') {
        assert.equal(view.totals.toolCalls, 2);
        assert.deepEqual(tools.map(t => [t.toolCallId, t.execution, t.isError]), [
          ['proposal', 'returned', false], ['proposal', 'not_started', true],
        ]);
        assert.equal(tools[0]?.outputChars, 'result'.length);
        assert.equal(typeof tools[0]?.executionMs, 'number');
        assert.equal(tools[1]?.approvalId, null);
        assert.equal(tools[1]?.executionMs, null);
      } else if (mode === 'failure') {
        assert.equal(tools[0]?.execution, 'execution_error');
        assert.equal(typeof tools[0]?.executionMs, 'number');
      } else {
        assert.equal(outcome.status, 'cancelled');
        assert.equal(tools[0]?.execution, mode === 'stopped' ? 'not_started' : 'unknown');
        assert.equal(tools[0]?.executionMs, null);
        assert.equal(tools[0]?.returnToJournalMs, null);
      }
      assert.equal(view.totals.toolFailures, mode === 'failure' ? 1 : 0);
      assert.equal(view.totals.toolsNotStarted, mode === 'duplicate' || mode === 'stopped' ? 1 : 0);
    } finally {
      unblock();
      await runtime.close();
      trace.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
