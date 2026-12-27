import { dirname, join } from 'node:path';
import { baselineCases, coreCase } from './cases.ts';
import { babiBlock, dataset } from './babi.ts';
import { reportFile, revision, saveReport } from './evidence.ts';
import { fullProfilePreview, runCase, type LiveInput } from './run-case.ts';
import { Budget, limits, model, origin, pricing, type Call } from './transport.ts';

export type Suite = 'core' | 'pilot' | 'baseline' | { recheck: readonly string[] } | { babi: number; fromTask?: number } | { baselineFrom: string };

export function selectTasks(suite: Suite) {
  if (typeof suite === 'object' && 'babi' in suite) {
    const first = suite.fromTask ?? 1;
    if (!Number.isInteger(first) || first < 1 || first > 20) throw new Error('Invalid first category');
    return babiBlock(suite.babi).slice(2 * (first - 1));
  }
  const all = baselineCases();
  if (typeof suite === 'string') return all.slice(0, { core: 0, pilot: 3, baseline: 20 }[suite]);
  if ('baselineFrom' in suite) {
    const from = all.findIndex(t => t.id === suite.baselineFrom);
    if (from < 0) throw new Error('Unknown baseline starting task');
    return all.slice(from);
  }
  const ids = new Set(suite.recheck);
  const selected = all.filter(task => ids.has(task.id));
  if (!ids.size || ids.size > 6 || ids.size !== suite.recheck.length || selected.length !== ids.size) {
    throw new Error('Choose one to six distinct baseline task IDs');
  }
  return selected;
}

export async function runSuite(suite: Suite, live?: LiveInput, audit = false) {
  const mode = live ? 'real_model' : 'offline_replay';
  const core = coreCase();
  const tasks = [core, ...selectTasks(suite)];
  const paired = typeof suite === 'object' && 'babi' in suite;
  const budget = new Budget(mode, paired ? { pairs: (tasks.length - 1) / 2 } : tasks.length, typeof suite !== 'string' && 'recheck' in suite);
  const rev = revision();
  const label = typeof suite === 'string' ? suite : paired ? 'babi-' + suite.babi
    : 'recheck' in suite ? 'recheck' : 'baseline-tail';
  const path = reportFile(mode + '-' + label, rev);
  const startedAt = new Date().toISOString();
  const results: Awaited<ReturnType<typeof runCase>>[] = [];
  const preview = await fullProfilePreview(core);
  let current: { id: string; calls: Call[] } | null = null;
  function snapshot(status: 'running' | 'passed' | 'failed') {
    const calls = results.flatMap(r => r.calls).concat(current?.calls ?? []);
    const usages = calls.flatMap(c => c.usage ? [c.usage] : []);
    const complete = live && usages.length === budget.attempts;
    const summary = {
      status, stopped: budget.stopped, planned: tasks.length, completed: results.length,
      passed: results.filter(r => r.passed).length, failed: results.filter(r => !r.passed).length,
      notRun: tasks.slice(results.length).map(t => t.id),
      requests: budget.attempts, externalAttempts: live ? budget.attempts : 0,
      reportedUsage: usages.length,
      missingUsage: live ? budget.attempts - usages.length : null,
      meteredPeakCny: live && usages.length ? Number(budget.estimatedPeakCny.toFixed(8)) : null,
      inputTokens: complete ? usages.reduce((sum, u) => sum + u.promptTokens, 0) : null,
      cachedTokens: complete && usages.every(u => u.cachedPromptTokens !== undefined)
        ? usages.reduce((sum, u) => sum + u.cachedPromptTokens!, 0) : null,
      outputTokens: complete ? usages.reduce((sum, u) => sum + u.completionTokens, 0) : null,
      estimatedPeakCny: complete ? Number(budget.estimatedPeakCny.toFixed(8)) : null,
    };
    saveReport(path, {
      schemaVersion: 1, ...rev, startedAt, updatedAt: new Date().toISOString(), mode, suite,
      ...(paired ? { dataset } : {}), ...(audit ? { traces: 'trace-<id>.json' } : {}),
      origin, model, reasoningEffort: 'low', limits: { ...limits, perCase: budget.taskLimit,
        ...(paired ? { inlineRequests: 1, maxCases: tasks.length } : {}),
        coreRequests: limits.perCase, maxRequests: budget.maxRequests },
      pricing, offlineFullProfile: preview, summary, current, results,
    });
    return summary;
  }
  snapshot('running');
  try {
    for (const task of tasks) {
      current = { id: task.id, calls: [] };
      const result = await runCase(task, budget, live, calls => {
        current = { id: task.id, calls };
        // Save the reservation before dispatch. Interrupted runs never masquerade as zero-cost.
        snapshot('running');
      }, audit ? trace => {
        if (!/^[a-z0-9_-]+$/.test(task.id)) throw new Error('Invalid fixture ID');
        saveReport(join(dirname(path), 'trace-' + task.id + '.json'),
          { schemaVersion: 1, gitCommit: rev.gitCommit, mode, startedAt, ...trace });
      } : undefined);
      results.push(result);
      current = null;
      if (!result.passed && task.id === 'core') budget.stopped ??= 'core_failed';
      snapshot('running');
      console.log(JSON.stringify({ mode, id: task.id, passed: result.passed, failures: result.failures,
        requests: result.calls.length, externalAttempts: live ? budget.attempts : 0 }));
      if (budget.stopped) break;
    }
  } catch {
    budget.stopped ??= 'host_or_fixture_error';
  }
  const passed = !budget.stopped && results.length === tasks.length && results.every(r => r.passed);
  const summary = snapshot(passed ? 'passed' : 'failed');
  console.log(JSON.stringify({ mode, suite, ...summary, path }));
  return { path, summary, results };
}
