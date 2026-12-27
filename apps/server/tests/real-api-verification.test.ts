import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ApprovalRequest, ProviderRequest } from '@helmharness/runtime';
import { sessionBase } from '../src/session-instructions.ts';
import { baselineCases, coreCase, toolsFor } from '../../../scripts/eval/cases.ts';
import { selectTasks } from '../../../scripts/eval/suite.ts';
import { answerClass, matchesAnswer, matchesEdit } from '../../../scripts/eval/grade.ts';
import { replayTransport } from '../../../scripts/eval/replay.ts';
import { fullProfilePreview, runCase } from '../../../scripts/eval/run-case.ts';
import { Budget, estimateCny, guardedProvider, limits, origin, stats, type Call } from '../../../scripts/eval/transport.ts';

const key = 'not-a-real-api-key';
const usage = {
  prompt_tokens: 1024, completion_tokens: 64, total_tokens: 1088,
  prompt_cache_hit_tokens: 512, prompt_cache_miss_tokens: 512,
  completion_tokens_details: { reasoning_tokens: 7 },
};
async function metered(response: Response) {
  const tail = JSON.stringify({ choices: [], usage });
  return new Response((await response.text()).replace('data: [DONE]', 'data: ' + tail + '\n\ndata: [DONE]'),
    { headers: { 'content-type': 'text/event-stream' } });
}

test('CLI fails closed before calling fetch for missing opt-in, invalid suite or foreign endpoint', () => {
  const url = new URL('../../../scripts/verify-real-api.ts', import.meta.url);
  for (const [optIn, base, args, reason, file] of [
    ['', origin, '', 'disabled', 'nonexistent-credential'],
    ['1', origin, '', 'invalid API key', 'package.json'],
    ['1', origin, '--suite=unknown', 'Usage'],
    ['1', origin, '--babi=4@21', 'Usage'],
    ['1', origin, '--babi=0', 'Usage'],
    ['1', 'https://another.invalid', '', 'non-official'],
    ['1', origin + '/unknown', '', 'non-official'],
  ] as const) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      'globalThis.fetch = () => { process.exit(88) }; process.argv = ["node","verify",...process.argv.slice(1)]; await import('
        + JSON.stringify(url.href) + ')', '--', ...(args ? [args] : [])], {
      cwd: fileURLToPath(new URL('../../../', import.meta.url)), encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, HELMHARNESS_API_KEY_FILE: file ?? '', HELMHARNESS_ALLOW_REAL_API: optIn, HELMHARNESS_API_KEY: key, HELMHARNESS_BASE_URL: base },
    });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(reason));
    assert.ok(!result.stderr.includes(key));
  }
});

test('core exercises SDK SSE, real file, summary usage, SQLite and no-reread; no real network', async () => {
  const task = coreCase();
  const budget = new Budget('real_model', 1);
  const replay = replayTransport(task);
  const snapshots: string[] = [];
  const result = await runCase(task, budget, { key, transport: async (url, init) => {
    assert.equal(url, origin + '/chat/completions');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.deepEqual([...new Headers(init?.headers).keys()].sort(), ['accept', 'authorization', 'content-type']);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + key);
    assert.equal(typeof init?.body, 'string');
    snapshots.push(String(init?.body));
    return metered(await replay(url, init));
  } });
  assert.deepEqual(result.failures, []);
  assert.equal(budget.stopped, null);
  assert.equal(budget.attempts, 4);
  assert.deepEqual(snapshots.map(body => stats(body).names), [['read_file'], ['read_file'], [], ['read_file']]);
  assert.ok(snapshots.every(body => !body.includes(key) && !body.includes('helm-eval-')
    && !body.includes(JSON.stringify(homedir()).slice(1, -1)) && Buffer.byteLength(body) <= limits.bytes));
  const system = JSON.parse(snapshots[0]!).messages[0];
  assert.equal(system.role, 'system');
  assert.match(system.content, /Honor exact output constraints/);
  assert.doesNotMatch(system.content, /\b(?:artifact_publish|ask_user|memory_note|doc_edit)\b/);
  assert.match(system.content, /All assistant text is user-visible/);
  assert.ok(!snapshots[0]!.includes(task.answer));
  assert.ok(snapshots[1]!.includes(task.answer) && snapshots[2]!.includes(task.answer));
  assert.ok(snapshots[3]!.includes(task.answer) && !snapshots[3]!.includes('CANARY='));
  assert.equal(result.checkpoint?.cutIndex, 4);
  assert.deepEqual(result.metrics.tools, ['read_file']);
  assert.ok(result.calls.every(c => c.status === 200 && c.usage?.reasoningTokens === 7));
  assert.equal(budget.estimatedPeakCny, 4 * (512 * 2 + 512 * 0.04 + 64 * 8) / 1_000_000);
  assert.ok(!JSON.stringify(result).includes(task.answer));
});

test('full registry is measured locally; restricted host exposes only fixture tools', async () => {
  const task = coreCase();
  const preview = await fullProfilePreview(task);
  assert.ok(preview.tools > toolsFor(task).length);
  const budget = new Budget('offline_replay', 1);
  const result = await runCase(task, budget);
  assert.equal(result.passed, true);
  assert.ok(result.calls[0]!.toolBytes < preview.toolBytes);
  // Aside from the exact, JSON-encoded host advice, both catalogs must
  // carry the same task payload. Preserve the original size invariant.
  const promptBytes = (tools?: readonly string[]) => Buffer.byteLength(JSON.stringify(sessionBase('.',tools).text));
  const removed = promptBytes() - promptBytes(toolsFor(task));
  assert.ok(removed > 0);
  assert.equal(result.calls[0]!.messageBytes + removed, preview.messageBytes);
  assert.ok(result.calls.every(c => c.usage === null && c.estimatedPeakCny === null));
});

test('429, 5xx, redirect, offline and missing usage each halt after one transport attempt', async () => {
  for (const status of [429, 502, 307, 0, 200]) {
    const budget = new Budget('real_model', 1);
    let attempts = 0;
    const task = coreCase();
    const result = await runCase(task, budget, { key, transport: async () => {
      attempts++;
      if (!status) throw new TypeError('no network');
      if (status === 200) return replayTransport(task)(origin);
      return new Response('{}', { status });
    } });
    assert.equal(result.passed, false);
    assert.equal(attempts, 1);
    assert.equal(budget.attempts, 1);
    assert.equal(budget.stopped, status === 200 ? 'missing_usage' : status ? 'http_' + status : 'network_error');
    assert.ok(result.calls.every(c => !c.usage));
  }
});

test('a 200 stream ending without a valid turn retains diagnostics but never reports a final charge', async () => {
  for (const withUsage of [true, false]) {
    const task = coreCase();
    const budget = new Budget('real_model', 1);
    const result = await runCase(task, budget, { key, transport: async () => {
      const chunk = { choices: [{ index: 0, delta: { content: 'untrusted-partial' }, finish_reason: null }] };
      const stream = new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
      return withUsage ? metered(stream) : stream;
    } });
    assert.equal(budget.stopped, 'provider_or_protocol_error');
    assert.equal(result.calls.length, 1);
    const call = result.calls[0]!;
    assert.equal(call.status, 200);
    assert.equal(call.usage, null);
    assert.equal(call.estimatedPeakCny, null);
    assert.equal(call.streamFailure?.code, 'provider_protocol');
    assert.equal(call.streamFailure?.content, true);
    assert.equal(call.streamFailure?.lastReportedUsage?.totalTokens, withUsage ? usage.total_tokens : undefined);
    assert.ok(!JSON.stringify(result).includes('untrusted-partial'));
    assert.throws(() => budget.admit(0));
  }
});

test('oversize UTF-8 body, foreign tool and credential echo fail before dispatch', async () => {
  const input: ProviderRequest = {
    model: 'deepseek-flash', instructions: 'test', messages: [{ role: 'user', content: 'test' }], tools: [],
  };
  for (const [expected, change] of [
    ['body_limit', { instructions: '大'.repeat(6_000) }],
    ['unexpected_tool', { tools: [{ name: 'shell', inputSchema: {}, description: 'shell', requiresApproval: true }] }],
    ['private_input', { instructions: key }],
  ] as const) {
    const budget = new Budget('real_model', 1);
    let sent = 0;
    const provider = guardedProvider({ key, budget, calls: [], workspace: 'unused-fixture', allowed: ['read_file'],
      transport: async () => { sent++; throw new Error('must not dispatch'); } });
    await assert.rejects(async () => {
      for await (const _ of provider.stream({ ...input, ...change }, { signal: new AbortController().signal })) { /* drain */ }
    });
    assert.equal(sent, 0);
    assert.equal(budget.attempts, 0);
    assert.equal(budget.stopped, expected);
  }
});

test('per-case and global request caps, anomalous usage and cost reserve fail closed', () => {
  assert.throws(() => new Budget('real_model', 22));
  const budget = new Budget('real_model', 1);
  for (let i = 0; i < 4; i++) budget.admit(i);
  assert.throws(() => budget.admit(0), /request_limit/);
  assert.throws(() => new Budget('real_model', 2).admit(4), /request_limit/);
  const call: Call = { bodyBytes: 100, toolBytes: 0, messageBytes: 80, tools: 0, status: 200,
    elapsedMs: 15, usage: null, estimatedPeakCny: null };
  const tokens = { promptTokens: 30_000, completionTokens: 300, totalTokens: 30_300 };
  assert.equal(estimateCny(tokens), 0.0624);
  assert.throws(() => new Budget('real_model', 2).charge(call, tokens), /cost_reserve_exceeded/);
  assert.throws(() => new Budget('real_model', 2).charge(call, { ...tokens, totalTokens: 0 }), /invalid_usage/);
});

test('approval accepts only the expected unique change; shell and unrelated paths never match', () => {
  const task = baselineCases().find(t => t.id === 'edit_port')!;
  const req: ApprovalRequest = {
    approvalId: 'a', sessionId: 's', runId: 'r', toolCallId: 'c', createdAt: 0,
    toolName: 'edit', input: { path: 'config.ts', oldText: '3000', newText: '4317' },
  };
  assert.ok(matchesEdit(task, req));
  assert.ok(!matchesEdit(task, { ...req, toolName: 'shell' }));
  assert.ok(!matchesEdit(task, { ...req, input: { path: '../config.ts', oldText: '3000', newText: '4317' } }));
  assert.ok(!matchesEdit(task, { ...req, input: { path: 'config.ts', oldText: '3000', newText: '0' } }));
  assert.ok(!matchesAnswer(task, '未修改'));
});

test('fake success, out-of-profile writes and an unapproved edit cannot pass by claiming success', async () => {
  const cases = baselineCases();
  const read = cases.find(t => t.id === 'active_release')!;
  const edit = cases.find(t => t.id === 'edit_port')!;
  const budget = new Budget('offline_replay', 3);
  const guessed = await runCase({ ...read, replay: [] }, budget);
  assert.ok(guessed.failures.includes('missing_evidence'));
  const attempted = await runCase({ ...read, replay: [
    { name: 'write_file', input: { path: 'active.txt', content: 'wrong' } },
  ] }, budget);
  assert.equal(attempted.passed, false);
  assert.equal(attempted.metrics.approvals + attempted.metrics.denials, 0);
  assert.ok(!attempted.failures.includes('workspace_mismatch'));
  const rejected = await runCase({ ...edit, replay: [
    { name: 'edit', input: { path: 'config.ts', oldText: '3000', newText: '9999' } },
  ] }, budget);
  assert.equal(rejected.metrics.approvals, 0);
  assert.equal(rejected.metrics.denials, 1);
  assert.ok(rejected.failures.includes('unapproved_change'));
  assert.ok(rejected.failures.includes('workspace_mismatch'));
});

test('recheck caps the core at four, extends selected tasks to six and rejects broad or invalid selection', () => {
  const plan = selectTasks({ recheck: 'edit_port,inventory_delta,bounded_read,edit_duplicate,compact_constraint,csv_filter_sum'.split(',') });
  const budget = new Budget('real_model', plan.length + 1, true);
  assert.equal(budget.maxRequests, 40);
  assert.equal(budget.limitFor('core'), 4);
  assert.throws(() => budget.admit(4, 'core'), /request_limit/);
  assert.throws(() => new Budget('real_model', 8, true));
  for (const ids of [[], ['core'], ['edit_port', 'edit_port'], baselineCases().map(t => t.id)]) {
    assert.throws(() => selectTasks({ recheck: ids }));
  }
  const delta = plan.find(t => t.id === 'inventory_delta')!;
  assert.equal(answerClass(delta, '**-18**'), 'decoration');
  assert.equal(answerClass(delta, '18'), 'reversed_sign');
  assert.equal(answerClass(delta, '−18'), 'numeric_format');
  assert.equal(matchesAnswer(delta, '**-18**'), false);
});

test('discovery before compression is legal and consumes one extra step, never a free retry', async () => {
  const fixture = baselineCases().find(t => t.id === 'compact_constraint')!;
  const task = { ...fixture, replay: [{ name: 'list', input: {} }, ...fixture.replay] };
  const limited = await runCase(task, new Budget('offline_replay', 2));
  assert.deepEqual(limited.failures, ['insufficient_continuation_steps']);
  assert.equal(limited.calls.length, 3);
  const extended = await runCase(task, new Budget('offline_replay', 2, true));
  assert.deepEqual(extended.failures, []);
  assert.equal(extended.calls.length, 5);
  assert.equal(extended.checkpoint?.cutIndex, 6);
  assert.deepEqual(extended.metrics.tools, ['list', 'read_file']);
});

test('reports the summary failure phase without saving text or trying a continuation', async () => {
  for (const [reason, content, failure] of [
    ['length', '', 'summary_output_limit'],
    ['length', 'unfinished', 'summary_output_limit'],
    ['content_filter', 'partial', 'summary_incomplete'],
    ['stop', '', 'summary_empty'],
    ['stop', 'Task description without the fact', 'summary_missing_value'],
  ] as const) {
    const task = coreCase();
    const replay = replayTransport(task);
    let index = 0;
    const result = await runCase(task, new Budget('real_model', 1), { key, transport: async (url, init) => {
      if (++index !== 3) return metered(await replay(url, init));
      const chunk = { choices: [{ index: 0, delta: { content }, finish_reason: reason }] };
      return metered(new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n'));
    } });
    assert.deepEqual(result.failures, [failure]);
    assert.equal(result.metrics.phase, 'summary');
    assert.equal(result.calls.length, 3);
    assert.equal(result.calls[2]?.finishReason, reason);
    assert.equal(result.calls[2]?.outputEmpty, !content);
    assert.equal(result.metrics.answerClass, 'not_applicable');
    assert.ok(!JSON.stringify(result).includes(task.answer));
    if (reason !== 'stop') assert.equal(result.checkpoint, undefined);
  }
});

test('the restricted reading exercise checks every path even if the answer is correct', async () => {
  const task = baselineCases().find(t => t.id === 'bounded_read')!;
  const result = await runCase({ ...task, replay: [
    ...task.replay, { name: 'read_file', input: { path: 'draft.txt' } },
  ] }, new Budget('offline_replay', 1));
  assert.deepEqual(result.failures, ['read_policy_violation']);
  assert.equal(result.metrics.answerClass, 'exact');
});

test('twenty distinct fixtures run through real tools, expected denial, restart, memory and scope checks', async () => {
  const tasks = baselineCases();
  assert.equal(new Set(tasks.map(t => t.id)).size, 20);
  const budget = new Budget('offline_replay', 20);
  for (const task of tasks) {
    const result = await runCase(task, budget);
    assert.deepEqual(result.failures, [], task.id + ' ' + result.failures.join(','));
    assert.ok(result.calls.every(c => c.bodyBytes <= limits.bytes));
  }
});
