import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { HistoryMessage } from '../../packages/runtime/dist/index.js';
import type { ToolCallTrace } from '../../apps/server/src/observability/types.ts';
import { coverage, scoreBabi } from './babi.ts';
import { toolsFor, type Exercise } from './cases.ts';
import { matchesAnswer } from './grade.ts';
import { limits, type Call } from './transport.ts';

/** Explicit allowlist. Never serialize a provider message, request, environment or reasoning field. */
export function cleanText(text: string, workspace: string, key: string) {
  for (const value of [key, workspace, dirname(workspace), homedir()]) {
    if (!value || value === '.') continue;
    for (const form of [value, value.replaceAll('\\', '/'), JSON.stringify(value).slice(1, -1)]) {
      text = text.replaceAll(form, '[redacted]');
    }
  }
  return text.replace(/\b(?:bearer\s+\S+|sk-[\w-]{8,})/gi, '[redacted]')
    .replace(/(?:[a-z]:[/\\]+users[/\\]+|\/(?:home|Users)\/)[^/\\\s"]+/gi, '[home]')
    .slice(0, 8_192);
}

export function buildTrace(input: {
  task: Exercise; workspace: string; key: string; history: readonly HistoryMessage[];
  calls: Call[]; tools: readonly ToolCallTrace[]; phase: string; summary: string | undefined;
  editAfter: string | undefined; limit: number; outputTokens?: number; transitionAt: number | undefined;
}) {
  const { task, history, calls, phase } = input;
  const clean = (s: string) => cleanText(s, input.workspace, input.key);
  const tools = new Map(input.tools.map(t => [t.toolCallId, t]));
  const results = new Map(history.flatMap(m => m.role === 'tool' ? [[m.toolCallId, m] as const] : []));
  const warnings = new Set<string>();
  const observations = new Set<string>();
  const reads = new Map<string, Set<string>>();
  const previous = new Map<string, { step: number; args: unknown }>();
  // An immediately preceding failed action can explain a fallback without
  // establishing retry ancestry. Never infer a response within the same batch.
  let previousError: { name: string; args: unknown; step: number } | undefined;
  let changed = false;
  let step = 0;
  let userTurns = 0;
  let readRounds = 0;
  let totalReads = 0;
  const turns = [];
  for (const m of history) {
    if (m.role === 'user') {
      userTurns++;
      previousError = undefined;
      turns.push({ kind: 'user' as const, content: clean(m.content) });
      continue;
    }
    if (m.role !== 'assistant') continue;
    step++;
    const priorReads = new Set(reads.keys());
    const fallback = previousError;
    previousError = undefined;
    const actions = m.toolCalls.map(c => {
      const name = toolsFor(task).includes(c.name) ? c.name : 'unexpected';
      const result = results.get(c.id);
      const trace = tools.get(c.id);
      let path = '';
      let args: unknown;
      try {
        const parsed = JSON.parse(c.argumentsJson);
        args = parsed;
        const value = parsed?.path;
        if (typeof value === 'string') path = value.replace(/^\.[\\/]/, '');
      } catch { warnings.add('malformed_arguments'); }
      if (!result) warnings.add('missing_result');
      const explicit = trace?.retryOfToolCallId ? previous.get(trace.retryOfToolCallId) : undefined;
      const prior = explicit ?? (fallback && fallback.name === name && m.toolCalls.length === 1 ? fallback : undefined);
      if (name !== 'unexpected' && result?.isError && trace?.execution === 'execution_error'
        && m.toolCalls.length === 1 && args !== undefined) previousError = { step, args, name };
      if (prior) {
        if (prior.step === step) observations.add('same_batch_after_error');
        else if (args !== undefined && isDeepStrictEqual(prior.args, args)) observations.add('same_args_retry');
        else observations.add('changed_args_after_error');
      }
      previous.set(c.id, { step, args });
      if (name === 'read_file' && result && !result.isError) {
        totalReads++;
        const seen = reads.get(path) ?? new Set<string>();
        if (seen.has(result.content)) warnings.add('duplicate_read');
        seen.add(result.content);
        reads.set(path, seen);
        if (changed && path === task.edit?.path) observations.add('post_edit_read');
      }
      if (name === 'edit') {
        if (!priorReads.has(path)) warnings.add('no_prior_file_read');
        if (result && !result.isError) changed = true;
      }
      if (['list', 'glob'].includes(name) && task.id !== 'discover_artifact') observations.add('discovery');
      if (name === 'unexpected') warnings.add('unexpected_tool');
      return {
        name, args: name === 'unexpected' ? null : clean(c.argumentsJson),
        ...(prior ? { relation: explicit ? 'explicit_retry' : 'adjacent_after_error', priorStep: prior.step } : {}),
        output: result ? clean(result.content) : null, error: result?.isError ?? null,
        approval: trace?.approvalDecision ?? null, elapsedMs: trace?.durationMs ?? null,
        startedAt: trace?.startedAt ?? null, finishedAt: trace?.finishedAt ?? null,
      };
    });
    if (actions.some(a => a.name === 'read_file')) readRounds++;
    if (actions.length > 1) observations.add('batched_tools');
    if (task.transition && userTurns === 1 && m.content.includes(task.answer)) warnings.add('early_disclosure');
    const request = step + (task.transition === 'compact' && userTurns > 1 ? 1 : 0);
    turns.push({ kind: 'assistant' as const, request, finish: m.finishReason, content: clean(m.content), actions });
  }
  if (input.limit > 1 && calls.length === input.limit && task.id !== 'core') observations.add('last_step');
  if (calls.some(c => (c.usage?.completionTokens ?? 0) >= 0.9 * (input.outputTokens ?? limits.outputTokens))) warnings.add('near_output_cap');
  if (calls.some(c => c.finishReason === 'length')) warnings.add('truncated');
  if (task.babi?.arm === 'files' && readRounds > 1) observations.add('sequential_reads');
  const last = history.at(-1);
  const answer = (phase === 'continuation' || phase === 'answer') && last?.role === 'assistant'
    && !last.toolCalls.length ? last.content : '';
  const item = task.babi;
  const score = item ? scoreBabi(item, answer) : null;
  const covered = item?.arm === 'files' ? coverage(task, history) : null;
  if (score?.unknown.length) warnings.add('nonexistent_citation');
  if (covered && score?.cited.some(id => !covered.has(id))) warnings.add('citation_not_observed');
  const answerExact = score?.answerExact ?? matchesAnswer(task, answer);
  if (answerExact && last?.role === 'assistant' && last.finishReason !== 'stop') warnings.add('incomplete_answer');
  return {
    id: task.id, answerExact, expected: clean(task.answer), final: clean(answer), turns,
    warnings: [...warnings], observations: [...observations], totalReads, readRounds,
    ...(task.note ? { note: clean(task.note) } : {}),
    ...(task.edit ? { edit: { path: task.edit.path, before: clean(task.files[task.edit.path]!),
      expected: clean(task.edit.deny ? task.files[task.edit.path]! : task.edit.after),
      actual: input.editAfter === undefined ? null : clean(input.editAfter) } } : {}),
    ...(input.transitionAt === undefined ? {} : { transition: { kind: task.transition,
      afterRequest: input.transitionAt, summary: input.summary === undefined ? null : clean(input.summary) } }),
    ...(item && score ? { babi: {
      task: item.task, index: item.index, line: item.line, arm: item.arm, question: item.question,
      factCount: item.facts.length, covered: covered ? [...covered] : null, gold: item.support, ...score,
    } } : {}),
  };
}

export type Trace = ReturnType<typeof buildTrace>;
