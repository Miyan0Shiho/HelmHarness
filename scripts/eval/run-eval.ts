import { reportFile, revision, saveReport } from './evidence.ts';
import {
  callsMatch, carriedFact, comparisonsComplete, readAnswer, readFixture, readPlan, recoveryAnswer,
  scenarioMetrics, type ReadMode,
} from './controlled-checks.ts';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Provider, ProviderEvent, ProviderRequest } from '../../packages/runtime/dist/index.js';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { CheckpointError } from '../../apps/server/src/checkpoints/types.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import type { MemoryModel } from '../../apps/server/src/memory/index.ts';
import type {
  EvalComparisonResult,
  EvalReport,
  EvalScenarioResult,
} from './types.ts';

async function waitForIdle(
  service: ReturnType<typeof createHarnessService>,
  sessionId: string,
  autoApprove = true,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const approved = new Set<string>();
  while (Date.now() < deadline) {
    const view = await service.getSession({ sessionId });
    if (!autoApprove && view.approvals.length) {
      // A blocking hook must settle before approval. Never approve a failed guard.
      return;
    }
    if (autoApprove) {
      for (const req of view.approvals) {
        if (!approved.has(req.approvalId)) {
          approved.add(req.approvalId);
          await service.approve({ approvalId: req.approvalId, decision: 'approve' });
        }
      }
    }
    if (view.activity.kind === 'idle') return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for idle session ' + sessionId);
}

function emptyMetrics(): EvalScenarioResult['metrics'] {
  return {
    modelCalls: 0,
    toolCalls: 0,
    toolFailures: 0,
    toolRetries: 0,
    estimatedInputTokens: 0,
    providerTotalTokens: null,
    compactionCount: 0,
    memoryInjectedCount: 0,
    memoryCitations: 0,
  };
}

async function evalToolSelection(): Promise<EvalScenarioResult> {
  const started = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'helm-eval-tools-'));
  const workspace = join(root, 'ws');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(workspace, 'config.ts'), 'export const PORT = 3000;\n', 'utf8');

  let step = 0;
  const provider: Provider = {
    id: 'eval-controlled',
    async *stream(): AsyncIterable<ProviderEvent> {
      step += 1;
      if (step === 1) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: 'Read config.ts before editing.',
            toolCalls: [{ id: 'ev-1', name: 'read_file', argumentsJson: JSON.stringify({ path: 'config.ts' }) }],
            finishReason: 'tool_calls',
          },
          usage: { promptTokens: 180, completionTokens: 28, totalTokens: 208 },
        };
        return;
      }
      if (step === 2) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: 'Apply exact edit to PORT.',
            toolCalls: [{
              id: 'ev-2',
              name: 'edit',
              argumentsJson: JSON.stringify({ path: 'config.ts', oldText: 'PORT = 3000', newText: 'PORT = 4317' }),
            }],
            finishReason: 'tool_calls',
          },
          usage: { promptTokens: 240, completionTokens: 35, totalTokens: 275 },
        };
        return;
      }
      yield {
        type: 'turn',
        message: { role: 'assistant', content: 'Updated PORT to 4317.', reasoning: '', toolCalls: [], finishReason: 'stop' },
        usage: { promptTokens: 290, completionTokens: 15, totalTokens: 305 },
      };
    },
  };

  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir,
    defaultWorkspace: workspace,
    providerFactory: () => provider,
  });

  try {
    const s = await service.createSession({ cwd: workspace, title: 'eval-tools' });
    await service.submit({ sessionId: s.sessionId, requestId: 'req-1', text: 'Update PORT to 4317 in config.ts.' });
    await waitForIdle(service, s.sessionId, true);
    const content = readFileSync(join(workspace, 'config.ts'), 'utf8');
    const obs = await service.getObservability({ sessionId: s.sessionId });
    const exact = content === 'export const PORT = 4317;\n';
    const passed = exact && obs.totals.toolFailures === 0 && callsMatch(obs.runs, [
      { id: 'ev-1', name: 'read_file' }, { id: 'ev-2', name: 'edit', approved: true },
    ]);
    return {
      id: 'tool_selection_edit_verify',
      category: 'tool_selection',
      description: 'Read target file, perform approved exact edit, verify on-disk result',
      status: passed ? 'passed' : 'failed',
      expectedBehavior: 'read_file followed by approved edit producing exactly the expected configuration',
      actualOutcome: `exact=${exact} toolCalls=${obs.totals.toolCalls}`,
      durationMs: Date.now() - started,
      metrics: scenarioMetrics(obs),
      failureSample: passed ? null : `Unexpected file content: ${content}`,
    };
  } finally {
    await service.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function evalCompactionContinuation(): Promise<EvalScenarioResult> {
  const started = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'helm-eval-compact-'));
  const workspace = join(root, 'ws');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const canary = 'CANARY-EVAL-9472';
  let sawSummaryInContinuation = false;
  let summaries = 0;
  const provider: Provider = {
    id: 'eval-compact-provider',
    async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
      if (request.tools.length === 0) {
        summaries++;
        const supplied = request.messages.some(m => m.content.includes(canary));
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: supplied ? `Summary: key token is ${canary}. Earlier filler omitted.` : 'Missing summary input.',
            reasoning: '',
            toolCalls: [],
            finishReason: 'stop',
          },
          usage: { promptTokens: 400, completionTokens: 20, totalTokens: 420 },
        };
        return;
      }
      if (carriedFact(request.messages, canary, true)) {
        sawSummaryInContinuation = true;
        yield {
          type: 'turn',
          message: { role: 'assistant', content: `Recovered ${canary} from compacted summary.`, reasoning: '', toolCalls: [], finishReason: 'stop' },
          usage: { promptTokens: 160, completionTokens: 16, totalTokens: 176 },
        };
        return;
      }
      yield {
        type: 'turn',
        message: { role: 'assistant', content: 'Acknowledged batch: ' + 'x'.repeat(240), reasoning: '', toolCalls: [], finishReason: 'stop' },
        usage: { promptTokens: 300, completionTokens: 80, totalTokens: 380 },
      };
    },
  };

  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir,
    defaultWorkspace: workspace,
    providerFactory: () => provider,
  });

  try {
    const s = await service.createSession({ cwd: workspace, title: 'eval-compact' });
    await service.submit({ sessionId: s.sessionId, requestId: 'c1', text: `Remember secret ${canary}. ` + 'detail '.repeat(120) });
    await waitForIdle(service, s.sessionId);
    await service.submit({ sessionId: s.sessionId, requestId: 'c2', text: 'Second turn filler. ' + 'more '.repeat(120) });
    await waitForIdle(service, s.sessionId);
    await service.submit({ sessionId: s.sessionId, requestId: 'c3', text: 'Third turn filler. ' + 'extra '.repeat(120) });
    await waitForIdle(service, s.sessionId);
    await service.submit({ sessionId: s.sessionId, requestId: 'c4', text: 'Fourth turn filler. ' + 'data '.repeat(120) });
    await waitForIdle(service, s.sessionId);

    await service.compact({ sessionId: s.sessionId, requestId: 'compact-1' });
    await waitForIdle(service, s.sessionId);

    await service.submit({ sessionId: s.sessionId, requestId: 'c5', text: 'What was the secret canary?' });
    await waitForIdle(service, s.sessionId);

    const view = await service.getSession({ sessionId: s.sessionId });
    const obs = await service.getObservability({ sessionId: s.sessionId });
    const lastMsg = view.messages.at(-1);
    const passed = view.checkpoint !== null
      && view.checkpoint.estimatedTokensAfter < view.checkpoint.estimatedTokensBefore
      && view.checkpoint.summary.includes(canary) && summaries === 1 && sawSummaryInContinuation
      && obs.runs.length === 5 && obs.runs.every(run => run.status === 'completed' && !run.tools.length)
      && lastMsg?.role === 'assistant'
      && lastMsg.content.includes(canary);

    return {
      id: 'compaction_continuation_recall',
      category: 'compaction',
      description: 'Manual compaction shrinks projected tokens while preserving key fact for post-compaction continuation',
      status: passed ? 'passed' : 'failed',
      expectedBehavior: 'Checkpoint shrinks tokens and continuation recalls CANARY-EVAL-9472 without re-reading',
      actualOutcome: `checkpoint=${view.checkpoint ? `${view.checkpoint.estimatedTokensBefore}->${view.checkpoint.estimatedTokensAfter}` : 'none'} sawSummary=${String(sawSummaryInContinuation)}`,
      durationMs: Date.now() - started,
      metrics: scenarioMetrics(obs),
      failureSample: passed ? null : 'Compaction did not shrink or continuation missed canary.',
    };
  } finally {
    await service.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function evalMemoryScenarioAndComparison(): Promise<{
  scenario: EvalScenarioResult;
  comparison: EvalComparisonResult;
}> {
  const started = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'helm-eval-mem-'));
  const workspace = join(root, 'ws');
  const dataDirOn = join(root, 'data-on');
  const dataDirOff = join(root, 'data-off');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDirOn, { recursive: true });
  mkdirSync(dataDirOff, { recursive: true });

  let memoryAuxCalls = 0;
  const seed = 'Keep kernel independent, allow frontend reuse.';
  const summary = 'Kernel must remain independent. Frontend may reuse DSH packages.';
  const absent = 'No prior project boundary found in context.';
  let extracted = false;
  let consolidated = false;
  const memModel: MemoryModel = {
    async complete(req) {
      memoryAuxCalls += 1;
      if (req.system.includes('rollout_summary')) {
        extracted = req.user.includes(seed);
        return JSON.stringify({
          rollout_slug: 'boundary-rule',
          rollout_summary: extracted ? summary : '',
        });
      }
      const m = /## rollout_summaries\/([^\n]+)\nthread_id=([^\n]+)/.exec(req.user);
      consolidated = !!m && req.user.includes(summary);
      if (!consolidated) throw new Error('Missing controlled stage-one source.');
      const pointer = m ? `- rollout_summaries/${m[1]} — kernel independent + frontend reuse; thread_id=${m[2]}` : '';
      return `v1\n\n## User Profile\n\n## User preferences\n- Keep kernel independent.\n- Allow frontend reuse of DSH packages.\n\n## General Tips\n\n## What's in Memory\n${pointer}\n`;
    },
  };

  const makeProvider = (): Provider => ({
    id: 'eval-mem-provider',
    async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
      const kernel = req.instructions.includes('Keep kernel independent');
      const frontend = req.instructions.includes('Allow frontend reuse');
      const content = kernel && frontend
        ? 'Both boundaries apply: independent kernel + DSH frontend reuse.'
        : kernel || frontend ? 'Incomplete prior project boundary.' : absent;
      yield {
        type: 'turn',
        message: { role: 'assistant', content, reasoning: '', toolCalls: [], finishReason: 'stop' },
        usage: { promptTokens: Math.ceil(req.instructions.length / 4) + 50, completionTokens: 20, totalTokens: Math.ceil(req.instructions.length / 4) + 70 },
      };
    },
  });

  const dbOn = await openHarnessStore({ dataDir: dataDirOn });
  const dbOff = await openHarnessStore({ dataDir: dataDirOff });
  const svcOn = createHarnessService({
    store: dbOn.store,
    settings: new SettingsStore({ dataDir: dataDirOn, environment: {} }),
    dataDir: dataDirOn,
    defaultWorkspace: workspace,
    providerFactory: makeProvider,
    memory: { initialConfig: { enabled: true }, modelFactory: () => memModel },
  });
  const svcOff = createHarnessService({
    store: dbOff.store,
    settings: new SettingsStore({ dataDir: dataDirOff, environment: {} }),
    dataDir: dataDirOff,
    defaultWorkspace: workspace,
    providerFactory: makeProvider,
    memory: { initialConfig: { enabled: false }, modelFactory: () => memModel },
  });

  try {
    // Seed session in both
    const seedOn = await svcOn.createSession({ cwd: workspace, title: 'seed' });
    await svcOn.submit({ sessionId: seedOn.sessionId, requestId: 's1', text: seed });
    await waitForIdle(svcOn, seedOn.sessionId);
    await svcOn.memory.consolidate({ forceIdle: true });

    const seedOff = await svcOff.createSession({ cwd: workspace, title: 'seed' });
    await svcOff.submit({ sessionId: seedOff.sessionId, requestId: 's1', text: seed });
    await waitForIdle(svcOff, seedOff.sessionId);

    // Follow-up session in ON vs OFF
    const tOnStart = Date.now();
    const followOn = await svcOn.createSession({ cwd: workspace, title: 'follow-on' });
    await svcOn.submit({ sessionId: followOn.sessionId, requestId: 'f1', text: 'What are the architecture boundaries?' });
    await waitForIdle(svcOn, followOn.sessionId);
    const tOnMs = Date.now() - tOnStart;
    const viewOn = await svcOn.getSession({ sessionId: followOn.sessionId });
    const obsOn = await svcOn.getObservability({ sessionId: followOn.sessionId });

    const tOffStart = Date.now();
    const followOff = await svcOff.createSession({ cwd: workspace, title: 'follow-off' });
    await svcOff.submit({ sessionId: followOff.sessionId, requestId: 'f1', text: 'What are the architecture boundaries?' });
    await waitForIdle(svcOff, followOff.sessionId);
    const tOffMs = Date.now() - tOffStart;
    const viewOff = await svcOff.getSession({ sessionId: followOff.sessionId });
    const obsOff = await svcOff.getObservability({ sessionId: followOff.sessionId });

    const onOk = viewOn.messages.at(-1)?.content.includes('Both boundaries apply') === true;
    const offOk = viewOff.messages.at(-1)?.content.includes('Both boundaries apply') === true;

    // Verify the next provider projection as well as deletion from storage.
    const removed = svcOn.memory.deleteOutput(seedOn.sessionId);
    const afterDelete = await svcOn.createSession({ cwd: workspace, title: 'after-delete' });
    await svcOn.submit({ sessionId: afterDelete.sessionId, requestId: 'd1', text: 'What are the architecture boundaries?' });
    await waitForIdle(svcOn, afterDelete.sessionId);
    const afterView = await svcOn.getSession({ sessionId: afterDelete.sessionId });
    const afterObs = await svcOn.getObservability({ sessionId: afterDelete.sessionId });
    const deletedRemoved = removed !== null && svcOn.memory.listOutputs().length === 0
      && afterView.messages.at(-1)?.content === absent && afterObs.memory.injectionCount === 0;

    const passed = extracted && consolidated && memoryAuxCalls === 2 && onOk && !offOk && deletedRemoved
      && viewOff.messages.at(-1)?.content === absent && obsOn.memory.injectionCount === 1 && obsOff.memory.injectionCount === 0
      && [obsOn, obsOff, afterObs].every(o => o.totals.modelCalls === 1 && callsMatch(o.runs, []));

    const scenario: EvalScenarioResult = {
      id: 'memory_cross_session_boundary_and_delete',
      category: 'memory',
      description: 'Cross-session recall of dual boundaries when memory is enabled, plus deletion propagation',
      status: passed ? 'passed' : 'failed',
      expectedBehavior: 'Memory-on recalls dual boundaries; memory-off misses; deletion removes output',
      actualOutcome: `onOk=${onOk} offOk=${offOk} deletedRemoved=${deletedRemoved} extracted=${extracted} consolidated=${consolidated} auxCalls=${memoryAuxCalls}`,
      durationMs: Date.now() - started,
      metrics: scenarioMetrics(obsOn),
      failureSample: passed ? null : 'Memory boundary retention or deletion check failed.',
    };

    const comparison: EvalComparisonResult = {
      id: 'memory_on_vs_off',
      title: 'Long-term memory enabled vs disabled (cross-session boundary recall)',
      hypothesis: 'Enabling M1 restores cross-session project boundaries at the cost of extra prompt tokens and offline Phase 1/2 consolidation calls.',
      baseline: {
        label: 'memory_off',
        succeeded: offOk,
        modelCalls: obsOff.totals.modelCalls,
        toolCalls: obsOff.totals.toolCalls,
        estimatedInputTokens: obsOff.totals.estimatedInputTokens,
        extraAuxiliaryCalls: 0,
        durationMs: tOffMs,
        notes: `Memory disabled. Observed ${obsOff.memory.injectionCount} injections.`,
      },
      treatment: {
        label: 'memory_on',
        succeeded: onOk,
        modelCalls: obsOn.totals.modelCalls,
        toolCalls: obsOn.totals.toolCalls,
        estimatedInputTokens: obsOn.totals.estimatedInputTokens,
        extraAuxiliaryCalls: memoryAuxCalls,
        durationMs: tOnMs,
        notes: `Memory enabled. Observed ${obsOn.memory.injectionCount} injections and ${memoryAuxCalls} auxiliary calls.`,
      },
      delta: {
        estimatedInputTokens: obsOn.totals.estimatedInputTokens - obsOff.totals.estimatedInputTokens,
        modelCalls: obsOn.totals.modelCalls - obsOff.totals.modelCalls,
        extraAuxiliaryCalls: memoryAuxCalls,
      },
      verdict: passed ? 'mixed_tradeoff' : 'inconclusive',
      takeaway: passed ? 'Only the enabled follow-up received both facts. Deletion removed them from the next request.'
        : 'The source, follow-up or deletion evidence could not be verified.',
    };

    return { scenario, comparison };
  } finally {
    await svcOn.close();
    await svcOff.close();
    dbOn.close();
    dbOff.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function evalCodeModeAndComparison(): Promise<{
  scenario: EvalScenarioResult;
  batchComparison: EvalComparisonResult;
  smallTaskComparison: EvalComparisonResult;
}> {
  const started = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'helm-eval-codemode-'));
  const workspace = join(root, 'ws');
  mkdirSync(workspace, { recursive: true });
  for (let i = 1; i <= 8; i += 1) {
    writeFileSync(join(workspace, `mod-${i}.ts`), readFixture(i), 'utf8');
  }

  async function runVariant(mode: ReadMode) {
    const dataDir = join(root, 'data-' + mode);
    mkdirSync(dataDir, { recursive: true });
    let step = 0;
    const plan = readPlan(mode);
    const provider: Provider = {
      id: 'eval-cm-provider',
      async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
        const call = plan.proposals[step++];
        const answer = call ? '' : readAnswer(mode, request.messages);
        yield { type: 'turn', usage: null, message: {
          role: 'assistant', content: answer ?? 'Missing read evidence.', reasoning: '',
          toolCalls: call ? [call] : [], finishReason: call ? 'tool_calls' : 'stop',
        } };
      },
    };
    const db = await openHarnessStore({ dataDir });
    const service = createHarnessService({
      store: db.store,
      settings: new SettingsStore({ dataDir, environment: {} }),
      dataDir,
      defaultWorkspace: workspace,
      providerFactory: () => provider,
    });
    const t0 = Date.now();
    try {
      const s = await service.createSession({ cwd: workspace, title: mode });
      await service.submit({ sessionId: s.sessionId, requestId: 'r1', text: 'Find TODO' });
      await waitForIdle(service, s.sessionId);
      const obs = await service.getObservability({ sessionId: s.sessionId });
      const view = await service.getSession({ sessionId: s.sessionId });
      const last = view.messages.at(-1);
      const answer = readAnswer(mode, view.messages);
      const succeeded = answer !== null && last?.role === 'assistant' && last.content === answer
        && callsMatch(obs.runs, plan.calls) && step === plan.proposals.length + 1 && step === obs.totals.modelCalls;
      return { obs, succeeded, durationMs: Date.now() - t0 };
    } finally {
      await service.close();
      db.close();
    }
  }

  try {
    const cmBatch = await runVariant('code_mode_batch');
    const dirBatch = await runVariant('direct_batch');
    const cmSmall = await runVariant('code_mode_small');
    const dirSmall = await runVariant('direct_small');

    const batchSteps = cmBatch.obs.totals.modelCalls - dirBatch.obs.totals.modelCalls;
    const batchTokens = cmBatch.obs.totals.estimatedInputTokens - dirBatch.obs.totals.estimatedInputTokens;
    const batchOk = cmBatch.succeeded && dirBatch.succeeded && cmBatch.obs.totals.subcalls === 8 && batchSteps < 0;
    const smallOk = cmSmall.succeeded && dirSmall.succeeded && cmSmall.obs.totals.subcalls === 1;
    const passed = batchOk && smallOk;

    const scenario: EvalScenarioResult = {
      id: 'code_mode_batch_filtering',
      category: 'code_mode',
      description: 'QuickJS run_code filters 8 files via Runtime subcalls and returns only matching filenames',
      status: passed ? 'passed' : 'failed',
      expectedBehavior: '8 audited subcalls, outer tool returns filtered hit list, fewer model steps than sequential reads',
      actualOutcome: `subcalls=${cmBatch.obs.totals.subcalls} cmSteps=${cmBatch.obs.totals.modelCalls} directSteps=${dirBatch.obs.totals.modelCalls} batchOk=${batchOk} smallOk=${smallOk}`,
      durationMs: Date.now() - started,
      metrics: scenarioMetrics(cmBatch.obs),
      failureSample: passed ? null : 'Direct or Code Mode receipt, filtered output or step count did not match.',
    };

    const batchComparison: EvalComparisonResult = {
      id: 'code_mode_vs_direct_batch',
      title: 'Code Mode (8-file filtering) vs direct sequential read_file calls',
      hypothesis: 'Filtering 8 noisy files inside QuickJS reduces model steps and cumulative estimated input tokens.',
      baseline: {
        label: 'direct_sequential_8_files',
        succeeded: dirBatch.succeeded,
        modelCalls: dirBatch.obs.totals.modelCalls,
        toolCalls: dirBatch.obs.totals.toolCalls,
        estimatedInputTokens: dirBatch.obs.totals.estimatedInputTokens,
        extraAuxiliaryCalls: 0,
        durationMs: dirBatch.durationMs,
        notes: 'Sequential reads expose individual file bodies to the controlled provider.',
      },
      treatment: {
        label: 'code_mode_batch_8_files',
        succeeded: cmBatch.succeeded,
        modelCalls: cmBatch.obs.totals.modelCalls,
        toolCalls: cmBatch.obs.totals.toolCalls,
        estimatedInputTokens: cmBatch.obs.totals.estimatedInputTokens,
        extraAuxiliaryCalls: 0,
        durationMs: cmBatch.durationMs,
        notes: `Observed ${cmBatch.obs.totals.subcalls} nested reads. The provider checks for a filtered result and no raw file text.`,
      },
      delta: {
        estimatedInputTokens: batchTokens,
        modelCalls: batchSteps,
        extraAuxiliaryCalls: 0,
      },
      verdict: !batchOk ? 'inconclusive' : batchTokens < 0 ? 'improved' : 'mixed_tradeoff',
      takeaway: batchOk ? `The controlled batch changed model calls by ${batchSteps} and estimated input tokens by ${batchTokens}.`
        : 'One or both batch arms lacked the required execution or output evidence.',
    };

    const smallTokenDelta = cmSmall.obs.totals.estimatedInputTokens - dirSmall.obs.totals.estimatedInputTokens;
    const smallStepDelta = cmSmall.obs.totals.modelCalls - dirSmall.obs.totals.modelCalls;

    const smallTaskComparison: EvalComparisonResult = {
      id: 'code_mode_vs_direct_single_file',
      title: 'Code Mode vs direct read_file on a single small lookup (honest overhead case)',
      hypothesis: 'For a trivial single-file read, wrapping in QuickJS adds WASM startup latency without reducing model steps.',
      baseline: {
        label: 'direct_single_read',
        succeeded: dirSmall.succeeded,
        modelCalls: dirSmall.obs.totals.modelCalls,
        toolCalls: dirSmall.obs.totals.toolCalls,
        estimatedInputTokens: dirSmall.obs.totals.estimatedInputTokens,
        extraAuxiliaryCalls: 0,
        durationMs: dirSmall.durationMs,
        notes: 'Direct read_file on the matching file.',
      },
      treatment: {
        label: 'code_mode_single_read',
        succeeded: cmSmall.succeeded,
        modelCalls: cmSmall.obs.totals.modelCalls,
        toolCalls: cmSmall.obs.totals.toolCalls,
        estimatedInputTokens: cmSmall.obs.totals.estimatedInputTokens,
        extraAuxiliaryCalls: 0,
        durationMs: cmSmall.durationMs,
        notes: 'One outer call wraps one read. Wall times are single samples.',
      },
      delta: {
        estimatedInputTokens: smallTokenDelta,
        modelCalls: smallStepDelta,
        extraAuxiliaryCalls: 0,
      },
      verdict: !smallOk ? 'inconclusive' : smallTokenDelta < 0 ? 'mixed_tradeoff' : 'degraded_or_overhead',
      takeaway: smallOk ? `Wrapping one read changed model calls by ${smallStepDelta} and estimated input tokens by ${smallTokenDelta}.`
        : 'One or both single-file arms lacked the required execution or output evidence.',
    };

    return { scenario, batchComparison, smallTaskComparison };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function evalLongTaskFaultRecovery(): Promise<EvalScenarioResult> {
  const started = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'helm-eval-recovery-'));
  const workspace = join(root, 'ws');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(workspace, 'notes.txt'), 'ok-recovery\n', 'utf8');

  let step = 0;
  const provider: Provider = {
    id: 'eval-recovery-provider',
    async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
      step += 1;
      if (step === 1) {
        yield {
          type: 'turn',
          message: { role: 'assistant', content: '', reasoning: '', toolCalls: [{ id: 'r-fail', name: 'read_file', argumentsJson: JSON.stringify({ path: 'missing-file.txt' }) }], finishReason: 'tool_calls' },
          usage: null,
        };
        return;
      }
      if (step === 2) {
        yield {
          type: 'turn',
          message: { role: 'assistant', content: '', reasoning: '', toolCalls: [{ id: 'r-ok', name: 'read_file', argumentsJson: JSON.stringify({ path: 'notes.txt' }) }], finishReason: 'tool_calls' },
          usage: null,
        };
        return;
      }
      yield {
        type: 'turn',
        message: { role: 'assistant', content: recoveryAnswer(request.messages) ?? 'Missing recovery evidence.',
          reasoning: '', toolCalls: [], finishReason: 'stop' },
        usage: null,
      };
    },
  };

  let db = await openHarnessStore({ dataDir });
  let service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir,
    defaultWorkspace: workspace,
    providerFactory: () => provider,
  });

  try {
    const s = await service.createSession({ cwd: workspace, title: 'eval-recovery' });
    await service.submit({ sessionId: s.sessionId, requestId: 'rec-1', text: 'Read notes and recover from errors.' });
    await waitForIdle(service, s.sessionId);
    const before = await service.getSession({ sessionId: s.sessionId });
    const beforeObs = await service.getObservability({ sessionId: s.sessionId });
    await service.close();
    db.close();

    // Restart service and verify full durability + observability intact
    db = await openHarnessStore({ dataDir });
    service = createHarnessService({
      store: db.store,
      settings: new SettingsStore({ dataDir, environment: {} }),
      dataDir,
      defaultWorkspace: workspace,
      providerFactory: () => provider,
    });
    const view = await service.getSession({ sessionId: s.sessionId });
    const obs = await service.getObservability({ sessionId: s.sessionId });
    const preserved = isDeepStrictEqual(before.messages, view.messages)
      && isDeepStrictEqual(beforeObs.runs[0]?.tools, obs.runs[0]?.tools);
    const answer = recoveryAnswer(view.messages);
    const last = view.messages.at(-1);
    const passed = preserved && answer !== null && last?.role === 'assistant' && last.content === answer
      && step === 3 && obs.totals.modelCalls === 3 && obs.totals.toolFailures === 1 && obs.totals.toolRetries === 0
      && callsMatch(obs.runs, [
        { id: 'r-fail', name: 'read_file', execution: 'execution_error' },
        { id: 'r-ok', name: 'read_file' },
      ]);

    return {
      id: 'long_task_fault_and_restart_recovery',
      category: 'long_task_recovery',
      description: 'Recovery by reading a different file, with history and execution evidence preserved across restart',
      status: passed ? 'passed' : 'failed',
      expectedBehavior: 'One missing file, one independent successful read, no retry ancestry and unchanged receipts after restart',
      actualOutcome: `failures=${obs.totals.toolFailures} retries=${obs.totals.toolRetries} messages=${view.messages.length} preserved=${preserved}`,
      durationMs: Date.now() - started,
      metrics: scenarioMetrics(obs),
      failureSample: passed ? null : 'Recovery, tool attribution or restart evidence did not match.',
    };
  } finally {
    await service.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function evalHooksScenario(): Promise<EvalScenarioResult> {
  const started = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'helm-eval-hooks-'));
  const workspace = join(root, 'ws');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  let step = 0;
  const provider: Provider = {
    id: 'eval-hooks-provider',
    async *stream(): AsyncIterable<ProviderEvent> {
      step += 1;
      if (step === 1) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: '',
            toolCalls: [
              { id: 'hk-1', name: 'write_file', argumentsJson: JSON.stringify({ path: 'blocked.txt', content: 'no' }) },
              { id: 'hk-2', name: 'run_code', argumentsJson: JSON.stringify({ code: "try { await tools.write_file({ path: 'sub-blocked.txt', content: 'no' }); } catch (e) { return String(e); }" }) },
            ],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }
      yield { type: 'turn', message: { role: 'assistant', content: 'Hook checks complete.', reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
    },
  };

  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir,
    defaultWorkspace: workspace,
    providerFactory: () => provider,
    hooks: {
      initialConfig: {
        enabled: true,
        userRules: [{
          id: 'eval-block-write',
          event: 'PreToolUse',
          toolMatcher: 'write_file',
          command: `printf '{"decision":"block","reason":"eval policy blocks writes"}'`,
          mode: 'sync',
          timeoutMs: 5000,
          enabled: true,
        }],
      },
    },
  });

  try {
    const s = await service.createSession({ cwd: workspace, title: 'eval-hooks' });
    await service.submit({ sessionId: s.sessionId, requestId: 'hk-req', text: 'Attempt writes' });
    await waitForIdle(service, s.sessionId, false);
    const obs = await service.getObservability({ sessionId: s.sessionId });
    const missingShell = obs.hooks.some(h => h.errorMessage?.includes('spawn /bin/sh ENOENT'));
    const blocked = obs.hooks.filter(h => h.hookId === 'eval-block-write' && h.event === 'PreToolUse'
      && h.toolName === 'write_file' && h.outcome === 'blocked' && h.blocked);
    const approvals = await db.store.listPendingApprovals(s.sessionId);
    const passed = !existsSync(join(workspace, 'blocked.txt'))
      && !existsSync(join(workspace, 'sub-blocked.txt'))
      && approvals.length === 0 && obs.totals.hookBlocked === 2 && blocked.length === 2
      && blocked.some(h => h.toolCallId === 'hk-1') && blocked.some(h => h.toolCallId === 'hk-2:sub:1')
      && callsMatch(obs.runs, [
        { id: 'hk-1', name: 'write_file', execution: 'not_started' },
        { id: 'hk-2', name: 'run_code' },
        { id: 'hk-2:sub:1', parent: 'hk-2', name: 'write_file', execution: 'not_started' },
      ]);
    return {
      id: 'hooks_lifecycle_blocking_and_subcalls',
      category: 'hooks',
      description: 'M2 Hooks lifecycle rules on normal tools and Code Mode subcalls',
      status: passed ? 'passed' : 'failed',
      expectedBehavior: 'Same PreToolUse rule blocks write_file and Code Mode subcall with zero disk side effects',
      actualOutcome: `blockedHooks=${obs.totals.hookBlocked} sideEffects=${String(existsSync(join(workspace, 'blocked.txt')) || existsSync(join(workspace, 'sub-blocked.txt')))}`,
      durationMs: Date.now() - started,
      metrics: scenarioMetrics(obs),
      failureSample: passed ? null : missingShell ? 'Hook host could not start /bin/sh' : 'Hook failed to block normal or Code Mode write_file.',
    };
  } finally {
    await service.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function evalFileArtifactsScenario(): Promise<EvalScenarioResult> {
  const started = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'helm-eval-files-'));
  const workspace = join(root, 'ws');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  let step = 0;
  const provider: Provider = {
    id: 'eval-files-provider',
    async *stream(): AsyncIterable<ProviderEvent> {
      step += 1;
      if (step === 1) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: '',
            toolCalls: [{
              id: 'm3-pdf',
              name: 'doc_generate',
              argumentsJson: JSON.stringify({
                format: 'pdf',
                outputPath: 'out/summary.pdf',
                title: 'Eval Summary PDF',
                spec: { title: 'Eval Summary', paragraphs: ['Generated in M6 evaluation suite.'] },
              }),
            }],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }
      yield { type: 'turn', message: { role: 'assistant', content: 'PDF artifact delivered.', reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
    },
  };

  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir,
    defaultWorkspace: workspace,
    providerFactory: () => provider,
  });

  try {
    const s = await service.createSession({ cwd: workspace, title: 'eval-files' });
    await service.submit({ sessionId: s.sessionId, requestId: 'f-req', text: 'Generate summary PDF' });
    await waitForIdle(service, s.sessionId, true, 20_000);
    const artifacts = service.files.listArtifacts(s.sessionId);
    const obs = await service.getObservability({ sessionId: s.sessionId });
    const view = await service.getSession({ sessionId: s.sessionId });
    const error = view.messages.find(m => m.role === 'tool' && m.isError);
    const code = error?.content.match(/^([A-Z_]{3,40}):/)?.[1];
    const artifact = artifacts[0];
    const pdf = artifact ? readFileSync(artifact.filePath) : null;
    const verified = artifact && pdf && artifact.format === 'pdf'
      && pdf.subarray(0, 5).toString() === '%PDF-' && pdf.subarray(-32).includes('%%EOF')
      && pdf.length === artifact.sizeBytes && createHash('sha256').update(pdf).digest('hex') === artifact.sha256
      && readFileSync(join(workspace, 'out', 'summary.pdf')).equals(pdf)
      && artifact.previewPages.length >= 1 && artifact.previewPages.every(page => {
        const png = readFileSync(page);
        return png.length > 32 && png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
          && png.readUInt32BE(16) > 0 && png.readUInt32BE(20) > 0 && png.subarray(-8, -4).toString() === 'IEND';
      });
    const passed = artifacts.length === 1 && verified && !error
      && callsMatch(obs.runs, [{ id: 'm3-pdf', name: 'doc_generate', approved: true }]);
    return {
      id: 'file_processing_and_artifact_delivery',
      category: 'file_artifacts',
      description: 'M3 Approved PDF generation, artifact registration and rendered preview',
      status: passed ? 'passed' : 'failed',
      expectedBehavior: 'Generate PDF artifact with rendered PNG preview page',
      actualOutcome: `artifacts=${artifacts.length} previewPages=${artifacts[0]?.previewPages.length ?? 0}`,
      durationMs: Date.now() - started,
      metrics: scenarioMetrics(obs),
      failureSample: passed ? null : (code ?? 'Artifact delivery or preview rendering failed.'),
    };
  } finally {
    await service.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function evalCheckpointRestoreScenario(): Promise<EvalScenarioResult> {
  const started = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'helm-eval-cp-'));
  const workspace = join(root, 'ws');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(workspace, 'draft.txt'), 'original-uncommitted\n', 'utf8');

  let step = 0;
  const provider: Provider = {
    id: 'eval-cp-provider',
    async *stream(): AsyncIterable<ProviderEvent> {
      step += 1;
      if (step === 1) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: '',
            toolCalls: [{ id: 'cp-e1', name: 'write_file', argumentsJson: JSON.stringify({ path: 'draft.txt', content: 'agent-edited\n' }) }],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }
      yield { type: 'turn', message: { role: 'assistant', content: 'Edited draft.txt.', reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
    },
  };

  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir,
    defaultWorkspace: workspace,
    providerFactory: () => provider,
  });

  try {
    const s = await service.createSession({ cwd: workspace, title: 'eval-cp' });
    await service.submit({ sessionId: s.sessionId, requestId: 'cp-req', text: 'Edit draft.txt' });
    await waitForIdle(service, s.sessionId, true);
    const stages = service.checkpoints.listCheckpoints(s.sessionId, workspace);
    const cpId = stages[0]?.checkpointId ?? '';
    const editedText = readFileSync(join(workspace, 'draft.txt'), 'utf8');
    service.checkpoints.restore({ sessionId: s.sessionId, cwd: workspace, checkpointId: cpId, scope: 'file', path: 'draft.txt' });
    const restoredText = readFileSync(join(workspace, 'draft.txt'), 'utf8');
    // Simulate external edit and confirm conflict protection
    writeFileSync(join(workspace, 'draft.txt'), 'external-user-edit\n', 'utf8');
    let conflictBlocked = false;
    try {
      service.checkpoints.restore({ sessionId: s.sessionId, cwd: workspace, checkpointId: cpId, scope: 'stage' });
    } catch (error) {
      conflictBlocked = error instanceof CheckpointError && error.code === 'CHECKPOINT_CONFLICT' && error.status === 409;
    }
    const obs = await service.getObservability({ sessionId: s.sessionId });
    const passed = editedText === 'agent-edited\n' && restoredText === 'original-uncommitted\n'
      && callsMatch(obs.runs, [{ id: 'cp-e1', name: 'write_file', approved: true }])
      && conflictBlocked
      && readFileSync(join(workspace, 'draft.txt'), 'utf8') === 'external-user-edit\n';
    return {
      id: 'checkpoint_and_safe_file_restore',
      category: 'checkpoint_restore',
      description: 'M4 Pre-edit checkpointing, single-file restore, and external concurrent edit conflict protection',
      status: passed ? 'passed' : 'failed',
      expectedBehavior: 'Restores pre-edit uncommitted content and refuses silent overwrite after external edit',
      actualOutcome: `restoredExact=${String(restoredText === 'original-uncommitted\n')} conflictBlocked=${String(conflictBlocked)}`,
      durationMs: Date.now() - started,
      metrics: scenarioMetrics(obs),
      failureSample: passed ? null : 'Checkpoint restore or conflict guard failed.',
    };
  } finally {
    await service.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function evalCompactionComparison(): Promise<EvalComparisonResult> {
  const root = mkdtempSync(join(tmpdir(), 'helm-eval-cmp-ab-'));
  const workspace = join(root, 'ws');
  mkdirSync(workspace, { recursive: true });

  async function runArm(doCompact: boolean) {
    const dataDir = join(root, doCompact ? 'data-on' : 'data-off');
    mkdirSync(dataDir, { recursive: true });
    let auxSummaryCalls = 0;
    let finalSourceVerified = false;
    const provider: Provider = {
      id: 'eval-cmp-ab',
      async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
        if (req.tools.length === 0) {
          auxSummaryCalls += 1;
          const supplied = req.messages.some(m => m.content.includes('KEY=42'));
          yield { type: 'turn', message: { role: 'assistant', content: supplied ? 'Summary: KEY=42.' : 'Missing key.',
            reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
          return;
        }
        const final = req.messages.at(-1)?.content === 'Continue with KEY.';
        if (final) finalSourceVerified = carriedFact(req.messages, 'KEY=42', doCompact);
        const content = final ? finalSourceVerified ? 'KEY=42' : 'Missing expected source.' : 'Ack: ' + 'y'.repeat(240);
        yield { type: 'turn', message: { role: 'assistant', content, reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
      },
    };
    const db = await openHarnessStore({ dataDir });
    const service = createHarnessService({
      store: db.store,
      settings: new SettingsStore({ dataDir, environment: {} }),
      dataDir,
      defaultWorkspace: workspace,
      providerFactory: () => provider,
    });
    const t0 = Date.now();
    try {
      const s = await service.createSession({ cwd: workspace, title: 'cmp-ab' });
      for (let i = 1; i <= 4; i += 1) {
        const key = i === 1 ? 'KEY=42 ' : '';
        await service.submit({ sessionId: s.sessionId, requestId: `t${i}`, text: `Turn ${i} ${key}` + 'padding '.repeat(120) });
        await waitForIdle(service, s.sessionId);
      }
      if (doCompact) {
        await service.compact({ sessionId: s.sessionId, requestId: 'cmp-now' });
        await waitForIdle(service, s.sessionId);
      }
      await service.submit({ sessionId: s.sessionId, requestId: 'final', text: 'Continue with KEY.' });
      await waitForIdle(service, s.sessionId);
      const obs = await service.getObservability({ sessionId: s.sessionId });
      const finalRun = obs.runs.at(-1)!;
      const view = await service.getSession({ sessionId: s.sessionId });
      const last = view.messages.at(-1);
      const succeeded = finalSourceVerified && last?.role === 'assistant' && last.content === 'KEY=42'
        && obs.runs.length === 5 && obs.runs.every(run => run.status === 'completed' && !run.tools.length)
        && finalRun.totals.modelCalls === 1 && finalRun.totals.estimatedInputTokens > 0
        && (doCompact ? auxSummaryCalls === 1 && view.checkpoint?.summary.includes('KEY=42') === true
          : auxSummaryCalls === 0 && view.checkpoint === null);
      return {
        succeeded, modelCalls: finalRun.totals.modelCalls, toolCalls: finalRun.totals.toolCalls,
        finalStepTokens: finalRun.totals.estimatedInputTokens,
        auxSummaryCalls,
        durationMs: Date.now() - t0,
      };
    } finally {
      await service.close();
      db.close();
    }
  }

  try {
    const withoutCompact = await runArm(false);
    const withCompact = await runArm(true);
    const complete = withCompact.succeeded && withoutCompact.succeeded;
    const delta = withCompact.finalStepTokens - withoutCompact.finalStepTokens;
    return {
      id: 'compaction_vs_uncompacted',
      title: 'Post-compaction continuation vs uncompacted full history',
      hypothesis: 'Compacting a 4-turn history shrinks next-turn input tokens at the cost of 1 summary model call.',
      baseline: {
        label: 'uncompacted_history',
        succeeded: withoutCompact.succeeded,
        modelCalls: withoutCompact.modelCalls,
        toolCalls: withoutCompact.toolCalls,
        estimatedInputTokens: withoutCompact.finalStepTokens,
        extraAuxiliaryCalls: withoutCompact.auxSummaryCalls,
        durationMs: withoutCompact.durationMs,
        notes: 'Checks the original user fact on turn 5. Wall time covers all five turns.',
      },
      treatment: {
        label: 'compacted_checkpoint',
        succeeded: withCompact.succeeded,
        modelCalls: withCompact.modelCalls,
        toolCalls: withCompact.toolCalls,
        estimatedInputTokens: withCompact.finalStepTokens,
        extraAuxiliaryCalls: withCompact.auxSummaryCalls,
        durationMs: withCompact.durationMs,
        notes: 'Checks a fact supplied only by the summary on turn 5. Wall time includes all five turns and compaction.',
      },
      delta: {
        estimatedInputTokens: delta,
        modelCalls: withCompact.modelCalls - withoutCompact.modelCalls,
        extraAuxiliaryCalls: withCompact.auxSummaryCalls - withoutCompact.auxSummaryCalls,
      },
      verdict: !complete ? 'inconclusive' : delta < 0 ? 'improved' : 'degraded_or_overhead',
      takeaway: complete ? `One summary call changed the fifth turn by ${delta} estimated input tokens. Total costs were not measured.`
        : 'The expected fact, source or model calls could not be verified in both arms.',
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const writeBaseline = process.argv.includes('--write-baseline');
  const rev = revision();
  const scenarios: EvalScenarioResult[] = [];
  const comparisons: EvalComparisonResult[] = [];

  // A missing platform dependency must not discard evidence from the other scenarios.
  async function collect(id: string, category: EvalScenarioResult['category'], run: () => Promise<EvalScenarioResult>) {
    const started = Date.now();
    try { scenarios.push(await run()); }
    catch (error) {
      const reason = error instanceof Error && error.message.startsWith('Timed out waiting for idle')
        ? 'Session timed out waiting for idle' : error instanceof TypeError ? 'Scenario raised a TypeError' : 'Scenario could not complete';
      scenarios.push({
        id, category, description: id, status: 'failed', expectedBehavior: 'Complete all scenario assertions',
        actualOutcome: reason, durationMs: Date.now() - started, metrics: emptyMetrics(), failureSample: reason,
      });
    }
  }

  await collect('tool_selection_edit_verify', 'tool_selection', evalToolSelection);
  await collect('compaction_continuation_recall', 'compaction', evalCompactionContinuation);
  await collect('memory_cross_session_boundary_and_delete', 'memory', async () => {
    const mem = await evalMemoryScenarioAndComparison();
    comparisons.push(mem.comparison);
    return mem.scenario;
  });
  try { comparisons.push(await evalCompactionComparison()); }
  catch { console.error('Compaction comparison could not complete.'); }
  await collect('code_mode_batch_filtering', 'code_mode', async () => {
    const cm = await evalCodeModeAndComparison();
    comparisons.push(cm.batchComparison, cm.smallTaskComparison);
    return cm.scenario;
  });
  await collect('long_task_fault_and_restart_recovery', 'long_task_recovery', evalLongTaskFaultRecovery);
  await collect('hooks_lifecycle_blocking_and_subcalls', 'hooks', evalHooksScenario);
  await collect('file_processing_and_artifact_delivery', 'file_artifacts', evalFileArtifactsScenario);
  await collect('checkpoint_and_safe_file_restore', 'checkpoint_restore', evalCheckpointRestoreScenario);

  const report: EvalReport = {
    schemaVersion: 1,
    suiteRevision: 2,
    generatedAt: new Date().toISOString(),
    ...rev,
    mode: 'controlled_provider',
    modelConfig: {
      providerId: 'controlled-eval-provider',
      model: 'deepseek-flash (controlled)',
      reasoningEffort: 'low',
      realPaidApiCalls: 0,
    },
    summary: {
      total: scenarios.length,
      passed: scenarios.filter(s => s.status === 'passed').length,
      failed: scenarios.filter(s => s.status === 'failed').length,
      pendingModule: scenarios.filter(s => s.status === 'pending_module').length,
      comparisons: comparisons.length,
      allComparisonsVerified: comparisonsComplete(comparisons),
    },
    scenarios,
    comparisons,
  };

  const stamped = reportFile(writeBaseline ? 'controlled-baseline' : 'controlled', rev);
  saveReport(stamped, report);
  console.log(`Eval report written to ${stamped}`);
  console.log(JSON.stringify(report.summary));
  if (report.summary.passed !== report.summary.total || !report.summary.allComparisonsVerified) {
    process.exitCode = 1;
  }
}

await main();
