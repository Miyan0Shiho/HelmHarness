import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HistoryMessage } from '@helmharness/runtime';
import { babiBlock, exercise, scoreBabi } from '../../../scripts/eval/babi.ts';
import { baselineCases, coreCase, toolsFor } from '../../../scripts/eval/cases.ts';
import { grade, matchesAnswer, validateRead } from '../../../scripts/eval/grade.ts';
import { runCase } from '../../../scripts/eval/run-case.ts';
import { auditTrace, scoreReports } from '../../../scripts/eval/score-audit.ts';
import { selectTasks } from '../../../scripts/eval/suite.ts';
import { buildTrace, cleanText, type Trace } from '../../../scripts/eval/trace.ts';
import { Budget, type Call } from '../../../scripts/eval/transport.ts';

const row = {
  task: 2, index: 2, line: 5, question: 'Where is the cup?',
  facts: [[1, 'Pat picked up the cup.'], [2, 'Jo went north.'], [4, 'Pat went home.']] as [number, string][],
  answer: 'home', support: [1, 4],
};
const files = exercise(row, 'files');
const inline = exercise(row, 'inline');

test('the final sanitized body is tied to one SDK dispatch and conflicting mock reports stop the guard', async () => {
  let checked = false;
  const core = coreCase();
  const outcome = await runCase(core, new Budget('offline_replay', 1), undefined, undefined, undefined, bundle => {
    const sent = bundle.events.filter(r => r.kind === 'transport.dispatched');
    const projected = bundle.events.filter(r => r.kind === 'transport.forwarded');
    assert.equal(projected.length, sent.length);
    assert.equal(bundle.overview.overall.dispatches, sent.length);
    assert.ok(sent.length);
    for (const [i, event] of projected.entries()) {
      assert.equal(event.dispatchId, sent[i]!.dispatchId);
      assert.equal(event.fields['route'], 'replay');
      assert.ok(Number(event.fields['bytes']) <= Number(sent[i]!.fields['bytes']));
      assert.equal(event.fields['transform'], Number(event.fields['bytes']) === Number(sent[i]!.fields['bytes'])
        ? 'unchanged' : 'workspace_normalized');
    }
    checked = true;
  });
  assert.ok(outcome.passed && checked);
  const guard = new Budget('real_model', 1);
  let requests = 0;
  const stopped = await runCase(core, guard, { key: 'local-fixture', transport: async () => {
    requests++;
    const parts = [
      { choices: [{ index: 0, delta: { content: 'local' }, finish_reason: 'stop' }] },
      ...[23, 24].map(n => ({ choices: [], usage: { prompt_tokens: 100, completion_tokens: n, total_tokens: 100 + n } })),
    ];
    return new Response(parts.map(x => 'data: ' + JSON.stringify(x)).join('\n\n') + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  } }, undefined, undefined, bundle => {
    assert.equal(bundle.overview.overall.conflicting, 1);
    assert.equal(bundle.overview.overall.totalTokens, 0);
  });
  assert.equal(guard.stopped, 'conflicting_usage');
  assert.equal(requests, 1);
  assert.equal(stopped.calls[0]?.usage, null);
});

test('paired arms expose the same facts only at the intended stage and fix the test split', () => {
  assert.deepEqual(toolsFor(inline), []);
  assert.deepEqual(toolsFor(files), ['read_file']);
  assert.deepEqual(inline.files, {});
  assert.ok(!files.prompt.includes('home'));
  assert.ok(inline.prompt.includes(Object.values(files.files).join('\n')));
  assert.ok(!inline.prompt.includes('"home"') && !inline.prompt.includes('[1,4]'));
  assert.throws(() => babiBlock(1, Buffer.from(JSON.stringify([row]))), /Unexpected/);
  assert.throws(() => babiBlock(6, Buffer.from('[]')), /Invalid/);
});

test('answer, fact IDs and JSON compliance are independent, supporting fact order is immaterial', () => {
  assert.ok(matchesAnswer(files, '{"support":[4,1],"answer":"home"}'));
  assert.equal(scoreBabi(files.babi!, '{"answer":"home"}').answerExact, true);
  assert.ok(!matchesAnswer(files, '{"support":[1,4,4],"answer":"home"}'));
  assert.ok(!matchesAnswer(files, '{"support":[1,4],"answer":"home","other":1}'));
  assert.ok(!matchesAnswer(files, '{"support":["1",4],"answer":"home"}'));
  assert.equal(scoreBabi(files.babi!, '{"answer":"wrong","support":[1,4]}').supportExact, true);
  assert.ok(!matchesAnswer(files, 'not JSON'));
  const guessed = scoreBabi(files.babi!, '{"support":[4,3],"answer":"home"}');
  assert.ok(guessed.answerExact && !guessed.supportExact);
  assert.deepEqual(guessed.unknown, [3]);
  assert.deepEqual(guessed.missing, [1]);
  assert.deepEqual(guessed.extra, [3]);
});

test('a correct answer is insufficient without all source lines and matching tool results', async () => {
  const repeated = { ...files, replay: [files.replay[0]!, files.replay[0]!] };
  const traces: Trace[] = [];
  const result = await runCase(repeated, new Budget('offline_replay', { pairs: 20 }), undefined, undefined, t => traces.push(t));
  assert.deepEqual(result.failures, ['incomplete_read']);
  assert.equal(traces[0]?.answerExact, true);
  assert.deepEqual(traces[0]?.babi?.covered, [1, 2]);
  assert.deepEqual(traces[0]?.warnings, ['duplicate_read', 'citation_not_observed']);
  const partial = { ...files, replay: [{ name: 'read_file', input: { path: 'early.txt', limit: 1 } }, files.replay[1]!] };
  assert.deepEqual((await runCase(partial, new Budget('offline_replay', { pairs: 20 }))).failures, ['incomplete_read']);
  const messages: HistoryMessage[] = [
    { role: 'assistant', content: '', reasoning: '', toolCalls: [
      { id: 'a', name: 'read_file', argumentsJson: '{"path":"early.txt"}' },
    ], finishReason: 'tool_calls' },
    { role: 'tool', toolCallId: 'b', isError: false, content: Object.values(files.files).join('\n') },
    { role: 'assistant', content: '{"answer":"home","support":[1,3]}', reasoning: '', toolCalls: [], finishReason: 'stop' },
  ];
  assert.deepEqual(grade(files, messages, 0, 0), ['support_mismatch', 'nonexistent_citation', 'incomplete_read']);
});

test('duplicate reads are diagnosed even on a strict pass, with no change to the basic report', async () => {
  const task = { ...files, replay: [...files.replay, files.replay[0]!] };
  const traces: Trace[] = [];
  const result = await runCase(task, new Budget('offline_replay', { pairs: 20 }), undefined, undefined, t => traces.push(t));
  assert.ok(result.passed);
  assert.ok(!JSON.stringify(result).includes('picked up the cup'));
  assert.deepEqual(traces[0]?.warnings, ['duplicate_read']);
  assert.ok(traces[0]?.observations.includes('last_step'));
  assert.equal(traces[0]?.turns.length, 5);
  const ref = await runCase(inline, new Budget('offline_replay', { pairs: 20 }));
  assert.ok(ref.passed);
  assert.equal(ref.calls[0]?.tools, 0);
  assert.equal(ref.calls.length, 1);
});

test('traces retain approval outcome and post-edit state; valid verification reads differ from duplicates', async () => {
  for (const id of ['edit_port', 'approval_denied']) {
    const task = baselineCases().find(t => t.id === id)!;
    if (id === 'edit_port') task.replay.push(task.replay[0]!);
    const traces: Trace[] = [];
    const result = await runCase(task, new Budget('offline_replay', 1), undefined, undefined, t => traces.push(t));
    assert.deepEqual(result.failures, []);
    const trace = traces[0]!;
    assert.equal(trace.edit?.expected, trace.edit?.actual);
    assert.deepEqual(trace.warnings, []);
    if (id === 'edit_port') assert.ok(trace.observations.includes('post_edit_read'));
    const step = trace.turns[2]!;
    assert.equal(step.kind, 'assistant');
    assert.equal(step.actions[0]?.approval, id === 'edit_port' ? 'approved' : 'denied');
  }
});

test('audit excludes credentials, home paths and provider reasoning, and preserves visible output', () => {
  const key = 'fixture-secret';
  const workspace = homedir() + '/helm-eval-test/workspace';
  const text = [key, workspace, homedir(), 'Bearer example', 'sk-abcdefghij'].join(' ');
  const cleaned = cleanText(text, workspace, key);
  assert.ok(![key, 'helm-eval-', homedir(), 'example', 'abcdefghij'].some(x => cleaned.includes(x)));
  const history: HistoryMessage[] = [
    { role: 'assistant', content: text, reasoning: 'hidden-sentinel', toolCalls: [], finishReason: 'length' },
  ];
  const trace = buildTrace({ task: coreCase(), workspace, key, history, calls: [], tools: [], phase: 'continuation',
    summary: undefined, editAfter: undefined, limit: 4, transitionAt: 2 });
  assert.equal(trace.final, cleaned);
  assert.ok(!JSON.stringify(trace).includes('hidden-sentinel'));
  assert.ok(!JSON.stringify(trace).includes(key));
});

test('separate recovery via a fallback file from a repeated failed request', async () => {
  const task = baselineCases().find(t => t.id === 'missing_primary')!;
  const traces: Trace[] = [];
  for (const replay of [task.replay, [task.replay[0]!, ...task.replay]]) {
    await runCase({ ...task, replay }, new Budget('offline_replay', 1), undefined, undefined, t => traces.push(t));
  }
  assert.deepEqual(traces[0]?.observations, ['changed_args_after_error']);
  assert.ok(traces[1]?.observations.includes('same_args_retry'));
  for (const trace of traces) {
    const next = trace.turns[2]!;
    assert.equal(next.kind, 'assistant');
    assert.equal(next.actions[0]?.relation, 'adjacent_after_error');
    assert.equal(next.actions[0]?.priorStep, 1);
  }
});

test('offline audit checks actual file contents, visible output and historical grade separately', async () => {
  const traces: Trace[] = [];
  const result = await runCase(files, new Budget('offline_replay', { pairs: 1 }), undefined, undefined, t => traces.push(t));
  const trace = traces[0]!;
  const read = trace.turns[1]!;
  assert.equal(read.kind, 'assistant');
  assert.ok(auditTrace(files, trace, result).passed);
  assert.throws(() => auditTrace(files, { ...trace, final: '{}' }, result), /Inconsistent result/);
  assert.throws(() => auditTrace(files, trace, { ...result, passed: false }), /Inconsistent result/);
  read.content = "I'll read both files.";
  const withPreface = auditTrace(files, trace, result);
  assert.ok(withPreface.passed && withPreface.preamble);
  read.actions[0]!.output = 'early.txt';
  assert.throws(() => auditTrace(files, trace, result), /Recorded evidence/);
});

test('offline score collection preserves failed checks and rejects duplicate runs and mismatched traces', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'helm-score-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const traceFile = join(temp, 'trace-core.json');
  const reportFile = join(temp, 'report.json');
  const run = { mode: 'offline_replay', startedAt: '2026-01-01T00:00:00Z', gitCommit: 'a'.repeat(40), schemaVersion: 1 };
  const core = coreCase();
  core.replay = [];
  const result = await runCase(core, new Budget('offline_replay', 1), undefined, undefined,
    trace => writeFileSync(traceFile, JSON.stringify({ ...run, ...trace })));
  assert.equal(result.passed, false);
  const report = { ...run, traces: 'trace-<id>.json', suite: 'core', current: null, dirty: false,
    model: 'mock', reasoningEffort: 'low', origin: 'fixture', pricing: {}, limits: { perCase: 4, outputTokens: 512, bytes: 16000, retries: 0 },
    summary: { status: 'failed', passed: 0, failed: 1, planned: 1, completed: 1, requests: result.calls.length,
      notRun: [], externalAttempts: 0, reportedUsage: 0 }, results: [result] };
  writeFileSync(reportFile, JSON.stringify(report));
  const scores = scoreReports([reportFile]);
  assert.equal(scores.totals.core?.strict, 0);
  assert.equal(scores.totals.core?.cases, 1);
  assert.equal(scores.cost, null);
  assert.throws(() => scoreReports([reportFile, reportFile], true), /Duplicate run/);
  writeFileSync(reportFile, JSON.stringify({ ...report, gitCommit: 'b'.repeat(40) }));
  assert.throws(() => scoreReports([reportFile]), /Wrong trace/);
  writeFileSync(reportFile, JSON.stringify({ ...report, current: { id: 'core' } }));
  assert.throws(() => scoreReports([reportFile]), /Incomplete/);
});

test('a baseline tail excludes completed cases without changing the original step limits', () => {
  const remaining = selectTasks({ baselineFrom: 'memory_and_file' });
  assert.deepEqual(remaining.map(t => t.id), baselineCases().slice(15).map(t => t.id));
  const budget = new Budget('real_model', 1 + remaining.length);
  assert.equal(budget.maxRequests, 24);
  assert.ok(remaining.every(t => budget.limitFor(t.id) === 4));
  assert.throws(() => selectTasks({ baselineFrom: 'core' }));
  assert.throws(() => selectTasks({ baselineFrom: '../other' }));
});

test('acknowledgement checks include visible side notes and earlier assistant text, never tool data alone', () => {
  const task = coreCase();
  const history = (preface: string, final: string): HistoryMessage[] => [
    { role: 'assistant', content: preface, reasoning: '', toolCalls: [
      { id: 'a', name: 'read_file', argumentsJson: '{"path":"verification.txt"}' },
    ], finishReason: 'tool_calls' },
    { role: 'tool', toolCallId: 'a', isError: false, content: 'CANARY=' + task.answer },
    { role: 'assistant', content: final, reasoning: '', toolCalls: [], finishReason: 'stop' },
  ];
  assert.equal(validateRead(task, history('', '已读取')), null);
  assert.equal(validateRead(task, history('', '已读取\nInternal note: ' + task.answer)), 'early_disclosure');
  assert.equal(validateRead(task, history('Handoff: ' + task.answer, '已读取')), 'early_disclosure');
  assert.equal(validateRead(task, history('', 'Done')), 'ack_mismatch');
});

test('paired cost ceiling includes core and inline arms, rejects invalid metering', () => {
  const budget = new Budget('real_model', { pairs: 20 });
  assert.equal(budget.maxRequests, 104);
  assert.equal(new Budget('real_model', { pairs: 17 }).maxRequests, 89);
  assert.throws(() => new Budget('real_model', { pairs: 0 }));
  assert.throws(() => new Budget('real_model', { pairs: 21 }));
  assert.throws(() => selectTasks({ babi: 1, fromTask: 21 }), /Invalid first category/);
  assert.equal(budget.limitFor(files.id), 4);
  assert.equal(budget.limitFor('core'), 4);
  assert.throws(() => budget.admit(1, inline.id), /request_limit/);
  assert.throws(() => new Budget('real_model', { pairs: 20 }, true));
  for (const hit of [-1, NaN, 0.5]) {
    assert.throws(() => new Budget('real_model', { pairs: 20 }).charge({} as Call,
      { promptTokens: 10, completionTokens: 10, totalTokens: 20, cachedPromptTokens: hit }), /invalid_usage/);
  }
});
