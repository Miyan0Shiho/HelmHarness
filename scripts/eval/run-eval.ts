import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Provider, ProviderEvent, ProviderRequest } from '@helmharness/runtime';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import type { MemoryModel } from '../../apps/server/src/memory/index.ts';
import type {
  EvalComparisonResult,
  EvalReport,
  EvalScenarioResult,
} from './types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

function gitHead(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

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
    const passed = content.includes('PORT = 4317') && obs.totals.toolCalls === 2 && obs.totals.toolFailures === 0;
    return {
      id: 'tool_selection_edit_verify',
      category: 'tool_selection',
      description: 'Read target file, perform approved exact edit, verify on-disk result',
      status: passed ? 'passed' : 'failed',
      expectedBehavior: 'read_file followed by approved edit_file producing PORT = 4317',
      actualOutcome: `file=${content.trim()} toolCalls=${obs.totals.toolCalls}`,
      durationMs: Date.now() - started,
      metrics: {
        modelCalls: obs.totals.modelCalls,
        toolCalls: obs.totals.toolCalls,
        toolFailures: obs.totals.toolFailures,
        toolRetries: obs.totals.toolRetries,
        estimatedInputTokens: obs.totals.estimatedInputTokens,
        providerTotalTokens: obs.totals.providerTotalTokens,
        compactionCount: obs.totals.compactionCount,
        memoryInjectedCount: obs.memory.injectionCount,
        memoryCitations: obs.memory.citationCount,
      },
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
  const provider: Provider = {
    id: 'eval-compact-provider',
    async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
      if (request.tools.length === 0) {
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: `Summary: key token is ${canary}; earlier filler omitted.`,
            reasoning: '',
            toolCalls: [],
            finishReason: 'stop',
          },
          usage: { promptTokens: 400, completionTokens: 20, totalTokens: 420 },
        };
        return;
      }
      const joined = request.messages.map(m => m.content).join('\n');
      if (joined.includes('Summary:') && joined.includes(canary)) {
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
      && sawSummaryInContinuation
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
      metrics: {
        modelCalls: obs.totals.modelCalls,
        toolCalls: obs.totals.toolCalls,
        toolFailures: obs.totals.toolFailures,
        toolRetries: obs.totals.toolRetries,
        estimatedInputTokens: obs.totals.estimatedInputTokens,
        providerTotalTokens: obs.totals.providerTotalTokens,
        compactionCount: obs.totals.compactionCount,
        memoryInjectedCount: obs.memory.injectionCount,
        memoryCitations: obs.memory.citationCount,
      },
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
  const memModel: MemoryModel = {
    async complete(req) {
      memoryAuxCalls += 1;
      if (req.system.includes('rollout_summary')) {
        return JSON.stringify({
          rollout_slug: 'boundary-rule',
          rollout_summary: 'Kernel must remain independent; frontend may reuse DSH packages.',
        });
      }
      const m = /## rollout_summaries\/([^\n]+)\nthread_id=([^\n]+)/.exec(req.user);
      const pointer = m ? `- rollout_summaries/${m[1]} — kernel independent + frontend reuse; thread_id=${m[2]}` : '';
      return `v1\n\n## User Profile\n\n## User preferences\n- Keep kernel independent.\n- Allow frontend reuse of DSH packages.\n\n## General Tips\n\n## What's in Memory\n${pointer}\n`;
    },
  };

  const makeProvider = (): Provider => ({
    id: 'eval-mem-provider',
    async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
      const hasBoth = req.instructions.includes('Keep kernel independent') && req.instructions.includes('Allow frontend reuse');
      const content = hasBoth
        ? 'Both boundaries apply: independent kernel + DSH frontend reuse.'
        : 'No prior project boundary found in context.';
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
    await svcOn.submit({ sessionId: seedOn.sessionId, requestId: 's1', text: 'Keep kernel independent, allow frontend reuse.' });
    await waitForIdle(svcOn, seedOn.sessionId);
    await svcOn.memory.consolidate({ forceIdle: true });

    const seedOff = await svcOff.createSession({ cwd: workspace, title: 'seed' });
    await svcOff.submit({ sessionId: seedOff.sessionId, requestId: 's1', text: 'Keep kernel independent, allow frontend reuse.' });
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

    // Delete & reconsolidate check
    svcOn.memory.deleteOutput(seedOn.sessionId);
    const afterDelete = await svcOn.createSession({ cwd: workspace, title: 'after-delete' });
    await svcOn.submit({ sessionId: afterDelete.sessionId, requestId: 'd1', text: 'What are the architecture boundaries?' });
    await waitForIdle(svcOn, afterDelete.sessionId);
    const deletedRemoved = svcOn.memory.listOutputs().length === 0;

    const passed = onOk && !offOk && deletedRemoved && obsOn.memory.injectionCount === 1;

    const scenario: EvalScenarioResult = {
      id: 'memory_cross_session_boundary_and_delete',
      category: 'memory',
      description: 'Cross-session recall of dual boundaries when memory is enabled, plus deletion propagation',
      status: passed ? 'passed' : 'failed',
      expectedBehavior: 'Memory-on recalls dual boundaries; memory-off misses; deletion removes output',
      actualOutcome: `onOk=${String(onOk)} offOk=${String(offOk)} deletedRemoved=${String(deletedRemoved)} auxCalls=${memoryAuxCalls}`,
      durationMs: Date.now() - started,
      metrics: {
        modelCalls: obsOn.totals.modelCalls,
        toolCalls: obsOn.totals.toolCalls,
        toolFailures: obsOn.totals.toolFailures,
        toolRetries: obsOn.totals.toolRetries,
        estimatedInputTokens: obsOn.totals.estimatedInputTokens,
        providerTotalTokens: obsOn.totals.providerTotalTokens,
        compactionCount: obsOn.totals.compactionCount,
        memoryInjectedCount: obsOn.memory.injectionCount,
        memoryCitations: obsOn.memory.citationCount,
      },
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
        notes: 'Zero memory token overhead, but fails cross-session recall.',
      },
      treatment: {
        label: 'memory_on',
        succeeded: onOk,
        modelCalls: obsOn.totals.modelCalls,
        toolCalls: obsOn.totals.toolCalls,
        estimatedInputTokens: obsOn.totals.estimatedInputTokens,
        extraAuxiliaryCalls: memoryAuxCalls,
        durationMs: tOnMs,
        notes: `Recalls dual boundaries; adds +${obsOn.totals.estimatedInputTokens - obsOff.totals.estimatedInputTokens} estimated prompt tokens and ${memoryAuxCalls} consolidation calls.`,
      },
      delta: {
        estimatedInputTokens: obsOn.totals.estimatedInputTokens - obsOff.totals.estimatedInputTokens,
        modelCalls: obsOn.totals.modelCalls - obsOff.totals.modelCalls,
        extraAuxiliaryCalls: memoryAuxCalls,
      },
      verdict: 'mixed_tradeoff',
      takeaway: 'Cross-session recall succeeds only with memory enabled, trading higher prompt token footprint and offline Phase 1/2 calls for continuity.',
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
    const body = `// File ${i}\n` + 'const noise = "' + 'z'.repeat(120) + '";\n'.repeat(10) + (i === 5 ? '// TODO: fix critical bug\n' : '');
    writeFileSync(join(workspace, `mod-${i}.ts`), body, 'utf8');
  }

  async function runVariant(mode: 'code_mode_batch' | 'direct_batch' | 'code_mode_small' | 'direct_small') {
    const dataDir = join(root, 'data-' + mode);
    mkdirSync(dataDir, { recursive: true });
    let step = 0;
    const provider: Provider = {
      id: 'eval-cm-provider',
      async *stream(): AsyncIterable<ProviderEvent> {
        step += 1;
        if (mode === 'code_mode_batch') {
          if (step === 1) {
            const code = `
              const names = ${JSON.stringify(Array.from({ length: 8 }, (_, i) => `mod-${i + 1}.ts`))};
              const hits = [];
              for (const path of names) {
                const res = await tools.read_file({ path });
                if (res.content.includes('TODO')) hits.push(path);
              }
              return hits;
            `;
            yield {
              type: 'turn',
              message: { role: 'assistant', content: '', reasoning: '', toolCalls: [{ id: 'cm-1', name: 'run_code', argumentsJson: JSON.stringify({ code }) }], finishReason: 'tool_calls' },
              usage: null,
            };
            return;
          }
          yield { type: 'turn', message: { role: 'assistant', content: 'Found TODO in mod-5.ts', reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
          return;
        }
        if (mode === 'direct_batch') {
          if (step <= 8) {
            yield {
              type: 'turn',
              message: { role: 'assistant', content: '', reasoning: '', toolCalls: [{ id: `d-${step}`, name: 'read_file', argumentsJson: JSON.stringify({ path: `mod-${step}.ts` }) }], finishReason: 'tool_calls' },
              usage: null,
            };
            return;
          }
          yield { type: 'turn', message: { role: 'assistant', content: 'Found TODO in mod-5.ts', reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
          return;
        }
        if (mode === 'code_mode_small') {
          if (step === 1) {
            yield {
              type: 'turn',
              message: { role: 'assistant', content: '', reasoning: '', toolCalls: [{ id: 'cms-1', name: 'run_code', argumentsJson: JSON.stringify({ code: `return (await tools.read_file({ path: 'mod-5.ts' })).content.includes('TODO');` }) }], finishReason: 'tool_calls' },
              usage: null,
            };
            return;
          }
          yield { type: 'turn', message: { role: 'assistant', content: 'Has TODO: true', reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
          return;
        }
        // direct_small
        if (step === 1) {
          yield {
            type: 'turn',
            message: { role: 'assistant', content: '', reasoning: '', toolCalls: [{ id: 'ds-1', name: 'read_file', argumentsJson: JSON.stringify({ path: 'mod-5.ts' }) }], finishReason: 'tool_calls' },
            usage: null,
          };
          return;
        }
        yield { type: 'turn', message: { role: 'assistant', content: 'Has TODO: true', reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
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
      return { obs, lastText: view.messages.at(-1)?.content ?? '', durationMs: Date.now() - t0 };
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

    const passed = cmBatch.lastText.includes('mod-5.ts') && cmBatch.obs.totals.subcalls === 8;

    const scenario: EvalScenarioResult = {
      id: 'code_mode_batch_filtering',
      category: 'code_mode',
      description: 'QuickJS run_code filters 8 files via Runtime subcalls and returns only matching filenames',
      status: passed ? 'passed' : 'failed',
      expectedBehavior: '8 audited subcalls, outer tool returns filtered hit list, fewer model steps than sequential reads',
      actualOutcome: `subcalls=${cmBatch.obs.totals.subcalls} cmSteps=${cmBatch.obs.totals.modelCalls} directSteps=${dirBatch.obs.totals.modelCalls}`,
      durationMs: Date.now() - started,
      metrics: {
        modelCalls: cmBatch.obs.totals.modelCalls,
        toolCalls: cmBatch.obs.totals.toolCalls,
        toolFailures: cmBatch.obs.totals.toolFailures,
        toolRetries: cmBatch.obs.totals.toolRetries,
        estimatedInputTokens: cmBatch.obs.totals.estimatedInputTokens,
        providerTotalTokens: null,
        compactionCount: 0,
        memoryInjectedCount: 0,
        memoryCitations: 0,
      },
      failureSample: passed ? null : 'Code Mode batch filtering did not record expected subcalls or output.',
    };

    const batchComparison: EvalComparisonResult = {
      id: 'code_mode_vs_direct_batch',
      title: 'Code Mode (8-file filtering) vs direct sequential read_file calls',
      hypothesis: 'Filtering 8 noisy files inside QuickJS reduces model steps and cumulative estimated input tokens.',
      baseline: {
        label: 'direct_sequential_8_files',
        succeeded: dirBatch.lastText.includes('mod-5.ts'),
        modelCalls: dirBatch.obs.totals.modelCalls,
        toolCalls: dirBatch.obs.totals.toolCalls,
        estimatedInputTokens: dirBatch.obs.totals.estimatedInputTokens,
        extraAuxiliaryCalls: 0,
        durationMs: dirBatch.durationMs,
        notes: 'Every file body stays in conversation history across subsequent turns.',
      },
      treatment: {
        label: 'code_mode_batch_8_files',
        succeeded: cmBatch.lastText.includes('mod-5.ts'),
        modelCalls: cmBatch.obs.totals.modelCalls,
        toolCalls: cmBatch.obs.totals.toolCalls,
        estimatedInputTokens: cmBatch.obs.totals.estimatedInputTokens,
        extraAuxiliaryCalls: 0,
        durationMs: cmBatch.durationMs,
        notes: '8 Runtime-audited subcalls; only filtered result enters model context.',
      },
      delta: {
        estimatedInputTokens: cmBatch.obs.totals.estimatedInputTokens - dirBatch.obs.totals.estimatedInputTokens,
        modelCalls: cmBatch.obs.totals.modelCalls - dirBatch.obs.totals.modelCalls,
        extraAuxiliaryCalls: 0,
      },
      verdict: cmBatch.obs.totals.estimatedInputTokens < dirBatch.obs.totals.estimatedInputTokens ? 'improved' : 'mixed_tradeoff',
      takeaway: 'On multi-file filtering tasks, Code Mode substantially cuts model steps and cumulative context tokens.',
    };

    const smallTaskComparison: EvalComparisonResult = {
      id: 'code_mode_vs_direct_single_file',
      title: 'Code Mode vs direct read_file on a single small lookup (honest overhead case)',
      hypothesis: 'For a trivial single-file read, wrapping in QuickJS adds WASM startup latency without reducing model steps.',
      baseline: {
        label: 'direct_single_read',
        succeeded: dirSmall.lastText.includes('true'),
        modelCalls: dirSmall.obs.totals.modelCalls,
        toolCalls: dirSmall.obs.totals.toolCalls,
        estimatedInputTokens: dirSmall.obs.totals.estimatedInputTokens,
        extraAuxiliaryCalls: 0,
        durationMs: dirSmall.durationMs,
        notes: 'Direct read_file with minimal latency.',
      },
      treatment: {
        label: 'code_mode_single_read',
        succeeded: cmSmall.lastText.includes('true'),
        modelCalls: cmSmall.obs.totals.modelCalls,
        toolCalls: cmSmall.obs.totals.toolCalls,
        estimatedInputTokens: cmSmall.obs.totals.estimatedInputTokens,
        extraAuxiliaryCalls: 0,
        durationMs: cmSmall.durationMs,
        notes: `Same model steps (${cmSmall.obs.totals.modelCalls}); adds QuickJS startup/wrapping overhead (${cmSmall.durationMs}ms vs ${dirSmall.durationMs}ms).`,
      },
      delta: {
        estimatedInputTokens: cmSmall.obs.totals.estimatedInputTokens - dirSmall.obs.totals.estimatedInputTokens,
        modelCalls: cmSmall.obs.totals.modelCalls - dirSmall.obs.totals.modelCalls,
        extraAuxiliaryCalls: 0,
      },
      verdict: 'degraded_or_overhead',
      takeaway: 'Retained negative/overhead finding: Code Mode does not reduce model steps on single-file reads and adds sandbox startup latency.',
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
    async *stream(): AsyncIterable<ProviderEvent> {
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
        message: { role: 'assistant', content: 'Recovered after missing file error: ok-recovery', reasoning: '', toolCalls: [], finishReason: 'stop' },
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
    const passed = obs.totals.toolFailures === 1
      && obs.totals.toolRetries === 1
      && view.messages.at(-1)?.content.includes('ok-recovery') === true;

    return {
      id: 'long_task_fault_and_restart_recovery',
      category: 'long_task_recovery',
      description: 'Tool failure followed by retry and full state/observability preservation across service restart',
      status: passed ? 'passed' : 'failed',
      expectedBehavior: '1 failure, 1 retry recorded; persisted history and traces intact after restart',
      actualOutcome: `failures=${obs.totals.toolFailures} retries=${obs.totals.toolRetries} messages=${view.messages.length}`,
      durationMs: Date.now() - started,
      metrics: {
        modelCalls: obs.totals.modelCalls,
        toolCalls: obs.totals.toolCalls,
        toolFailures: obs.totals.toolFailures,
        toolRetries: obs.totals.toolRetries,
        estimatedInputTokens: obs.totals.estimatedInputTokens,
        providerTotalTokens: obs.totals.providerTotalTokens,
        compactionCount: obs.totals.compactionCount,
        memoryInjectedCount: obs.memory.injectionCount,
        memoryCitations: obs.memory.citationCount,
      },
      failureSample: passed ? null : 'Recovery or retry observability assertion failed.',
    };
  } finally {
    await service.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const writeBaseline = process.argv.includes('--write-baseline');
  const scenarios: EvalScenarioResult[] = [];
  const comparisons: EvalComparisonResult[] = [];

  scenarios.push(await evalToolSelection());
  scenarios.push(await evalCompactionContinuation());
  const mem = await evalMemoryScenarioAndComparison();
  scenarios.push(mem.scenario);
  comparisons.push(mem.comparison);
  const cm = await evalCodeModeAndComparison();
  scenarios.push(cm.scenario);
  comparisons.push(cm.batchComparison, cm.smallTaskComparison);
  scenarios.push(await evalLongTaskFaultRecovery());

  // Pending v0.3.0 modules (activated as M2/M3/M4 land)
  scenarios.push(
    {
      id: 'hooks_lifecycle_blocking_and_subcalls',
      category: 'hooks',
      description: 'M2 Hooks lifecycle rules on normal tools and Code Mode subcalls',
      status: 'pending_module',
      expectedBehavior: 'Hooks enforce PreToolUse blocking, PostToolUse feedback, trust boundaries, and timeout safety',
      actualOutcome: 'Pending M2 implementation',
      durationMs: 0,
      metrics: emptyMetrics(),
      failureSample: null,
    },
    {
      id: 'file_processing_and_artifact_delivery',
      category: 'file_artifacts',
      description: 'M3 Upload/reference/multi-format processing (PDF/DOCX/XLSX/PPTX/etc.) and artifact preview/export',
      status: 'pending_module',
      expectedBehavior: 'Process uploaded paper/review into tracked DOCX and previewable PDF with restart persistence',
      actualOutcome: 'Pending M3 implementation',
      durationMs: 0,
      metrics: emptyMetrics(),
      failureSample: null,
    },
    {
      id: 'checkpoint_and_safe_file_restore',
      category: 'checkpoint_restore',
      description: 'M4 Pre-edit checkpointing, single-file/stage restore, and concurrent edit conflict protection',
      status: 'pending_module',
      expectedBehavior: 'Preserve original uncommitted edits and refuse silent overwrite on external concurrent changes',
      actualOutcome: 'Pending M4 implementation',
      durationMs: 0,
      metrics: emptyMetrics(),
      failureSample: null,
    },
  );

  const report: EvalReport = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    gitCommit: gitHead(),
    nodeVersion: process.version,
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
    },
    scenarios,
    comparisons,
  };

  const outDir = join(ROOT, 'output', 'eval');
  mkdirSync(outDir, { recursive: true });
  const stamped = join(outDir, `eval-${new Date().toISOString().replaceAll(':', '-')}.json`);
  writeFileSync(stamped, JSON.stringify(report, null, 2) + '\n', 'utf8');

  if (writeBaseline) {
    const baselinePath = join(HERE, 'baseline-v0.3.0.json');
    writeFileSync(baselinePath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`Saved reproducible baseline to ${baselinePath}`);
  }
  console.log(`Eval report written to ${stamped}`);
  console.log(JSON.stringify(report.summary));
  if (report.summary.failed > 0) {
    process.exitCode = 1;
  }
}

await main();
