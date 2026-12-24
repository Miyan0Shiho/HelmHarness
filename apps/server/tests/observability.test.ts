import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { Provider, ProviderEvent, ProviderRequest, StoredRuntimeEvent } from '@helmharness/runtime';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { buildSessionObservability } from '../src/observability/index.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForIdle(service: ReturnType<typeof createHarnessService>, sessionId: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await service.getSession({ sessionId });
    if (view.activity.kind === 'idle') return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for idle session');
}

test('M5 observability: tracks provider actual vs estimated vs missing usage, cache hits, independent tool targets, auto-compaction, and memory hits vs injection vs citation', async () => {
  const root = makeTempDir('helm-obs-');
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(workspace, 'target.txt'), 'alpha line\nbeta line\n', 'utf8');

  const db = await openHarnessStore({ dataDir });
  const settings = new SettingsStore({ dataDir, environment: {} });
  let stepIndex = 0;

  const provider: Provider = {
    id: 'controlled-obs-provider',
    async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
      // Compaction summary call (no tools)
      if (request.tools.length === 0) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: 'Compact summary: target.txt contains alpha line and beta line; retry succeeded.',
            reasoning: '',
            toolCalls: [],
            finishReason: 'stop',
          },
          usage: { promptTokens: 320, completionTokens: 25, totalTokens: 345 },
        };
        return;
      }

      stepIndex += 1;
      if (stepIndex === 1) {
        // Step 1: provider reports actual usage with cache hit/miss; invokes read_file on missing file (fails)
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: 'Try missing file first.',
            toolCalls: [{ id: 'tc-fail', name: 'read_file', argumentsJson: JSON.stringify({ path: 'missing.txt' }) }],
            finishReason: 'tool_calls',
          },
          usage: {
            promptTokens: 200,
            completionTokens: 40,
            totalTokens: 240,
            cachedPromptTokens: 120,
            cacheMissPromptTokens: 80,
          },
        };
        return;
      }
      if (stepIndex === 2) {
        // Step 2: provider omits usage (usage: null -> local estimated provenance); retries read_file on real file
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: 'Retry with target.txt.',
            toolCalls: [{ id: 'tc-retry', name: 'read_file', argumentsJson: JSON.stringify({ path: 'target.txt' }) }],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }
      // Step 3: final answer with citation tag
      yield {
        type: 'turn',
        message: {
          role: 'assistant',
          content: 'Verified target.txt successfully.',
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
        },
        usage: {
          promptTokens: 260,
          completionTokens: 30,
          totalTokens: 290,
          cachedPromptTokens: 130,
          cacheMissPromptTokens: 130,
        },
      };
    },
  };

  const service = createHarnessService({
    store: db.store,
    settings,
    dataDir,
    defaultWorkspace: workspace,
    providerFactory: () => provider,
    memory: {
      initialConfig: { enabled: true },
      modelFactory: () => ({
        async complete(req) {
          if (req.system.includes('rollout_summary')) {
            return JSON.stringify({ rollout_slug: 'obs-seed', rollout_summary: 'Always use deterministic checks.' });
          }
          const m = /## rollout_summaries\/([^\n]+)\nthread_id=([^\n]+)/.exec(req.user);
          const pointer = m ? `- rollout_summaries/${m[1]} — deterministic checks; thread_id=${m[2]}` : '';
          return `v1\n\n## User Profile\n\n## User preferences\n- Prefer deterministic checks in this repository.\n\n## General Tips\n\n## What's in Memory\n${pointer}\n`;
        },
      }),
    },
  });
  const app = createHttpServer({ service });

  try {
    // Seed a note and consolidate so a real memory summary is injected into the next run
    const scope = service.memory.scopeForCwd(workspace);
    service.memory.addNote({
      kind: 'remember',
      text: 'Prefer deterministic checks in this repository.',
      scope,
    });
    await service.memory.consolidate({ forceIdle: true, scope });

    const created = await service.createSession({ cwd: workspace, title: 'Obs test' });
    const submitted = await service.submit({
      sessionId: created.sessionId,
      requestId: 'req-obs-1',
      text: 'Read target.txt and verify.',
    });
    await waitForIdle(service, created.sessionId);

    const res = await app.inject({
      method: 'GET',
      url: `/api/sessions/${created.sessionId}/observability`,
      headers: { host: '127.0.0.1:4317' },
    });
    assert.equal(res.statusCode, 200);
    const view = res.json();
    assert.equal(view.runs.length, 1);

    const run = view.runs[0];
    assert.equal(run.runId, submitted.run.runId);
    assert.equal(run.status, 'completed');
    assert.equal(run.finishReason, 'stop');
    assert.equal(run.totals.modelCalls, 3);
    assert.equal(run.totals.providerReportedCalls, 2);
    assert.equal(run.totals.estimatedOnlyCalls, 1);
    assert.equal(run.totals.missingUsageCalls, 0);
    assert.equal(run.totals.providerPromptTokens, 460);
    assert.equal(run.totals.providerCompletionTokens, 70);
    assert.equal(run.totals.providerCachedPromptTokens, 250);
    assert.ok(run.totals.cacheHitRate !== null && Math.abs(run.totals.cacheHitRate - 250 / 460) < 0.001);

    // Step breakdown checks
    assert.equal(run.modelCalls[0].usageSource, 'provider');
    assert.equal(run.modelCalls[1].usageSource, 'estimated');
    assert.equal(run.modelCalls[1].providerUsage, null);
    assert.ok(run.modelCalls[1].estimatedInputTokens > 0);
    assert.ok(run.modelCalls[0].contextBreakdown !== null);
    assert.ok(run.modelCalls[0].contextBreakdown.toolTokens > 0);
    assert.ok(run.modelCalls[0].contextBreakdown.memoryTokens > 0);

    // The two proposals address different files and have no retry link.
    assert.equal(run.totals.toolCalls, 2);
    assert.equal(run.totals.toolFailures, 1);
    assert.equal(run.totals.toolRetries, 0);
    assert.equal(run.tools[0].isError, true);
    assert.equal(run.tools[0].isRetry, false);
    assert.equal(run.tools[1].isError, false);
    assert.equal(run.tools[1].isRetry, false);
    assert.equal(run.tools[1].retryOfToolCallId, null);
    assert.equal(run.tools[1].execution, 'returned');
    assert.equal(typeof run.tools[1].executionMs, 'number');
    assert.equal(typeof run.tools[1].returnToJournalMs, 'number');

    // Memory distinction: injected >= 1, citation == 0 (never conflates injection with model adoption)
    assert.equal(run.memory.injectionCount, 1);
    assert.equal(run.memory.searchHits, 0);
    assert.equal(run.memory.citationCount, 0);
    assert.match(run.memory.adoptionBoundaryNote, /不推断模型采纳/);

    // Single-run endpoint
    const single = await app.inject({
      method: 'GET',
      url: `/api/sessions/${created.sessionId}/observability/runs/${submitted.run.runId}`,
      headers: { host: '127.0.0.1:4317' },
    });
    assert.equal(single.statusCode, 200);
    assert.equal(single.json().runId, submitted.run.runId);
  } finally {
    await app.close();
    await service.close();
    db.close();
  }
});

test('M5 observability: classifies legacy events without usage or budget as missing', () => {
  const legacyEvents: StoredRuntimeEvent[] = [
    {
      seq: 1,
      event: {
        id: 'e1',
        at: 1000,
        sessionId: 's1',
        runId: 'r1',
        type: 'run.status',
        status: 'running',
        reason: 'submitted',
        error: null,
        finishReason: null,
      },
    },
    {
      seq: 2,
      event: {
        id: 'e2',
        at: 1100,
        sessionId: 's1',
        runId: 'r1',
        type: 'message.assistant',
        message: { role: 'assistant', content: 'legacy reply', reasoning: '', toolCalls: [], finishReason: 'stop' },
        usage: null,
      },
    },
    {
      seq: 3,
      event: {
        id: 'e3',
        at: 1200,
        sessionId: 's1',
        runId: 'r1',
        type: 'run.status',
        status: 'completed',
        reason: 'completed',
        error: null,
        finishReason: 'stop',
      },
    },
  ];
  const view = buildSessionObservability({
    sessionId: 's1',
    events: legacyEvents,
    memoryAudit: null,
    lastPipelineReport: null,
    hooks: [],
    now: 2000,
  });
  assert.equal(view.totals.missingUsageCalls, 1);
  assert.equal(view.totals.providerReportedCalls, 0);
  assert.equal(view.totals.estimatedOnlyCalls, 0);
  assert.equal(view.runs[0]?.modelCalls[0]?.usageSource, 'missing');
});

test('M5: link refused or cancelled approvals even when no tool execution started', () => {
  const events: StoredRuntimeEvent[] = [];
  for (const [n, decision] of (['denied', 'cancelled'] as const).entries()) {
    const base = { sessionId: 's', runId: 'r' + n, at: 50, toolName: 'edit' };
    const approvalId = 'approval-' + n;
    // Reusing a call ID across runs must not transfer the decision to an unrelated run.
    const toolCallId = 'same-id';
    const message = { role: 'tool' as const, toolCallId, isError: true, content: 'Not executed' };
    events.push(
      { seq: n * 3 + 1, event: { ...base, id: 'q' + n, type: 'approval.requested', approvalId, toolCallId, input: {} } },
      { seq: n * 3 + 2, event: { ...base, id: 'a' + n, type: 'approval.resolved', approvalId, decision, reason: null } },
      { seq: n * 3 + 3, event: n === 0
        ? { ...base, id: 't0', type: 'tool.finished', message }
        : { ...base, id: 't1', type: 'tool.subcall.finished', message, parentToolCallId: 'parent' } },
    );
  }
  const view = buildSessionObservability({
    sessionId: 's', events, memoryAudit: null, lastPipelineReport: null, hooks: [], now: 100,
  });
  const tools = view.runs.flatMap(r => r.tools);
  assert.deepEqual(tools.map(t => t.approvalId), ['approval-0', 'approval-1']);
  assert.deepEqual(tools.map(t => t.approvalDecision), ['denied', 'cancelled']);
  assert.ok(tools.every(t => t.isError && t.startedAt === null && t.durationMs === null));
  assert.equal(tools[1]?.parentToolCallId, 'parent');
  assert.deepEqual(tools.map(t => t.execution), ['denied', 'cancelled']);
  assert.ok(tools.every(t => !t.isRetry && t.retryOfToolCallId === null));
});
