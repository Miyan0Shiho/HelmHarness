import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { createDeepSeekProvider, type Provider } from '../../packages/runtime/dist/index.js';
import { createHarnessService } from '../../apps/server/src/service.ts';
import type { HarnessService } from '../../apps/server/src/service-contract.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { toolsFor, type Exercise } from './cases.ts';
import { answerClass, grade, matchesEdit, matchesOutput, validateRead } from './grade.ts';
import { replayTransport } from './replay.ts';
import { buildTrace, type Trace } from './trace.ts';
import { Budget, guardedProvider, limits, origin, projectBody, stats, type Call } from './transport.ts';

const fakeKey = 'offline-key-never-transmit';

export function fixture(task: Exercise) {
  const base = realpathSync(tmpdir());
  const root = mkdtempSync(join(base, 'helm-eval-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'data');
  // Fence project instruction discovery even if the OS temp folder is itself inside a checkout.
  mkdirSync(join(root, '.git'));
  mkdirSync(workspace);
  for (const [name, source] of Object.entries(task.files)) {
    if (!/^(?:[\w-]+\/)*[\w-]+\.[a-zA-Z0-9]+$/.test(name)) throw new Error('Invalid fixture name');
    mkdirSync(dirname(join(workspace, name)), { recursive: true });
    writeFileSync(join(workspace, name), source, { flag: 'wx', mode: 0o600 });
  }
  return {
    workspace, dataDir,
    dispose() {
      if (dirname(root) !== base || realpathSync(root) !== root) throw new Error('Unexpected fixture path');
      rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    },
  };
}

export async function openHost(dir: ReturnType<typeof fixture>, provider: Provider, task: Exercise,
    maxSteps: number, full = false, outputTokens: number = limits.outputTokens,
    trace?: import('../../apps/server/src/observability/trace-store.ts').TraceOptions,
    historicalPrompt?: string) {
  const { workspace, dataDir } = dir;
  const db = await openHarnessStore({ dataDir });
  try {
    const service = createHarnessService({
      store: db.store, dataDir, defaultWorkspace: workspace, ...(trace ? { trace } : {}),
      settings: new SettingsStore({ dataDir, environment: {
        HELMHARNESS_MAX_OUTPUT_TOKENS: String(outputTokens),
      } }),
      providerFactory: () => provider,
      ...(full ? {} : { toolAllowlist: toolsFor(task) }),
      ...(historicalPrompt ? { instructions: { legacyToolHints: true }, legacyReadHeader: true } : {}),
      runtimeConfig: {
        maxSteps, maxProviderRetries: 0,
        ...(historicalPrompt ? { systemPrompt: historicalPrompt, calibrateInputTokens: false, preserveActiveRequest: false } : {}),
        compaction: { minPrefixTokens: 1, minRecentMessages: 0, targetRecentTokens: 0 },
      },
      memory: {
        initialConfig: { enabled: !!task.note, generate: false, use: !!task.note },
        modelFactory: () => null, environment: {},
      },
    });
    return {
      service, async close() {
        try { await service.close(); } finally { db.close(); }
      },
    };
  } catch (e) { db.close(); throw e; }
}

type Decisions = { approvals: number; denials: number; unexpected: number };
export async function idle(service: HarnessService, sessionId: string, task: Exercise, decisions: Decisions, maxSteps: number) {
  const until = Date.now() + limits.timeoutMs * maxSteps + 10_000;
  while (Date.now() < until) {
    const view = await service.getSession({ sessionId });
    if (view.activity.kind === 'idle') return view;
    for (const req of view.approvals) {
      const valid = task.outputs ? matchesOutput(task, req)
        : matchesEdit(task, req) && decisions.approvals + decisions.denials === 0;
      const approve = valid && !task.edit?.deny;
      if (!valid) decisions.unexpected++;
      if (approve) decisions.approvals++;
      else decisions.denials++;
      await service.approve({ approvalId: req.approvalId, decision: approve ? 'approve' : 'deny' });
    }
    await delay(25);
  }
  throw new Error('Session timeout');
}

export async function fullProfilePreview(task: Exercise) {
  // This transport has no network branch. A full tool list must never consume an approved request.
  let sizes: ReturnType<typeof stats>['sizes'] | undefined;
  const dir = fixture(task);
  try {
    const provider = createDeepSeekProvider({
      apiKey: fakeKey, baseURL: origin, maxOutputTokens: limits.outputTokens, maxRetries: 0,
      fetch: async (_url, init) => {
        if (typeof init?.body !== 'string') throw new Error('Uninspectable preview');
        sizes = stats(projectBody(init.body, dir.workspace)).sizes;
        return replayTransport({ ...task, replay: [], answer: 'offline' })(origin);
      },
    });
    const host = await openHost(dir, provider, task, 1, true);
    try {
      const { sessionId } = await host.service.createSession({ title: 'profile-preview' });
      await host.service.submit({ sessionId, requestId: randomUUID(), text: task.prompt });
      await idle(host.service, sessionId, task, { approvals: 0, denials: 0, unexpected: 0 }, 1);
      if (!sizes) throw new Error('Preview failed');
      return sizes;
    } finally { await host.close(); }
  } finally { dir.dispose(); }
}

export type LiveInput = { key: string; transport: typeof fetch };
export async function runCase(task: Exercise, budget: Budget, live?: LiveInput,
    onAttempt?: (calls: Call[]) => void, onTrace?: (trace: Trace) => void,
    onExport?: (bundle: import('../../packages/contracts/dist/index.js').TraceBundle) => void) {
  if (budget.stopped || (budget.mode === 'real_model') !== !!live) throw new Error('Invalid run mode');
  const started = Date.now();
  const calls: Call[] = [];
  const decisions = { approvals: 0, denials: 0, unexpected: 0 };
  const failures: string[] = [];
  const dir = fixture(task);
  const { workspace } = dir;
  const provider = guardedProvider({
    budget, workspace, calls, taskId: task.id, allowed: toolsFor(task),
    key: live?.key ?? fakeKey, transport: live?.transport ?? replayTransport(task),
    onAttempt: () => onAttempt?.(calls),
  });
  let metrics;
  let checkpoint;
  let transitionAt: number | undefined;
  try {
    const maxSteps = budget.limitFor(task.id);
    let host = await openHost(dir, provider, task, maxSteps, false, budget.profile.outputTokens);
    try {
      const { sessionId } = await host.service.createSession({ title: task.id });
      if (task.note) {
        host.service.memory.addNote({
          kind: 'remember', text: task.note, scope: host.service.memory.scopeForCwd(workspace),
        });
      }
      const submit = async (text: string) => {
        await host.service.submit({ sessionId, requestId: randomUUID(), text });
        return idle(host.service, sessionId, task, decisions, maxSteps);
      };
      let view = await submit(task.prompt);
      let phase: 'answer' | 'acknowledgement' | 'summary' | 'continuation' = task.transition ? 'acknowledgement' : 'answer';
      if (task.transition && !budget.stopped) {
        const before = view.messages;
        const readFailure = validateRead(task, before);
        if (readFailure) failures.push(readFailure);
        else if (calls.length + (task.transition === 'compact' ? 2 : 1) > maxSteps) {
          failures.push('insufficient_continuation_steps');
        } else {
          transitionAt = calls.length;
          if (task.transition === 'compact') {
            phase = 'summary';
            const summaryStart = calls.length;
            await host.service.compact({ sessionId, requestId: randomUUID() });
            view = await idle(host.service, sessionId, task, decisions, maxSteps);
            const cp = view.checkpoint;
            const summaryCall = calls.slice(summaryStart).at(-1);
            if (!budget.stopped) {
              if (summaryCall?.finishReason === 'length') failures.push('summary_output_limit');
              else if (summaryCall?.finishReason !== 'stop') failures.push('summary_incomplete');
              else if (summaryCall.outputEmpty) failures.push('summary_empty');
              else if (!cp) failures.push('summary_no_checkpoint');
              else {
                if (cp.cutIndex !== before.length) failures.push('summary_partial_coverage');
                if (!cp.summary.includes(task.answer)) failures.push('summary_missing_value');
                if (cp.estimatedTokensAfter >= cp.estimatedTokensBefore) failures.push('summary_not_shorter');
              }
            }
            if (cp) checkpoint = {
              cutIndex: cp.cutIndex, estimatedBefore: cp.estimatedTokensBefore, estimatedAfter: cp.estimatedTokensAfter,
            };
          } else {
            await host.close();
            host = await openHost(dir, provider, task, maxSteps, false, budget.profile.outputTokens);
            view = await host.service.getSession({ sessionId });
          }
          if (!isDeepStrictEqual(before, view.messages)) failures.push('history_changed');
          if (!failures.length && !budget.stopped) {
            phase = 'continuation';
            view = await submit(task.followup!);
            if (view.messages.slice(before.length).some(m => m.role === 'tool')) failures.push('continuation_reread');
          }
        }
      }
      if (budget.stopped) failures.push(budget.stopped);
      if (!failures.length) failures.push(...grade(task, view.messages, decisions.approvals, decisions.denials));
      if (decisions.unexpected > 0) failures.push('unapproved_change');
      const expected = { ...task.files };
      if (task.edit && !task.edit.deny) expected[task.edit.path] = task.edit.after;
      if (!isDeepStrictEqual(readdirSync(workspace).sort(), Object.keys(expected).sort())
          || Object.entries(expected).some(([name, content]) => readFileSync(join(workspace, name), 'utf8') !== content)) {
        failures.push('workspace_mismatch');
      }
      const obs = await host.service.getObservability({ sessionId });
      if (onExport) onExport(await host.service.exportTrace({ sessionId }));
      const { toolCalls, toolFailures, toolRetries, estimatedInputTokens } = obs.totals;
      if (task.note && obs.memory.injectionCount < 1) failures.push('missing_memory_injection');
      if (onTrace) {
        const editPath = task.edit && join(workspace, task.edit.path);
        onTrace(buildTrace({
          task, workspace, key: live?.key ?? fakeKey, history: view.messages,
          calls, tools: obs.runs.flatMap(run => run.tools), phase, summary: view.checkpoint?.summary,
          editAfter: editPath && readdirSync(workspace).includes(task.edit!.path)
            ? readFileSync(editPath, 'utf8') : undefined,
          limit: maxSteps, transitionAt, outputTokens: budget.profile.outputTokens,
        }));
      }
      const last = view.messages.at(-1);
      metrics = { phase,
        answerClass: phase === 'summary' ? 'not_applicable'
          : last?.role === 'assistant' ? answerClass(task, last.content) : 'absent',
        lastStatus: obs.runs.at(-1)?.status ?? null,
        lastError: obs.runs.at(-1)?.error?.code === 'TOOL_LOOP_LIMIT' ? 'step_limit'
          : obs.runs.at(-1)?.error?.code === 'INCOMPLETE_RESPONSE' ? 'incomplete_response' : null,
        toolCalls, toolFailures, toolRetries, estimatedInputTokens,
        memoryInjections: obs.memory.injectionCount, ...decisions,
        // Only known tool names enter report.json. Explicit fixture traces are separate files.
        tools: obs.runs.flatMap(r => r.tools.map(t => toolsFor(task).includes(t.toolName) ? t.toolName : 'unexpected')),
      };
    } finally { await host.close(); }
  } finally { dir.dispose(); }
  return {
    id: task.id, passed: failures.length === 0, failures, elapsedMs: Date.now() - started,
    calls, metrics, ...(checkpoint ? { checkpoint } : {}),
  };
}
