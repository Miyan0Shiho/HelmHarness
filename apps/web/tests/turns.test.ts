import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  HistoryMessage, RunObservabilityTrace, SessionObservabilityView, StageCheckpointView, ToolCallTrace,
} from '../src/api/types.ts';
import { branchPrompt, groupMessagesIntoTurns, type ConversationTurn } from '../src/lib/turns.ts';
import { previewRestore } from '../src/lib/checkpoint-restore.ts';

test('a branch only reuses reviewed text, never a stale generated attachment manifest', () => {
  const text = '讨论 [本轮附加文件] 的格式';
  const line = '- fileId=11111111-1111-1111-1111-111111111111 name="草图.png" format=image mime=image/png size=36B';
  const content = text + '\n\n[本轮附加文件]\n' + line + '\n' + line;
  assert.deepEqual(branchPrompt({ role: 'user', content }), { text, review: true });
  const typed = content + '\n这是用户撰写的结尾';
  assert.deepEqual(branchPrompt({ role: 'user', content: typed }), { text: typed, review: true });
  assert.deepEqual(branchPrompt({ role: 'user', content: text }), { text, review: false });
  assert.deepEqual(branchPrompt({
    role: 'user', content: text, contentBlocks: [{ type: 'image', mimeType: 'image/png', data: 'x', name: 'a' }],
  }), { text, review: true });
});

const prompt = (content: string): HistoryMessage => ({ role: 'user', content });
const call = (id: string, name = 'write_file') => ({ id, name, argumentsJson: '{"path":"safe"}' });
const assistant = (...calls: ReturnType<typeof call>[]): HistoryMessage => ({
  role: 'assistant', toolCalls: calls, content: 'answer', reasoning: '', finishReason: calls.length ? 'tool_calls' : 'stop',
});
const result = (id: string, content: string, isError = false): HistoryMessage => ({
  role: 'tool', toolCallId: id, content, isError,
  contentBlocks: [{ type: 'image', name: content, mimeType: 'image/png', data: '' }],
});
const trace = (id: string, durationMs: number, parentToolCallId: string | null = null): ToolCallTrace => ({
  toolCallId: id, toolName: 'write_file', parentToolCallId, durationMs,
  startedAt: 0, finishedAt: durationMs, approvalId: null, approvalDecision: null,
  isError: false, isRetry: false, retryOfToolCallId: null, outputChars: 0,
});
const run = (runId: string, durationMs: number, tools: ToolCallTrace[] = []) => ({
  runId, durationMs, startedAt: 100, finishedAt: 100 + durationMs, tools,
}) as RunObservabilityTrace;
const observations = (...runs: RunObservabilityTrace[]) => ({ runs }) as SessionObservabilityView;
const stage = (runId: string, ...paths: string[]): StageCheckpointView => ({
  checkpointId: 'cp-' + runId, runId, createdAt: 1, scopeNotice: '',
  files: paths.map(relPath => ({
    relPath, entryId: runId + relPath, toolName: 'write_file', toolCallId: 'same',
    beforeExists: false, afterExists: true, externallyModified: false, diffPreview: '', currentSha256: 'a'.repeat(64),
  })),
  nonRecoverableOps: [],
});
const defaults = { cutIndex: 0, checkpoints: [], liveTools: {}, observability: null };
function tools(turn: ConversationTurn) {
  return turn.processSteps.flatMap(step => step.kind === 'assistant_step' ? step.tools : []);
}

test('a rejected duplicate in another run cannot rewrite earlier results, images, timing or restore links', () => {
  const first = [prompt('first'), assistant(call('same')), result('same', 'created'), assistant()];
  const later = [prompt('second'), assistant(call('same')), result('same', 'denied', true), assistant()];
  const { compactedTurns, activeTurns } = groupMessagesIntoTurns({
    ...defaults, messages: [...first, ...later], cutIndex: 4,
    messageRunIds: [...first.map(() => 'ok'), ...later.map(() => 'rejected')],
    checkpoints: [stage('ok', 'only-first.txt')],
    observability: observations(
      run('ok', 150, [trace('same', 45), trace('same', 70, 'nested')]),
      run('rejected', 10, [trace('same', 1)]),
    ),
    liveTools: { same: {
      runId: 'rejected', toolCallId: 'same', toolName: 'write_file', status: 'error',
      input: { path: 'wrong' }, startedAt: 0, finishedAt: 1, subcalls: [],
    } },
  });
  const [a, b] = [compactedTurns[0]!, activeTurns[0]!];
  assert.equal(a.durationMs, 150);
  assert.equal(b.durationMs, 10);
  assert.equal(a.stats.errorCount, 0);
  assert.equal(b.stats.errorCount, 1);
  assert.doesNotMatch(b.stats.summaryLabel, /修改 1/);
  assert.equal(a.images[0]?.name, 'created');
  assert.equal(b.images[0]?.name, 'denied');
  assert.equal(a.rewind?.checkpointId, 'cp-ok');
  assert.equal(b.rewind, null);
  assert.equal(b.startIndex, 4);
  assert.equal(tools(a)[0]?.durationMs, 45);
  assert.equal(tools(a)[0]?.input, undefined);
  assert.equal(tools(a)[0]?.result?.content, 'created');
  assert.equal(tools(b)[0]?.durationMs, 1);
  assert.equal(tools(b)[0]?.status, 'error');
});

test('duplicate ids within a run pair with ordered batch receipts and never borrow ambiguous durations', () => {
  const messages = [
    prompt('start'), assistant(call('x'), call('y'), call('x')),
    result('y', 'y1'), result('x', 'x1'), result('x', 'x2', true),
    assistant(call('x')), result('x', 'x3', true),
  ];
  const { activeTurns } = groupMessagesIntoTurns({
    ...defaults, messages, messageRunIds: messages.map(() => 'a'),
    observability: observations(run('a', 123, [trace('x', 50), trace('y', 6)])),
  });
  assert.deepEqual(tools(activeTurns[0]!).map(t => [t.result?.content, t.durationMs]),
    [['x1', null], ['y1', 6], ['x2', null], ['x3', null]]);
  assert.equal(activeTurns[0]?.endIndex, messages.length, 'fork must include the last tool receipt');
});

test('compaction and tool-less turns use exact journal ids, never the most recent unrelated trace', () => {
  const pair = [prompt('same'), assistant()];
  const { compactedTurns, activeTurns } = groupMessagesIntoTurns({
    ...defaults, messages: [...pair, ...pair, ...pair, ...pair],
    messageRunIds: ['a', 'a', null, null, 'b', 'b', 'active', 'active'], cutIndex: 4,
    observability: observations(
      run('b', 2), run('a', 1), { ...run('active', 10), finishedAt: null }, run('unrelated', 33),
    ),
  });
  assert.deepEqual(compactedTurns.map(t => [t.durationMs, t.completedAt]), [[1, 101], [null, null]]);
  assert.deepEqual(activeTurns.map(t => [t.durationMs, t.completedAt]), [[2, 102], [null, null]]);
});

test('nested writes, goal continuations and skewed stage clocks use journal order', () => {
  const messages: HistoryMessage[] = [
    prompt('goal'), assistant(call('outer', 'run_code')), result('outer', 'code'), assistant(),
    { role: 'user', origin: { kind: 'automation' }, content: 'continue' }, assistant(),
  ];
  const { activeTurns } = groupMessagesIntoTurns({
    ...defaults, messages, messageRunIds: ['a', 'a', 'a', 'a', 'b', 'b'],
    checkpoints: [{ ...stage('a', 'inner.txt'), createdAt: 500 }, stage('b', 'later.txt')],
    observability: observations(run('b', 200), run('a', 10)),
  });
  assert.equal(activeTurns.length, 1);
  assert.equal(activeTurns[0]?.rewind?.checkpointId, 'cp-a');
  assert.equal(activeTurns[0]?.stats.automationRounds, 1);
  assert.match(activeTurns[0]!.stats.summaryLabel, /自动续行请求 1 次/);
  assert.equal(activeTurns[0]?.durationMs, 210);
  assert.equal(activeTurns[0]?.completedAt, 300);
  assert.equal(activeTurns[0]?.finalReport?.messageIndex, 5);
});

test('a goal can begin with automation and a lost reply does not prove completion', () => {
  const next: HistoryMessage = { role: 'user', origin: { kind: 'automation' }, content: 'continue' };
  for (const initial of [[], [prompt('goal'), assistant()]]) {
    // The first autonomous request has no reply. Only the second has one.
    const messages = [...initial, next, next, assistant()];
    const { activeTurns } = groupMessagesIntoTurns({
      ...defaults, messages, messageRunIds: [...initial.map(() => 'manual'), 'lost', 'second', 'second'],
    });
    assert.equal(activeTurns.length, 1);
    assert.equal(activeTurns[0]!.stats.automationRounds, 2);
    assert.equal(activeTurns[0]!.stats.summaryLabel, '自动续行请求 2 次');
  }
});

test('the parent may succeed while child denials, failures and missing outcomes remain visible after reload', () => {
  const messages = [prompt('start'), assistant(call('p', 'run_code')), result('p', 'handled')];
  const outer = { ...trace('p', 20), toolName: 'run_code', execution: 'returned' as const };
  const children = [
    { ...trace('ok', 3, 'p'), execution: 'returned' as const },
    { ...trace('denied', 4, 'p'), startedAt: null, isError: true, execution: 'denied' as const },
    { ...trace('failure', 5, 'p'), isError: true, execution: 'execution_error' as const },
    { ...trace('unknown', 6, 'p'), finishedAt: null, execution: 'pending' as const },
  ];
  const view = (traces: ToolCallTrace[]) => groupMessagesIntoTurns({
    ...defaults, messages, messageRunIds: messages.map(() => 'r'),
    observability: observations(run('elsewhere', 10, [outer, ...children]), run('r', 20, traces)),
  }).activeTurns[0]!;
  const turn = view([outer, ...children]);
  const parent = tools(turn)[0]!;
  assert.equal(parent.status, 'done');
  assert.deepEqual(parent.subcalls.map(s => [s.toolCallId, s.status, s.reason]), [
    ['ok', 'done', undefined], ['denied', 'error', '已拒绝'], ['failure', 'error', '执行失败'],
    ['unknown', 'pending', undefined],
  ]);
  assert.ok(parent.subcalls.every(s => s.recordedOnly && !s.message && !s.input));
  assert.equal(turn.stats.errorCount, 2);
  assert.equal(turn.stats.unconfirmedCount, 1);
  assert.equal(turn.stats.incompleteChildren, false);
  assert.match(turn.stats.summaryLabel, /4 项子调用/);
  for (const ambiguous of [
    children, [outer, outer, ...children], [{ ...outer, toolName: 'write_file' }, ...children],
    [outer, children[0]!, children[0]!], [{ ...outer, execution: 'inherited' as const }, ...children],
  ]) {
    const missing = view(ambiguous);
    assert.deepEqual(tools(missing)[0]?.subcalls, []);
    assert.equal(missing.stats.incompleteChildren, true);
    assert.match(missing.stats.summaryLabel, /子调用记录不全/);
  }
});

test('run_code reports caught errors even when only the parent survives, without inventing individual results', () => {
  const outer = { ...trace('p', 20), toolName: 'run_code', execution: 'returned' as const };
  const ok = { ...trace('read', 3, 'p'), execution: 'returned' as const };
  const denied = { ...trace('stop', 4, 'p'), isError: true, execution: 'denied' as const };
  const view = (children: ToolCallTrace[] | null, counts: unknown = { calls: 2, failedCalls: 1 }, isError = false) => {
    const receipt = { role: 'tool' as const, toolCallId: 'p', isError, content: 'handled', structuredContent: counts };
    return groupMessagesIntoTurns({
      ...defaults, messages: [assistant(call('p', 'run_code')), receipt], messageRunIds: ['r', 'r'],
      observability: children ? observations(run('r', 30, [outer, ...children])) : null,
    }).activeTurns[0]!;
  };
  for (const details of [null, [], [ok], [denied], [ok, denied]]) {
    const turn = view(details);
    assert.equal(turn.stats.subcallCount, 2);
    assert.equal(turn.stats.errorCount, 1);
    assert.equal(turn.stats.subcallErrorCount, 1);
    assert.equal(turn.stats.unconfirmedCount, details?.includes(ok) ? 0 : 1);
    assert.equal(turn.stats.incompleteChildren, details?.length !== 2);
    const parent = tools(turn)[0]!;
    assert.equal(parent.status, 'done');
    assert.equal(parent.subcalls.length, details?.length ?? 0);
    assert.deepEqual(parent.reportedSubcalls, { calls: 2, failedCalls: 1 });
    assert.ok(parent.subcalls.every(child => !child.message && !child.input));
  }
  const failure = view(null, { calls: 2, failedCalls: 2 }, true);
  assert.equal(failure.stats.subcallErrorCount, 2);
  assert.equal(failure.stats.errorCount, 3);
  assert.equal(failure.stats.incompleteChildren, true);
  assert.equal(view(null, { calls: 0, failedCalls: 0 }).stats.incompleteChildren, false);
  // Never overwrite a recorded denial, or turn contradictory counts into new results.
  for (const malformed of [
    { calls: 1, failedCalls: 0 }, { calls: '2', failedCalls: 1 }, { calls: -2, failedCalls: 0 },
    { calls: 1, failedCalls: 2 }, { calls: 2, failedCalls: 0.5 }, { calls: 2 }, { calls: 2, failedCalls: -1 },
  ]) {
    const turn = view([denied], malformed);
    assert.equal(turn.stats.incompleteChildren, true);
    assert.equal(turn.stats.subcallCount, 1);
    assert.equal(turn.stats.errorCount, 1);
  }
});

test('mid-run reconnection preserves journal order without copying observed children ahead of the parent receipt', () => {
  const parent = { ...trace('outer', 60), toolName: 'run_code', execution: 'returned' as const };
  const observationsOfChildren = [
    { ...trace('early', 3, 'outer'), execution: 'returned' as const },
    { ...trace('late', 4, 'outer'), execution: 'denied' as const, isError: true },
  ];
  const done = { role: 'tool' as const, toolCallId: 'outer', content: 'handled', isError: false };
  const denied = { role: 'tool' as const, toolCallId: 'late', content: 'denied', isError: true };
  const start = [prompt('start'), assistant(call('outer', 'run_code'))];
  const data = { ...defaults, observability: observations(run('r', 123, [parent, ...observationsOfChildren])) };
  const ahead = groupMessagesIntoTurns({ ...data, messages: start, messageRunIds: ['r', 'r'] });
  assert.deepEqual(tools(ahead.activeTurns[0]!)[0]?.subcalls, []);
  const resumed = groupMessagesIntoTurns({
    ...data, messages: [...start, done], messageRunIds: ['r', 'r', 'r'],
    liveTools: { outer: {
      runId: 'r', toolCallId: 'outer', toolName: 'run_code', input: undefined, startedAt: null,
      finishedAt: 25, status: 'done', message: done, subcalls: [{
        toolCallId: 'late', toolName: 'write_file', status: 'error', input: undefined, message: denied,
        startedAt: null, finishedAt: 23,
      }],
    } },
  });
  const [earlier, later] = tools(resumed.activeTurns[0]!)[0]!.subcalls;
  assert.equal(earlier?.toolCallId, 'early');
  assert.ok(earlier?.recordedOnly);
  assert.equal(later?.message, denied);
  assert.equal(later?.reason, '已拒绝');
});

test('steering or compaction splitting one run disables unsafe per-fragment restore and timing', () => {
  const start = [prompt('start'), assistant(call('same')), result('same', 'created')];
  for (const cutIndex of [0, 3]) {
    const messages = [...start, cutIndex ? assistant(call('later')) : prompt('steer'), assistant()];
    const { compactedTurns, activeTurns } = groupMessagesIntoTurns({
      ...defaults, messages, messageRunIds: messages.map(() => 'a'), cutIndex,
      checkpoints: [stage('a', 'file')], observability: observations(run('a', 10)),
    });
    assert.deepEqual([...compactedTurns, ...activeTurns].map(t => [t.rewind, t.durationMs]),
      [[null, null], [null, null]]);
  }
});

test('legacy or misaligned history keeps adjacent receipts but does not guess ownership from a call id', () => {
  const messages = [prompt('start'), assistant(call('same')), result('same', 'original')];
  for (const messageRunIds of [[null, null, null], ['a'], ['a', 'a', 'other']]) {
    const turn = groupMessagesIntoTurns({
      ...defaults, messages, messageRunIds,
      checkpoints: [stage('a', 'file')], observability: observations(run('a', 10)),
    }).activeTurns[0]!;
    const mismatch = messageRunIds.at(-1) === 'other';
    assert.equal(tools(turn)[0]?.result?.content, mismatch ? undefined : 'original');
    assert.equal(turn.rewind, null);
    assert.equal(turn.completedAt, null);
  }
});

test('trace tools and stages are indexed once, independent of history length', () => {
  let toolReads = 0;
  let checkpointReads = 0;
  const runs = Array.from({ length: 600 }, (_, i) => {
    const id = String(i);
    return { ...run(id, i), get tools() { toolReads++; return [trace(id, i)]; } };
  });
  const checkpoints = runs.map(({ runId }) => ({
    ...stage(runId, runId), get runId() { checkpointReads++; return runId; },
  }));
  const { activeTurns } = groupMessagesIntoTurns({
    ...defaults, checkpoints,
    messages: runs.flatMap(({ runId }) => [prompt(runId), assistant(call(runId)), result(runId, runId)]),
    messageRunIds: runs.flatMap(({ runId }) => [runId, runId, runId]),
    observability: observations(...runs),
  });
  assert.equal(activeTurns.length, runs.length);
  assert.equal(tools(activeTurns.at(-1)!)[0]?.durationMs, 599);
  assert.equal(toolReads, runs.length);
  assert.ok(checkpointReads <= runs.length * 2);
});

test('the stage preview includes every later path and irreversible effect, a file preview stays local', () => {
  const a = { ...stage('early', 'shared.txt', 'first.txt'), createdAt: 99 };
  const b = stage('late', 'shared.txt', 'second.txt');
  const later = {
    ...b, files: [
      { ...b.files[0]!, beforeExists: true, afterExists: false, externallyModified: true },
      b.files[1]!,
    ], nonRecoverableOps: [{ opId: 'op', toolName: 'shell', summary: 'manual' }],
  };
  const stages = [stage('older', 'untouched.txt'), a, later];
  const preview = previewRestore(stages, { scope: 'stage', checkpointId: a.checkpointId })!;
  assert.deepEqual(preview.files.map(f => f.relPath), ['shared.txt', 'first.txt', 'second.txt']);
  assert.equal(preview.stageCount, 2);
  assert.equal(preview.files[0]?.beforeExists, false);
  assert.equal(preview.files[0]?.afterExists, false);
  assert.equal(preview.files[0]?.externallyModified, true);
  assert.deepEqual(preview.nonRecoverableOps, later.nonRecoverableOps);
  const file = previewRestore(stages, { scope: 'file', checkpointId: a.checkpointId, path: 'shared.txt' });
  assert.deepEqual(file, { files: [a.files[0]], stageCount: 1, nonRecoverableOps: [] });
  assert.equal(previewRestore(stages, { scope: 'file', checkpointId: a.checkpointId, path: 'second.txt' }), null);
  assert.equal(previewRestore(stages, { scope: 'stage', checkpointId: 'unknown' }), null);
});
