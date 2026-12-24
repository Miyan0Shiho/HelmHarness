/** Recompute scores from explicit local audit files. Never imports a model client at runtime. */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { babiBlock, dataset, scoreBabi } from './babi.ts';
import { baselineCases, coreCase, type Exercise } from './cases.ts';
import { matchesAnswer } from './grade.ts';
import type { runCase } from './run-case.ts';
import type { Trace } from './trace.ts';

type Result = Awaited<ReturnType<typeof runCase>>;
type Run = { mode: 'real_model' | 'offline_replay'; gitCommit: string; startedAt: string; schemaVersion: number };
type Report = Run & {
  current: unknown; traces: string; model: string; origin: string; reasoningEffort: string; dirty: boolean;
  limits: { perCase: number; outputTokens: number; bytes: number; retries: number; inlineRequests?: number };
  pricing: object; dataset?: object; results: Result[];
  suite: 'baseline' | 'core' | { babi: number; fromTask?: number } | { baselineFrom: string };
  summary: { status: string; planned: number; completed: number; passed: number; failed: number;
    notRun: string[]; requests: number; externalAttempts: number; reportedUsage: number };
};

class AuditError extends Error {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new AuditError(message);
}
function plan(report: Report) {
  const suite = report.suite;
  if (suite === 'core') return [coreCase()];
  if (suite === 'baseline') return [coreCase(), ...baselineCases()];
  check(typeof suite === 'object', 'Use core, baseline or bAbI reports with four-step limits');
  if ('baselineFrom' in suite) {
    const tasks = baselineCases();
    const index = tasks.findIndex(t => t.id === suite.baselineFrom);
    check(index >= 0, 'Unknown baseline segment');
    return [coreCase(), ...tasks.slice(index)];
  }
  const from = suite.fromTask ?? 1;
  check(isDeepStrictEqual(report.dataset, dataset) && report.limits.inlineRequests === 1 &&
    Number.isInteger(from) && from >= 1 && from <= 20, 'Unexpected dataset or control settings');
  return [coreCase(), ...babiBlock(suite.babi).slice((from - 1) * 2)];
}

/** Verify the source of each grade, without altering historical pass/fail or trusting claimed coverage. */
export function auditTrace(task: Exercise, t: Trace, result: Result) {
  const item = task.babi;
  const last = t.turns.at(-1);
  const actions = t.turns.flatMap(turn => turn.kind === 'assistant' ? turn.actions : []);
  const preamble = t.turns.some(turn => turn.kind === 'assistant' && turn.actions.length && turn.content.trim());
  const stopped = result.calls.at(-1)?.finishReason === 'stop';
  // Only the core, release and memory tickets are regenerated on each run.
  const dynamic = task.transition || task.id === 'active_release' || task.id === 'memory_recall';
  const expected = dynamic ? t.expected : task.answer;
  const source = t.turns[0];
  check(source?.kind === 'user' && source.content === task.prompt, 'Unexpected input');
  if (task.edit) {
    const before = task.files[task.edit.path];
    check(t.edit?.path === task.edit.path && t.edit.before === before &&
      t.edit.expected === (task.edit.deny ? before : task.edit.after), 'Unexpected edit target');
  }
  const score = item && scoreBabi(item, t.final);
  const answer = score?.answerExact ?? matchesAnswer({ ...task, answer: expected }, t.final);
  check(t.id === task.id && result.id === task.id && t.answerExact === answer && t.expected === expected &&
    result.passed === !result.failures.length && actions.length === result.metrics.toolCalls, 'Inconsistent result');
  if (item && score) {
    check(t.final === (last?.kind === 'assistant' && !last.actions.length ? last.content : ''), 'Mismatched final output');
    const covered = new Set<number>();
    for (const action of actions) {
      if (action.name !== 'read_file' || action.error !== false || !action.output) continue;
      let path;
      try { path = JSON.parse(action.args ?? '')?.path; } catch { continue; }
      if (typeof path !== 'string') continue;
      const file = path.replace(/^\.[\\/]/, '');
      if (!Object.hasOwn(task.files, file)) continue;
      const lines = new Set(action.output.split('\n'));
      for (const line of task.files[file]!.split('\n')) {
        if (lines.has(line)) covered.add(Number(line.match(/^\[(\d+)\]/)?.[1]));
      }
    }
    const ids = item.arm === 'inline' ? null : [...covered];
    check(isDeepStrictEqual(t.babi, {
      task: item.task, index: item.index, line: item.line, arm: item.arm, question: item.question,
      factCount: item.facts.length, covered: ids, gold: item.support, ...score,
    }), 'Recorded evidence differs from delivered facts or output');
    const delivered = item.arm === 'inline' ? !actions.length : covered.size === item.facts.length;
    const eligible = delivered && stopped && score.answerExact && score.formatOk && score.supportExact &&
      actions.every(a => a.error === false && a.name === 'read_file');
    // The original runner additionally checks workspace state, unavailable in the exported transcript.
    check(!result.passed || eligible, 'Strict pass with missing evidence or invalid output');
  }
  if (result.passed) {
    check(answer && stopped && last?.kind === 'assistant' && last.content === t.final &&
      (!t.edit || t.edit.expected === t.edit.actual), 'Strict pass with a different final state');
  }
  return {
    id: t.id, arm: item?.arm ?? (t.id === 'core' ? 'core' : 'baseline'), passed: result.passed,
    answer, stopped, support: score?.supportExact, format: score?.formatOk,
    preamble, warnings: t.warnings, calls: result.calls, tools: actions.length,
  };
}
type Row = ReturnType<typeof auditTrace>;
function counts(rows: Row[]) {
  const n = (predicate: (r: Row) => unknown) => rows.filter(predicate).length;
  return {
    cases: rows.length, answer: n(r => r.answer), strict: n(r => r.passed),
    ...(rows.some(r => r.support !== undefined) ? { support: n(r => r.support), format: n(r => r.format) } : {}),
    passedWithWarning: n(r => r.passed && r.warnings.length), passedWithPreamble: n(r => r.passed && r.preamble),
    passedForReview: n(r => r.passed && (r.preamble || r.warnings.length)),
    requests: rows.reduce((a, r) => a + r.calls.length, 0), tools: rows.reduce((a, r) => a + r.tools, 0),
    truncated: n(r => r.calls.some(c => c.finishReason === 'length')),
  };
}
function groups(rows: Row[]) {
  return Object.fromEntries(['core', 'baseline', 'files', 'inline'].map(arm =>
    [arm, counts(rows.filter(r => r.arm === arm))]));
}

export function scoreReports(paths: string[], allowSegments = false) {
  check(paths.length, 'Usage: node scripts/eval/score-audit.ts [--allow-segments] <report.json> ...');
  const rows: Row[] = [];
  const runs = new Set<string>();
  const seen = new Set<string>();
  const planned = new Set<string>();
  const byCommit = new Map<string, Row[]>();
  let settings: object | undefined;
  let mode: Run['mode'] | undefined;
  for (const path of paths) {
    const r: Report = JSON.parse(readFileSync(path, 'utf8'));
    const { mode: currentMode, model, reasoningEffort, origin, limits, pricing, results, summary: s } = r;
    const live = currentMode === 'real_model';
    const options = { currentMode, model, reasoningEffort, origin, pricing, bytes: limits.bytes,
      perCase: limits.perCase, outputTokens: limits.outputTokens, retries: limits.retries };
    settings ??= options;
    mode ??= currentMode;
    check(r.schemaVersion === 1 && r.traces === 'trace-<id>.json' && (live || currentMode === 'offline_replay') &&
      !r.dirty && /^[a-f0-9]{40}$/.test(r.gitCommit) && !runs.has(r.startedAt) &&
      isDeepStrictEqual(settings, options) && limits.perCase === 4 && limits.retries === 0, 'Duplicate run, dirty tree or mixed settings');
    runs.add(r.startedAt);
    check(allowSegments || ((!byCommit.size || byCommit.has(r.gitCommit)) && !s.notRun.length),
      'Partial or mixed revisions require --allow-segments');
    const tasks = plan(r);
    for (const task of tasks) planned.add(task.id);
    const calls = results.flatMap(v => v.calls);
    check(r.current === null && ['passed', 'failed'].includes(s.status) && results.length &&
      s.completed === results.length && s.planned === tasks.length && s.passed === results.filter(v => v.passed).length &&
      s.failed === results.length - s.passed && (results[0]!.passed || results.length === 1) &&
      isDeepStrictEqual([...results.map(v => v.id), ...s.notRun], tasks.map(t => t.id)), 'Incomplete or inconsistent task list');
    check(calls.length === s.requests && s.externalAttempts === (live ? s.requests : 0) &&
      s.reportedUsage === calls.filter(c => c.usage).length && (live || s.reportedUsage === 0) &&
      calls.every(c => c.bodyBytes > 0 && c.bodyBytes <= limits.bytes && (c.usage
        ? Number.isFinite(c.estimatedPeakCny) && c.usage.completionTokens <= limits.outputTokens
        : c.estimatedPeakCny === null)), 'Inconsistent usage');
    const part = results.map((v, i) => {
      const task = tasks[i]!;
      check(task.id === 'core' || !seen.has(task.id), 'Task counted more than once');
      seen.add(task.id);
      check(v.calls.length <= (task.babi?.arm === 'inline' ? 1 : limits.perCase), 'Request limit exceeded');
      const t: Run & Trace = JSON.parse(readFileSync(join(dirname(path), 'trace-' + task.id + '.json'), 'utf8'));
      check(t.mode === currentMode && t.gitCommit === r.gitCommit && t.startedAt === r.startedAt &&
        t.schemaVersion === r.schemaVersion, 'Wrong trace for run');
      return auditTrace(task, t, v);
    });
    check(part.filter(v => v.arm === 'files').length === part.filter(v => v.arm === 'inline').length,
      'Incomplete pair within a run');
    byCommit.set(r.gitCommit, [...(byCommit.get(r.gitCommit) ?? []), ...part]);
    rows.push(...part);
  }
  const index = new Map(rows.map(v => [v.id, v]));
  const pairs = rows.filter(v => v.arm === 'files').map(f => [f, index.get(f.id.replace(/-files$/, '-inline'))!] as const);
  const stopped = pairs.filter(([f, i]) => f.stopped && i.stopped);
  const calls = rows.flatMap(r => r.calls);
  const metered = calls.filter(c => c.usage);
  const known = Number(metered.reduce((sum, c) => sum + c.estimatedPeakCny!, 0).toFixed(8));
  const cost = mode === 'real_model' ? { missingUsage: calls.length - metered.length,
    meteredPeakCny: metered.length ? known : null, estimatedPeakCny: metered.length === calls.length ? known : null } : null;
  return {
    mode, runs: runs.size, requests: calls.length, cost, totals: groups(rows),
    notRun: [...planned].filter(id => !seen.has(id)),
    pairs: { n: pairs.length, both: pairs.filter(([f, i]) => f.passed && i.passed).length,
      filesOnly: pairs.filter(([f, i]) => f.passed && !i.passed).length,
      inlineOnly: pairs.filter(([f, i]) => !f.passed && i.passed).length,
      neither: pairs.filter(([f, i]) => !f.passed && !i.passed).length },
    bothStopped: { n: stopped.length, files: counts(stopped.map(([f]) => f)), inline: counts(stopped.map(([, i]) => i)) },
    byCommit: Object.fromEntries([...byCommit].map(([key, values]) => [key, groups(values)])),
  };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const allow = args[0] === '--allow-segments';
    console.log(JSON.stringify(scoreReports(allow ? args.slice(1) : args, allow), null, 2));
  } catch (e) {
    console.error(e instanceof AuditError ? e.message : 'Cannot read audit, check fixtures, reports and trace files.');
    process.exitCode = 1;
  }
}
