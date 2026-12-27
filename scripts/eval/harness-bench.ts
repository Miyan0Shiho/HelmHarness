/** Explicit HelmHarness runs on the text-only Harness-Bench panel. Offline by default. */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { coreCase, toolsFor, type Exercise } from './cases.ts';
import { reportFile, revision, root, saveReport } from './evidence.ts';
import { fixture, idle, openHost, runCase, type LiveInput } from './run-case.ts';
import { buildTrace, cleanText } from './trace.ts';
import { Budget, guardedProvider, model, origin, pricing, workflowLimits, type Call } from './transport.ts';

const source = '4b68fac5826615b235aa4499af545d94d9d8fb8d';
const inputSha256 = 'f55c4d0335e01b0ba1811f3e706ed7867b313a5428bed48b024c74d8468195bb';
const cache = join(root, 'output', 'hb');
type Input = Pick<Exercise, 'id' | 'files' | 'prompt'> & { outputs: string[] };
type Task = Exercise & { outputs: string[] };

export function tasksFor(batch: number, bytes = readFileSync(join(cache, 'inputs.json'))): Task[] {
  if (!Number.isInteger(batch) || batch < 1 || batch > 4) throw new Error('Invalid batch');
  if (createHash('sha256').update(bytes).digest('hex') !== inputSha256) throw new Error('Unknown inputs');
  const rows: Input[] = JSON.parse(bytes.toString('utf8'));
  return rows.slice(4 * (batch - 1), 4 * batch).map(row => ({ ...row, answer: '', replay: [] }));
}

// Exercise every read, approval, artifact write and verification using obviously invalid placeholder data.
// Neither transport nor the agent sees official reference artifacts, grading logic or internal checks.
function replay(task: Task): typeof fetch {
  const reads = (paths: string[]) => paths.map(path => ({ name: 'read_file', args: { path } }));
  const rounds = [reads(Object.keys(task.files)), task.outputs.map(path =>
    ({ name: 'write_file', args: { path, content: 'offline fixture\n' } })), reads(task.outputs)];
  let step = 0;
  return async () => {
    const group = rounds[step++];
    const delta = group ? { tool_calls: group.map((c, index) => ({
      index, type: 'function', id: 'fixture-' + step + '-' + index,
      function: { name: c.name, arguments: JSON.stringify(c.args) },
    })) } : { content: 'Offline tool validation complete' };
    const chunk = { choices: [{ index: 0, delta, finish_reason: group ? 'tool_calls' : 'stop' }] };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
}

async function runTask(task: Task, budget: Budget, live: LiveInput | undefined, reserve: (calls: Call[]) => void) {
  const key = live?.key ?? 'no-network-fixture-key';
  const start = Date.now();
  const calls: Call[] = [];
  const dir = fixture(task);
  const { workspace } = dir;
  const provider = guardedProvider({
    budget, workspace, calls, taskId: task.id, allowed: toolsFor(task), key,
    transport: live?.transport ?? replay(task), onAttempt: () => reserve(calls),
  });
  const decisions = { approvals: 0, denials: 0, unexpected: 0 };
  try {
    const host = await openHost(dir, provider, task, budget.taskLimit, false, budget.profile.outputTokens);
    try {
      const { sessionId } = await host.service.createSession({ title: task.id });
      await host.service.submit({ sessionId, requestId: randomUUID(), text: task.prompt });
      const view = await idle(host.service, sessionId, task, decisions, budget.taskLimit);
      const run = (await host.service.getObservability({ sessionId })).runs.at(-1);
      const trace = buildTrace({ task, workspace, key, history: view.messages, calls, tools: run?.tools ?? [],
        phase: 'answer', summary: undefined, editAfter: undefined, limit: budget.taskLimit,
        transitionAt: undefined, outputTokens: budget.profile.outputTokens });
      const files = readdirSync(workspace, { recursive: true, withFileTypes: true });
      const names = files.filter(f => f.isFile()).map(f =>
        relative(workspace, join(f.parentPath, f.name)).replaceAll('\\', '/'));
      const integrity = files.every(f => f.isFile() || f.isDirectory()) &&
        Object.entries(task.files).every(([name, text]) =>
          names.includes(name) && readFileSync(join(workspace, name), 'utf8') === text) &&
        names.every(n => Object.hasOwn(task.files, n) || task.outputs.includes(n));
      const artifacts: Record<string, string> = {};
      for (const name of task.outputs) {
        if (!names.includes(name)) continue;
        const path = join(workspace, name);
        if (statSync(path).size > 32_000) throw new Error('Overlong artifact');
        const text = readFileSync(path, 'utf8');
        // Never silently change scored bytes during evidence export.
        if (cleanText(text, workspace, key) !== text) throw new Error('Cannot safely export artifact');
        artifacts[name] = text;
      }
      const results = trace.turns.flatMap(t => t.kind === 'assistant' ? t.actions : []);
      const writes = results.filter(a => a.name === 'write_file' && a.error === false);
      if (!integrity || writes.some(a => a.approval !== 'approved')) budget.stop('fixture_boundary');
      const missing = task.outputs.filter(n => !Object.hasOwn(artifacts, n));
      const completed = run?.status === 'completed' && run.finishReason === 'stop';
      const offlineOk = !live && completed && !missing.length && !decisions.denials &&
        decisions.approvals === task.outputs.length && !results.some(a => a.error) &&
        trace.totalReads === Object.keys(task.files).length + task.outputs.length &&
        Object.values(artifacts).every(text => text === 'offline fixture\n');
      return {
        id: task.id, calls, elapsedMs: Date.now() - start, status: run?.status ?? null,
        error: run?.error?.code ?? null, completed, integrity, ...decisions, missing, artifacts,
        tools: results.length, failedTools: results.filter(a => a.error).length,
        warnings: trace.warnings, observations: trace.observations, turns: trace.turns, final: trace.final,
        ...(!live ? { offlineOk } : {}),
      };
    } finally { await host.close(); }
  } finally { dir.dispose(); }
}

export function checkReserve(spent: number, count: number) {
  const budget = new Budget('real_model', { workflows: count });
  const reserve = budget.maxRequests * workflowLimits.reserveCny;
  if (!Number.isFinite(spent) || spent < 0 || spent + reserve > 5) throw new Error('Outside session budget');
  return reserve;
}

async function main() {
  const network = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Ambient network disabled'); };
  const [batchArg, flag, spentArg, ...extra] = process.argv.slice(2);
  if (!/^[1-4]$/.test(batchArg ?? '') || extra.length ||
      !(flag === '--offline' && spentArg === undefined || flag === '--live' && /^(\d+)(\.\d+)?$/.test(spentArg ?? ''))) {
    throw new Error('Invalid selection');
  }
  const batch = Number(batchArg);
  const tasks = tasksFor(batch);
  const rev = revision();
  const mode = flag === '--live' ? 'real_model' : 'offline_replay';
  const budget = new Budget(mode, { workflows: tasks.length });
  let live: LiveInput | undefined;
  const spent = mode === 'real_model' ? Number(spentArg) : 0;
  const reserve = checkReserve(spent, tasks.length);
  if (mode === 'real_model') {
    const keyFile = process.env.HELMHARNESS_API_KEY_FILE;
    if (rev.dirty || process.env.HELMHARNESS_ALLOW_REAL_API !== '1' || !keyFile ||
        (process.env.HELMHARNESS_BASE_URL && process.env.HELMHARNESS_BASE_URL !== origin)) {
      throw new Error('Live mode disabled');
    }
    const key = readFileSync(keyFile, 'utf8').trim();
    if (!/^[\x21-\x7e]+$/.test(key)) throw new Error('Invalid key');
    live = { key, transport: network };
  }
  delete process.env.HELMHARNESS_API_KEY;
  delete process.env.HELMHARNESS_API_KEY_FILE;
  const path = reportFile(mode + '-hb-' + batch, rev);
  const startedAt = new Date().toISOString();
  const results: Awaited<ReturnType<typeof runTask>>[] = [];
  let core: Awaited<ReturnType<typeof runCase>> | undefined;
  let current: { id: string; calls: Call[] } | null = null;
  function snapshot(done = false) {
    const calls = [...(core?.calls ?? []), ...results.flatMap(r => r.calls), ...(current?.calls ?? [])];
    const metered = calls.filter(c => c.usage !== null);
    const unknown = live ? budget.attempts - metered.length : 0;
    const peak = Number(budget.estimatedPeakCny.toFixed(8));
    const summary = {
      done, stopped: budget.stopped, requests: budget.attempts, externalAttempts: live ? budget.attempts : 0,
      unknown, peakKnown: live && metered.length ? peak : null, peak: live && !unknown ? peak : null,
      notRun: tasks.slice(results.length).map(t => t.id),
    };
    saveReport(path, {
      ...rev, mode, source, inputSha256, batch, startedAt, updatedAt: new Date().toISOString(),
      origin, model, reasoningEffort: 'low', limits: budget.profile, maxRequests: budget.maxRequests,
      spentBefore: live ? spent : null, reserved: live ? reserve : null, pricing,
      summary, current, core, results,
    });
    return summary;
  }
  try {
    core = await runCase(coreCase(), budget, live, calls => { current = { id: 'core', calls }; snapshot(); });
    current = null;
    if (!core.passed) budget.stopped ??= 'core_failed';
    snapshot();
    console.log(JSON.stringify({ mode, batch, core: core.passed, failures: core.failures, path }));
    for (const task of tasks) {
      if (budget.stopped) break;
      const value = await runTask(task, budget, live, calls => { current = { id: task.id, calls }; snapshot(); });
      results.push(value);
      current = null;
      if (!live && !value.offlineOk) budget.stopped ??= 'offline_failed';
      snapshot();
      console.log(JSON.stringify({ mode, id: task.id, completed: value.completed,
        calls: value.calls.length, tools: value.tools, approvals: value.approvals, missing: value.missing.length,
        failures: value.failedTools, error: value.error }));
    }
  } catch {
    budget.stopped ??= 'host_or_fixture_error';
  } finally {
    const summary = snapshot(true);
    console.log(JSON.stringify({ ...summary, path }));
    if (summary.stopped || summary.unknown || summary.notRun.length) process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main().catch(() => {
    console.error('Cannot run workflow panel. Check pinned inputs, budget, clean build and explicit authorization.');
    process.exitCode = 1;
  });
}
