import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { RunRecord, SessionView } from '../src/api/types.ts';
import { useSessionsStore } from '../src/stores/sessions-store.ts';
import { groupMessagesIntoTurns } from '../src/lib/turns.ts';
import { useUiStore } from '../src/stores/ui-store.ts';
import { forgetRequest } from '../src/stores/pending-request.ts';
import { acknowledgeAction, forgetActions, unresolvedAction } from '../src/stores/action-request.ts';
import { beginRestore, reviewRestore, submitRestore } from '../src/stores/checkpoint-restore.ts';

const state = useSessionsStore.getState;
const run: RunRecord = {
  sessionId: 'A', runId: 'run-a', requestId: 'req-a', status: 'running',
  createdAt: 1, updatedAt: 1, error: null, finishReason: null,
};

function snapshot(id = 'A', lastSeq = 0): SessionView {
  return {
    session: { sessionId: id, cwd: '/fixture', title: id, createdAt: 0, updatedAt: 0, latestCheckpointId: null },
    lastSeq, activity: { kind: 'idle' }, messages: [], approvals: [], checkpoint: null,
  };
}

class TestSource extends EventTarget {
  url: string;
  onopen?: () => void;
  onerror?: () => void;
  closed = false;
  constructor(url: string) {
    super();
    this.url = url;
    sources.push(this);
  }
  close() { this.closed = true; }
  record(seq: number, event: Record<string, unknown>) {
    const data = JSON.stringify({ seq, event: { sessionId: 'A', runId: run.runId, id: String(seq), at: seq, ...event } });
    this.dispatchEvent(new MessageEvent('record', { data }));
  }
  domain(event: object) {
    this.dispatchEvent(new MessageEvent('domain', { data: JSON.stringify(event) }));
  }
}

const sources: TestSource[] = [];
let stopSync: (() => void) | undefined;
const frames = new Map<number, FrameRequestCallback>();
function paint() {
  for (const [id, callback] of frames) { frames.delete(id); callback(0); }
}
const json = (data: unknown) => Response.json(data);
const overrides = new Map<string, () => Response | Promise<Response>>();
const requests: string[] = [];
const payloads = new Map<string, unknown>();
const observationPath = 'GET /api/sessions/A/observability';
const observationSignals: AbortSignal[] = [];
const observed = (generatedAt: number, runs: object[] = []) => json({ sessionId: 'A', generatedAt, runs });
const withBudget = (seq: number, totalInputTokens: number, inherited = false) => ({
  runId: run.runId, inherited, tools: [], modelCalls: [{ seq, contextBreakdown: {
    totalInputTokens, historyTokens: totalInputTokens, instructionTokens: 0, baseSystemTokens: 0,
    toolTokens: 0, memoryTokens: 0, memorySource: 'unknown', availableInputTokens: 800,
    contextWindowTokens: 1000, reservedOutputTokens: 150, safetyMarginTokens: 50, utilizationRatio: totalInputTokens / 1000,
  } }],
});
const promptPath = 'POST /api/sessions/A/messages';
function postedRun() {
  const { requestId } = payloads.get(promptPath) as { requestId: string };
  assert.match(requestId, /^[a-f0-9-]{36}$/);
  return { ...run, requestId };
}
const receiptPath = () => 'GET /api/sessions/A/messages/' + postedRun().requestId;
const receipt = (runId: string | null) => json({ sessionId: 'A', requestId: postedRun().requestId, runId });

function hold(key: string, onRequest?: () => void) {
  const gate = Promise.withResolvers<Response>();
  overrides.set(key, () => {
    overrides.delete(key);
    onRequest?.();
    return gate.promise;
  });
  return gate.resolve;
}

async function holdPrompt(text = 'hello') {
  const sent = Promise.withResolvers<void>();
  const reply = hold(promptPath, sent.resolve);
  const pending = state().sendPrompt(text);
  await Promise.race([sent.promise, pending]);
  return { pending, reply };
}

beforeEach(t => {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  function install(key: string, value: unknown) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  install('EventSource', TestSource);
  const tab = new Map<string, string>();
  install('sessionStorage', {
    getItem: (key: string) => tab.get(key) ?? null,
    setItem: (key: string, value: string) => tab.set(key, value),
    removeItem: (key: string) => tab.delete(key),
  });
  install('requestAnimationFrame', (fn: FrameRequestCallback) => {
    frames.set(1, fn);
    return 1;
  });
  install('cancelAnimationFrame', (id: number) => frames.delete(id));
  install('fetch', async (path: string, init: RequestInit) => {
    const key = init.method + ' ' + path;
    requests.push(key);
    if (key === observationPath && init.signal) observationSignals.push(init.signal);
    if (typeof init.body === 'string') payloads.set(key, JSON.parse(init.body));
    const override = overrides.get(key);
    if (override) return override();
    if (path === '/api/sessions') return json([snapshot('A').session, snapshot('B').session]);
    const parts = path.split('/');
    if (parts.length === 4) return json(snapshot(parts[3]));
    if (parts[4] === 'observability') return json({ sessionId: parts[3], generatedAt: 0, runs: [] });
    return json({ files: [], checkpoints: [], artifacts: [], questions: [], skills: [], branches: [], runs: [] });
  });
  t.after(() => {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
});

afterEach(async () => {
  stopSync?.();
  stopSync = undefined;
  await state().selectSession(null);
  forgetRequest('helmharness.v2.prompt.A');
  forgetActions('A');
  useUiStore.getState().setDraft('A', '');
  requests.length = sources.length = observationSignals.length = 0;
  frames.clear();
  overrides.clear();
  payloads.clear();
});

test('snapshot and SSE run ids stay aligned with durable messages across refresh and selection', async () => {
  const inherited = { role: 'user', content: 'inherited' };
  const prompt = { role: 'user', content: 'current' };
  const assistant = {
    role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
    toolCalls: [{ id: 'constructor', name: 'read_file', argumentsJson: '{"path":"one"}' }],
  };
  const result = { role: 'tool', toolCallId: 'constructor', content: 'first', isError: false };
  overrides.set('GET /api/sessions/A', () => json({ ...snapshot(), messages: [inherited], messageRunIds: [null] }));
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  stream.record(1, { type: 'message.user', message: prompt });
  stream.record(2, { type: 'message.assistant', message: assistant });
  stream.record(3, { type: 'tool.started', toolCallId: result.toolCallId, toolName: 'read_file', input: { path: 'one' } });
  stream.record(4, { type: 'tool.finished', toolName: 'read_file', message: result });
  assert.deepEqual(state().messages, [inherited, prompt, assistant, result]);
  assert.deepEqual(state().messageRunIds, [null, 'run-a', 'run-a', 'run-a']);
  assert.equal(state().liveTools[result.toolCallId]?.runId, 'run-a');

  const durable = { ...snapshot('A', 4), messages: state().messages, messageRunIds: [null, 'r', 'r', 'r'] };
  overrides.set('GET /api/sessions/A', () => json(durable));
  await state().refreshActiveSession();
  assert.deepEqual(state().messageRunIds, durable.messageRunIds);
  await state().selectSession('B');
  assert.deepEqual(state().messageRunIds, []);
  for (const messageRunIds of [undefined, ['r'], ['r', 'r', 1, 'r']]) {
    overrides.set('GET /api/sessions/A', () => json({ ...durable, messageRunIds }));
    await state().selectSession('A');
    assert.deepEqual(state().messageRunIds, [null, null, null, null]);
  }
});

test('a replayed compaction acknowledgement refreshes the actual owner instead of reviving an old task', async () => {
  overrides.set('GET /api/sessions/A', () => json(snapshot('A', 3)));
  await state().selectSession('A');
  overrides.set('POST /api/sessions/A/compact', () => json({ compactionId: 'previous', duplicate: true }));
  const active = { kind: 'compaction', compactionId: 'current' };
  overrides.set('GET /api/sessions/A', () => json({ ...snapshot('A', 3), activity: active }));
  await state().triggerCompaction();
  assert.deepEqual(state().activity, active);
  assert.equal(state().activeCompactionId, 'current');
  assert.equal(state().lastSeq, 3);
  assert.equal(requests.filter(route => route === 'POST /api/sessions/A/compact').length, 1);
});

test('a replayed compaction cannot advance past unconsumed events or revive an idle operation', async () => {
  await state().selectSession('A');
  overrides.set('POST /api/sessions/A/compact', () => json({ compactionId: 'previous', duplicate: true }));
  overrides.set('GET /api/sessions/A', () => json({ ...snapshot('A', 1), activity: { kind: 'compaction', compactionId: 'B' } }));
  await state().triggerCompaction();
  assert.equal(state().activity.kind, 'idle');
  assert.equal(state().lastSeq, 0);
  assert.equal(state().activeCompactionId, null);
  sources.at(-1)!.record(1, { type: 'compaction.started', compactionId: 'B', trigger: 'manual', runId: null });
  assert.deepEqual(state().activity, { kind: 'compaction', compactionId: 'B' });
});

test('an unmatched finish cannot claim an earlier run input, timing or nested tool', async () => {
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  stream.record(1, { type: 'tool.started', toolCallId: 'parent', toolName: 'run_code', input: { code: 'old' } });
  stream.record(2, { type: 'tool.subcall.started', toolCallId: 'nested', parentToolCallId: 'parent', toolName: 'read_file' });
  stream.record(3, {
    type: 'tool.finished', runId: 'run-b', toolName: 'run_code',
    message: { role: 'tool', toolCallId: 'parent', content: 'rejected', isError: true },
  });
  const entry = state().liveTools.parent;
  assert.equal(entry?.runId, 'run-b');
  assert.equal(entry?.input, undefined);
  assert.equal(entry?.startedAt, null);
  assert.deepEqual(entry?.subcalls, []);
});

test('a replayed denied child has no start, but its exact receipt survives a same-cursor refresh', async () => {
  const parent = { role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls',
    toolCalls: [{ id: 'p', name: 'run_code', argumentsJson: '{"code":"test"}' }] };
  const denied = { role: 'tool', toolCallId: 'child', isError: true, content: 'denied by user',
    structuredContent: { code: 'rejected' } };
  const done = { role: 'tool', toolCallId: 'p', isError: false, content: 'handled' };
  overrides.set('GET /api/sessions/A', () => json({
    ...snapshot('A', 2), messages: [parent], messageRunIds: ['run-a'], activity: { kind: 'run', run },
  }));
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  assert.ok(stream.url.endsWith('?after=2'));
  stream.record(3, { type: 'tool.subcall.finished', parentToolCallId: 'p', toolName: 'write_file', message: denied });
  stream.record(4, { type: 'tool.finished', toolName: 'run_code', message: done });
  function children() {
    const { messages, messageRunIds, liveTools } = state();
    const turn = groupMessagesIntoTurns({ messages, messageRunIds, liveTools,
      cutIndex: 0, checkpoints: [], observability: null }).activeTurns[0]!;
    return turn.processSteps.flatMap(step => step.kind === 'assistant_step' ? step.tools.flatMap(t => t.subcalls) : []);
  }
  assert.equal(children().length, 1);
  assert.deepEqual(children()[0]?.message, denied);
  assert.equal(children()[0]?.startedAt, null);
  assert.equal(children()[0]?.input, undefined);
  const fresh = { ...snapshot('A', 4), messages: [parent, done], messageRunIds: ['run-a', 'run-a'] };
  overrides.set('GET /api/sessions/A', () => json(fresh));
  await state().refreshActiveSession();
  assert.deepEqual(children()[0]?.message, denied);
  assert.deepEqual(state().messages, [parent, done], 'subcalls must remain outside model history');
  overrides.set('GET /api/sessions/A', () => json({ ...fresh, messages: [parent, { ...done, content: 'changed' }] }));
  await state().refreshActiveSession();
  assert.deepEqual(children(), [], 'never join children to a replaced parent receipt');
});

test('an unknown child cannot invent a parent or keep parameters from a different tool', async () => {
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  const nested = { type: 'tool.subcall.started', toolCallId: 'n', parentToolCallId: 'p',
    toolName: 'read_file', input: { path: 'not-the-writer' } };
  stream.record(1, nested);
  assert.equal(state().liveTools.p, undefined);
  stream.record(2, { type: 'tool.started', toolCallId: 'p', toolName: 'run_code', input: { code: 'fixture' } });
  stream.record(3, nested);
  stream.record(4, { type: 'tool.subcall.finished', parentToolCallId: 'p', toolName: 'write_file',
    message: { role: 'tool', toolCallId: 'n', isError: true, content: 'denied' } });
  const child = state().liveTools.p?.subcalls[0];
  assert.equal(child?.toolName, 'write_file');
  assert.equal(child?.input, undefined);
  assert.equal(child?.startedAt, null);
});

const restoreTarget = { scope: 'stage', checkpointId: 'cp-1', runId: 'run-a' } as const;
const boundary = { messageCount: 2, promptRunId: 'run-a' };
const restorePath = 'POST /api/sessions/A/checkpoints/cp-1/restore';
const checkpointPath = 'GET /api/sessions/A/checkpoints';
const checkedFile = { relPath: 'one.txt', currentSha256: 'd'.repeat(64) };
const checkedStage = { ...restoreTarget, files: [checkedFile], nonRecoverableOps: [] };

async function setupRestore() {
  overrides.set('GET /api/sessions/A', () => json({
    ...snapshot('A', 5), messageRunIds: [null, null, 'run-a'],
    messages: [{ role: 'user', content: 'inherited' }, { role: 'assistant' }, { role: 'user', content: 'current' }],
  }));
  overrides.set(checkpointPath, () => json({ checkpoints: [checkedStage] }));
  await state().selectSession('A');
  const intent = beginRestore('A', restoreTarget, boundary);
  assert.ok(intent);
  return intent;
}

test('restore captures a fresh complete version set and cannot act after leaving and returning to the same session', async () => {
  const intent = await setupRestore();
  const lateFile = { relPath: 'new.txt', currentSha256: null };
  overrides.set(checkpointPath, () => json({ checkpoints: [checkedStage, {
    ...checkedStage, checkpointId: 'cp-2', files: [lateFile],
  }] }));
  const preview = await reviewRestore(intent);
  assert.deepEqual(preview.files, [checkedFile, lateFile]);
  assert.equal(beginRestore('A', restoreTarget, { ...boundary, messageCount: 1 }), null);
  assert.equal(beginRestore('A', restoreTarget, { ...boundary, promptRunId: 'another' }), null);
  assert.equal(beginRestore('B', restoreTarget, boundary), null);
  await state().selectSession('B');
  await state().selectSession('A');
  await assert.rejects(submitRestore(preview, { force: true, rewind: true }), /会话或恢复点已变化/);
  assert.equal(requests.includes(restorePath), false);
});

test('only the selected user turn or its own automation can own a combined rewind', async () => {
  overrides.set(checkpointPath, () => json({ checkpoints: [checkedStage] }));
  for (const kind of ['user', 'automation']) {
    overrides.set('GET /api/sessions/A', () => json({
      ...snapshot('A', 5), messageRunIds: ['prompt', 'prompt', 'run-a'],
      messages: [
        { role: 'user', content: 'first' }, { role: 'assistant', content: 'step' },
        { role: 'user', content: 'continue', origin: { kind } },
      ],
    }));
    await state().selectSession('A');
    const intent = beginRestore('A', restoreTarget, { messageCount: 0, promptRunId: 'prompt' });
    assert.equal(!!intent, kind === 'automation');
  }
});

test('a restore fails closed on missing file versions, changed owners or activity during preview', async () => {
  const intent = await setupRestore();
  for (const stage of [{ ...checkedStage, runId: 'another' }, {
    ...checkedStage, files: [{ relPath: 'one.txt' }],
  }]) {
    overrides.set(checkpointPath, () => json({ checkpoints: [stage] }));
    await assert.rejects(reviewRestore(intent), /已变化|无法核对文件/);
  }
  const finish = hold(checkpointPath);
  const preview = reviewRestore(intent);
  sources.at(-1)!.record(6, { type: 'run.status', status: 'running' });
  finish(json({ checkpoints: [checkedStage] }));
  await assert.rejects(preview, /会话或恢复点已变化/);
  assert.equal(beginRestore('A', restoreTarget, boundary), null);
  assert.equal(requests.includes(restorePath), false);
});

test('a slow combined rewind sends the exact prompt boundary and cannot navigate away from a later selection', async () => {
  const intent = await setupRestore();
  const preview = await reviewRestore(intent);
  const finish = hold(restorePath);
  const submitted = submitRestore(preview, { force: false, rewind: true });
  assert.deepEqual(payloads.get(restorePath), {
    scope: 'stage', expectedLastSeq: 5, expectedFiles: [checkedFile],
    rewindConversation: true, messageCount: 2, force: false,
  });
  await state().selectSession('B');
  finish(json({ restored: ['one.txt'], rewoundSession: { sessionId: 'branch' } }));
  await submitted;
  assert.equal(state().activeSessionId, 'B');
  assert.equal(requests.includes('GET /api/sessions/branch'), false);
});

test('a prompt acknowledgement starts the run when it precedes the event stream', async () => {
  await state().selectSession('A');
  overrides.set(promptPath, () => json({ run: postedRun(), duplicate: false }));
  await state().sendPrompt('hello');
  assert.deepEqual(state().activity, { kind: 'run', run: postedRun() });
});

test('a lost POST response is reconciled by a read without sending another prompt', async () => {
  await state().selectSession('A');
  overrides.set(promptPath, () => {
    overrides.set(receiptPath(), () => receipt(run.runId));
    throw new Error('offline');
  });
  await state().sendPrompt('accepted');
  assert.match(state().steerNotice ?? '', /已核对/);
  assert.deepEqual(requests.filter(p => p.includes('/messages')), [promptPath, receiptPath()]);
  assert.equal(state().activity.kind, 'idle');
});

test('only an explicit retry can repeat a POST and it keeps the original id and exact options', async () => {
  await state().selectSession('A');
  const options = { attachments: ['file-a'], skills: ['alpha'] };
  overrides.set(promptPath, () => {
    overrides.set(receiptPath(), () => receipt(null));
    throw new Error('lost before acceptance');
  });
  await assert.rejects(state().sendPrompt('same draft', options), /尚未确认/);
  const original = payloads.get(promptPath);
  assert.deepEqual(requests.filter(p => p.includes('/messages')), [promptPath, receiptPath()]);
  overrides.set(promptPath, () => json({ run: postedRun(), duplicate: false }));
  await state().sendPrompt('same draft', options);
  assert.deepEqual(payloads.get(promptPath), original);
  assert.deepEqual(requests.filter(p => p.includes('/messages')), [promptPath, receiptPath(), receiptPath(), promptPath]);
});

test('a pending prompt cannot silently turn into steering, even if the server returned the wrong receipt', async () => {
  await state().selectSession('A');
  overrides.set(promptPath, () => {
    overrides.set(receiptPath(), () => json({ sessionId: 'B', requestId: postedRun().requestId, runId: 'foreign' }));
    return json({ run: { ...postedRun(), sessionId: 'B' }, duplicate: false });
  });
  await assert.rejects(state().sendPrompt('same draft'), /尚未确认/);
  sources.at(-1)!.record(1, { type: 'run.status', status: 'running' });
  overrides.set(receiptPath(), () => receipt(null));
  await assert.rejects(state().sendSteer('same draft'), /未作为纠正/);
  overrides.set(receiptPath(), () => receipt(run.runId));
  await state().sendSteer('same draft');
  assert.match(state().steerNotice ?? '', /未重复提交/);
  assert.equal(requests.filter(p => p.endsWith('/steer')).length, 0);
  assert.equal(requests.filter(p => p === promptPath).length, 1);
});

for (const change of ['retype', 'skills', 'attachments'] as const) {
  test('a new prompt intent has its own request id after changing ' + change, async () => {
    await state().selectSession('A');
    const ui = useUiStore.getState;
    ui().setDraft('A', 'same text');
    overrides.set(promptPath, () => { throw new Error('offline'); });
    await assert.rejects(state().sendPrompt('same text'), /尚未确认/);
    const first = postedRun().requestId;
    if (change === 'retype') {
      ui().setDraft('A', 'other text');
      ui().setDraft('A', 'same text');
    }
    overrides.set(promptPath, () => json({ run: postedRun(), duplicate: false }));
    await state().sendPrompt('same text', change === 'skills' ? { skills: ['alpha'] }
      : change === 'attachments' ? { attachments: ['file-b'] } : {});
    assert.notEqual(postedRun().requestId, first);
    assert.equal(requests.filter(p => p === promptPath).length, 2);
  });
}

function reloadDraft() {
  // The draft text and sessionStorage survive a page reload. Neither the
  // selected file chips nor the in-memory request and revision maps do.
  const key = 'helmharness.v2.prompt.A';
  const saved = sessionStorage.getItem(key);
  forgetRequest(key);
  if (saved) sessionStorage.setItem(key, saved);
  useUiStore.setState({ draftRevisionBySession: {} });
}

test('a reload without the original attachment can only look up admission, even in steering mode', async () => {
  await state().selectSession('A');
  useUiStore.getState().setDraft('A', 'summarize this');
  overrides.set(promptPath, () => { throw new Error('offline'); });
  const options = { attachments: ['file-a'] };
  await assert.rejects(state().sendPrompt('summarize this', options), /尚未确认/);
  reloadDraft();
  overrides.set(receiptPath(), () => receipt(null));
  await assert.rejects(state().sendPrompt('summarize this'), /尚未确认.*附件/);
  overrides.set(receiptPath(), () => receipt(run.runId));
  await assert.rejects(state().sendPrompt('summarize this'), /已接收.*附件/);
  sources.at(-1)!.record(1, { type: 'run.status', status: 'running' });
  await assert.rejects(state().sendSteer('summarize this'), /已接收.*附件/);
  assert.deepEqual(requests.filter(p => p.startsWith('POST ')), [promptPath]);
  assert.equal(requests.filter(p => p === receiptPath()).length, 4);
  assert.equal(useUiStore.getState().draftBySession.A, 'summarize this');
});

test('deliberately retyping a pending prompt before reload still creates a new intent', async () => {
  await state().selectSession('A');
  const ui = useUiStore.getState;
  ui().setDraft('A', 'same words');
  overrides.set(promptPath, () => { throw new Error('offline'); });
  await assert.rejects(state().sendPrompt('same words'), /尚未确认/);
  const first = postedRun().requestId;
  overrides.set(receiptPath(), () => receipt(run.runId));
  ui().setDraft('A', '');
  ui().setDraft('A', 'same words');
  reloadDraft();
  overrides.set(promptPath, () => json({ run: postedRun(), duplicate: false }));
  await state().sendPrompt('same words');
  assert.notEqual(postedRun().requestId, first);
  assert.equal(requests.filter(p => p === promptPath).length, 2);
});

test('editing while looking up a pending message cannot turn the original click into a steer', async () => {
  await state().selectSession('A');
  const ui = useUiStore.getState;
  ui().setDraft('A', 'original');
  overrides.set(promptPath, () => { throw new Error('offline'); });
  await assert.rejects(state().sendPrompt('original'), /尚未确认/);
  overrides.set(receiptPath(), () => receipt(run.runId));
  sources.at(-1)!.record(1, { type: 'run.status', status: 'running' });
  const checking = state().sendSteer('original');
  ui().setDraft('A', 'next draft');
  await checking;
  assert.deepEqual(requests.filter(p => p.startsWith('POST ')), [promptPath]);
  assert.equal(ui().draftBySession.A, 'next draft');
});

test('a delayed prompt acknowledgement cannot revive a finished run', async () => {
  await state().selectSession('A');
  const { reply, pending } = await holdPrompt();
  const stream = sources.at(-1)!;
  stream.record(1, { type: 'run.status', status: 'running' });
  stream.record(2, { type: 'run.status', status: 'completed' });
  reply(json({ run: postedRun(), duplicate: false }));
  await pending;
  assert.equal(state().activity.kind, 'idle');
  assert.equal(state().lastSeq, 2);
});

test('a delayed prompt cannot demote a pending approval back to running', async () => {
  await state().selectSession('A');
  const { reply, pending } = await holdPrompt();
  const stream = sources.at(-1)!;
  stream.record(1, { type: 'run.status', status: 'running' });
  stream.record(2, { type: 'approval.requested', approvalId: 'approve', toolCallId: 'tool', toolName: 'write_file' });
  reply(json({ run: postedRun(), duplicate: false }));
  await pending;
  const activity = state().activity;
  assert.equal(activity.kind, 'run');
  assert.equal(activity.run.status, 'awaiting_approval');
  assert.equal(state().approvals[0]?.approvalId, 'approve');
});

for (const returnToA of [false, true]) {
  test('a delayed prompt cannot change the selection after A → B' + (returnToA ? ' → A' : ''), async () => {
    await state().selectSession('A');
    const { reply, pending } = await holdPrompt();
    await state().selectSession('B');
    if (returnToA) await state().selectSession('A');
    reply(json({ run: postedRun(), duplicate: false }));
    await pending;
    assert.equal(state().activeSessionId, returnToA ? 'A' : 'B');
    assert.equal(state().activity.kind, 'idle');
  });
}

const steerPath = 'POST /api/sessions/A/steer';
const compactPath = 'POST /api/sessions/A/compact';
const lost = () => { throw new TypeError('Failed to fetch'); };

function reloadAction(action: 'steer' | 'compact') {
  const key = 'helmharness.v2.' + action + '.A';
  const saved = sessionStorage.getItem(key);
  assert.ok(saved);
  assert.doesNotMatch(saved, /original correction|private-skill|run-a/);
  forgetRequest(key);
  sessionStorage.setItem(key, saved);
  useUiStore.setState({ draftRevisionBySession: {} });
}

test('a lost correction response needs an explicit retry and retains the original run, options and id across reload', async () => {
  await state().selectSession('A');
  sources.at(-1)!.record(1, { type: 'run.status', status: 'running' });
  useUiStore.getState().setDraft('A', 'original correction');
  overrides.set(steerPath, lost);
  const send = () => state().sendSteer('original correction', ['private-skill']);
  await assert.rejects(send(), /未确认纠正/);
  const initial = payloads.get(steerPath) as { requestId: string };
  assert.equal(initial.requestId, unresolvedAction('A', 'steer'));
  assert.equal(requests.filter(key => key === steerPath).length, 1);
  reloadAction('steer');
  overrides.set('GET /api/sessions/A', () => json({ ...snapshot('A', 1), activity: { kind: 'run', run } }));
  await state().selectSession('A');
  await assert.rejects(state().sendSteer('original correction'), /未发送新请求/);
  await assert.rejects(state().sendSteer('replacement', ['private-skill']), /未发送新请求/);
  assert.equal(requests.filter(key => key === steerPath).length, 1);
  overrides.set(steerPath, () => json({ runId: run.runId, duplicate: true }));
  await send();
  assert.deepEqual(payloads.get(steerPath), initial);
  assert.equal(unresolvedAction('A', 'steer'), null);
  assert.match(state().steerNotice ?? '', /没有重复提交/);
});

test('unconfirmed corrections cannot become new prompts or reach a different run, even after 409', async () => {
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  stream.record(1, { type: 'run.status', status: 'running' });
  overrides.set(steerPath, lost);
  const send = () => state().sendSteer('original correction');
  await assert.rejects(send(), /未确认纠正/);
  const original = unresolvedAction('A', 'steer')!;
  overrides.set(steerPath, () => Response.json({ error: { code: 'RUN_ALREADY_FINISHED' } }, { status: 409 }));
  await assert.rejects(send(), /未确认纠正/);
  assert.equal(unresolvedAction('A', 'steer'), original);
  stream.record(2, { type: 'run.status', status: 'completed' });
  await assert.rejects(state().sendPrompt('original correction'), /未发送新请求/);
  assert.ok(!requests.includes(promptPath));
  stream.record(3, { type: 'run.status', status: 'running', runId: 'run-b' });
  await assert.rejects(send(), /未发送新请求/);
  assert.equal(requests.filter(key => key === steerPath).length, 2);
  acknowledgeAction('B', 'steer', original);
  acknowledgeAction('A', 'steer', 'wrong-request');
  assert.equal(unresolvedAction('A', 'steer'), original);
  acknowledgeAction('A', 'steer', original);
  assert.equal(requests.filter(key => key === steerPath).length, 2, 'release sends nothing');
  overrides.set(steerPath, () => json({ runId: 'run-b', duplicate: false }));
  await state().sendSteer('new instruction');
  const fresh = payloads.get(steerPath) as { requestId: string; runId: string };
  assert.equal(fresh.runId, 'run-b');
  assert.notEqual(fresh.requestId, original);
});

test('an unacknowledged compaction retries only its original id after reload and preserves the provider warning', async () => {
  await state().selectSession('A');
  overrides.set(compactPath, lost);
  await assert.rejects(state().triggerCompaction(), /未确认压缩/);
  const initial = payloads.get(compactPath) as { requestId: string };
  assert.equal(initial.requestId, unresolvedAction('A', 'compact'));
  assert.equal(requests.filter(key => key === compactPath).length, 1);
  reloadAction('compact');
  const warning = { runId: null, compactionId: 'c1', seq: 2 };
  overrides.set('GET /api/sessions/A', () => json({ ...snapshot('A', 2), providerWarning: warning }));
  await state().selectSession('A');
  overrides.set(compactPath, () => json({ compactionId: 'c1', duplicate: true }));
  await state().triggerCompaction();
  assert.deepEqual(payloads.get(compactPath), initial);
  assert.equal(unresolvedAction('A', 'compact'), null);
  assert.equal(state().activity.kind, 'idle');
  assert.deepEqual(state().providerWarning, warning);
  assert.match(state().steerNotice ?? '', /没有重复启动/);
  overrides.set(compactPath, () => json({ compactionId: 'c2' }));
  await state().triggerCompaction();
  assert.notDeepEqual(payloads.get(compactPath), initial);
});

test('overlapping compact clicks do not post twice or revive stale activity after leaving and returning', async () => {
  await state().selectSession('A');
  const reply = hold(compactPath);
  const pending = state().triggerCompaction();
  await assert.rejects(state().triggerCompaction(), /重复点击/);
  await state().selectSession('B');
  assert.equal(unresolvedAction('B', 'compact'), null);
  await state().selectSession('A');
  reply(json({ compactionId: 'earlier' }));
  await pending;
  assert.equal(state().activity.kind, 'idle');
  assert.equal(requests.filter(key => key === compactPath).length, 1);
});

test('an old correction response cannot change a replacement selection or authorize a stale release', async () => {
  await state().selectSession('A');
  sources.at(-1)!.record(1, { type: 'run.status', status: 'running' });
  const sent = Promise.withResolvers<void>();
  const reply = hold(steerPath, sent.resolve);
  const pending = state().sendSteer('first');
  await Promise.race([sent.promise, pending]);
  const old = payloads.get(steerPath) as { requestId: string };
  await assert.rejects(state().sendSteer('first'), /重复点击/);
  await state().selectSession('B');
  reply(json({ runId: 'wrong', duplicate: true }));
  await assert.rejects(pending, /未确认纠正/);
  assert.equal(state().activeSessionId, 'B');
  assert.equal(state().steerNotice, null);
  assert.equal(unresolvedAction('B', 'steer'), null);
  assert.equal(unresolvedAction('A', 'steer'), old.requestId);
  useUiStore.getState().forgetSession('A');
  assert.equal(unresolvedAction('A', 'steer'), null);
});

test('an applied steer cannot reappear as pending after a delayed acknowledgement', async () => {
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  stream.record(1, { type: 'run.status', status: 'running' });
  const reply = hold('POST /api/sessions/A/steer');
  const pending = state().sendSteer('new instructions');
  const message = { role: 'user', content: 'new instructions' };
  stream.record(2, { type: 'steering.queued', message });
  stream.record(3, { type: 'message.user', message });
  reply(json({ runId: run.runId, duplicate: false }));
  await pending;
  assert.equal(state().steerNotice, null);
  assert.equal(state().messages.at(-1)?.content, message.content);
});

test('reopening a run restores its visible prefix exactly once and ignores mismatched or inactive prefixes', async () => {
  const activity = { kind: 'run', run };
  const partialAssistant = { runId: run.runId, content: 'first', reasoning: 'thinking' };
  const get = 'GET /api/sessions/A';
  overrides.set(get, () => json({ ...snapshot('A', 4), activity, partialAssistant }));
  await state().selectSession('A');
  const source = sources.at(-1)!;
  assert.ok(source.url.endsWith('after=4'));
  assert.equal(state().streamingContent, 'first');
  assert.equal(state().streamingReasoning, 'thinking');
  source.record(4, { type: 'assistant.delta', channel: 'content', text: 'first' });
  source.record(5, { type: 'assistant.delta', channel: 'content', text: ' next' });
  paint();
  assert.equal(state().streamingContent, 'first next');
  await state().selectSession('B');
  assert.equal(state().streamingContent, '');
  overrides.set(get, () => json({ ...snapshot('A', 5), activity, partialAssistant: { ...partialAssistant, runId: 'old' } }));
  await state().selectSession('A');
  assert.equal(state().streamingContent, '');
  await state().selectSession('B');
  overrides.set(get, () => json({ ...snapshot('A', 6), partialAssistant }));
  await state().selectSession('A');
  assert.equal(state().streamingReasoning, '');
});

test('an HTTP snapshot ahead of buffered or replayed deltas must not skip the stream prefix', async () => {
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  stream.record(1, { type: 'run.status', status: 'running' });
  stream.record(2, { type: 'assistant.delta', channel: 'content', text: 'first' });
  overrides.set('GET /api/sessions/A', () => json({ ...snapshot('A', 4), activity: { kind: 'run', run } }));
  await state().refreshActiveSession();
  stream.record(3, { type: 'assistant.delta', channel: 'content', text: ' middle' });
  stream.record(4, { type: 'assistant.delta', channel: 'reasoning', text: 'thought' });
  stream.record(5, { type: 'assistant.delta', channel: 'content', text: ' last' });
  paint();
  assert.equal(state().streamingContent, 'first middle last');
  assert.equal(state().streamingReasoning, 'thought');
  assert.equal(state().lastSeq, 5);
});

test('a snapshot cannot swallow a terminal event or leave a stale partial reply', async () => {
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  stream.record(1, { type: 'run.status', status: 'running' });
  stream.record(2, { type: 'assistant.delta', channel: 'content', text: 'partial' });
  paint();
  overrides.set('GET /api/sessions/A', () => json(snapshot('A', 3)));
  await state().refreshActiveSession();
  stream.record(3, { type: 'run.status', status: 'failed', error: { message: 'local fixture failed' } });
  assert.equal(state().streamingContent, '');
  assert.equal(state().lastRunError, 'local fixture failed');
  assert.equal(state().activity.kind, 'idle');
});

const uncertainError = {
  code: 'provider_network', message: 'PRIVATE-TRANSPORT-ERROR', status: null, details: { providerOutcome: 'unknown' },
};
const uncertainRun = { runId: run.runId, compactionId: null, seq: 2 };

test('an unknown model outcome survives reconnection, duplicated frames and reopening only its own session', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  stream.onopen?.();
  stream.record(1, { type: 'run.status', status: 'running' });
  stream.onerror?.();
  t.mock.timers.tick(1_000);
  const resumed = sources.at(-1)!;
  assert.ok(resumed.url.endsWith('/stream?after=1'));
  const view = { ...snapshot('A', 2), providerWarning: uncertainRun };
  overrides.set('GET /api/sessions/A', () => json(view));
  resumed.onopen?.();
  resumed.record(2, { type: 'run.status', status: 'failed', error: uncertainError });
  resumed.record(2, { type: 'run.status', status: 'completed' });
  assert.equal(state().lastRunError, null, 'never display untrusted provider text for an unknown outcome');
  assert.deepEqual(state().providerWarning, uncertainRun);
  await state().refreshActiveSession();
  assert.deepEqual(state().providerWarning, uncertainRun);
  await state().selectSession('B');
  assert.equal(state().providerWarning, null);
  await state().selectSession('A');
  assert.deepEqual(state().providerWarning, uncertainRun);
  assert.ok(!requests.some(key => key.startsWith('POST ')));
});

test('only accepting a fresh prompt clears a warning, never a failed submission or duplicate response', async () => {
  const get = 'GET /api/sessions/A';
  const post = 'POST /api/sessions/A/messages';
  overrides.set(get, () => json({ ...snapshot('A', 2), providerWarning: uncertainRun }));
  await state().selectSession('A');
  overrides.set(post, () => { throw new Error('offline'); });
  await assert.rejects(state().sendPrompt('not admitted'), /尚未确认/);
  assert.deepEqual(state().providerWarning, uncertainRun);
  overrides.set(post, () => json({ duplicate: true, run: { ...postedRun(), status: 'failed', error: uncertainError } }));
  await state().sendPrompt('same operation');
  assert.deepEqual(state().providerWarning, uncertainRun);
  const { reply: release, pending } = await holdPrompt('fresh operation');
  assert.deepEqual(state().providerWarning, uncertainRun);
  release(json({ duplicate: false, run: { ...postedRun(), runId: 'run-b' } }));
  await pending;
  assert.equal(state().providerWarning, null);
  assert.equal(state().activity.kind, 'run');
  assert.equal(requests.filter(key => key === post).length, 3);
});

test('a delayed prompt acknowledgement and stale snapshot cannot clear a newer unknown outcome', async () => {
  await state().selectSession('A');
  const { reply, pending } = await holdPrompt();
  const late = hold('GET /api/sessions/A');
  const refreshing = state().refreshActiveSession();
  const stream = sources.at(-1)!;
  stream.record(1, { type: 'run.status', status: 'running' });
  stream.record(2, { type: 'run.status', status: 'failed', error: uncertainError });
  late(json(snapshot('A', 0)));
  reply(json({ run: postedRun(), duplicate: false }));
  await Promise.all([pending, refreshing]);
  assert.deepEqual(state().providerWarning, uncertainRun);
  assert.equal(state().activity.kind, 'idle');
  stream.record(3, { type: 'run.status', status: 'running', runId: 'run-b' });
  assert.equal(state().providerWarning, null);
  stream.record(4, { type: 'run.status', status: 'failed', runId: 'run-b', error: { message: 'known rejection' } });
  assert.equal(state().lastRunError, 'known rejection');
  assert.equal(state().providerWarning, null);
});

test('a read-only prompt receipt confirms local admission without dismissing an unknown provider outcome', async () => {
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  overrides.set(promptPath, () => {
    stream.record(1, { type: 'run.status', status: 'running' });
    stream.record(2, { type: 'run.status', status: 'failed', error: uncertainError });
    overrides.set(receiptPath(), () => receipt(run.runId));
    throw new Error('lost local acknowledgement');
  });
  await state().sendPrompt('local accepted');
  assert.deepEqual(state().providerWarning, uncertainRun);
  assert.equal(state().activity.kind, 'idle');
  assert.deepEqual(requests.filter(p => p.includes('/messages')), [promptPath, receiptPath()]);
});

test('manual summarization failures survive reload and a skipped attempt until a new operation starts', async () => {
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  const scope = { runId: null, compactionId: 'c1' };
  const problem = { ...scope, seq: 2 };
  const acknowledge = hold('POST /api/sessions/A/compact');
  const pending = state().triggerCompaction();
  stream.record(1, { type: 'compaction.started', ...scope, durableMessages: 3, estimatedTokens: 200 });
  stream.record(2, { type: 'compaction.failed', ...scope, error: uncertainError });
  acknowledge(json({ compactionId: scope.compactionId }));
  await pending;
  assert.deepEqual(state().providerWarning, problem);
  assert.doesNotMatch(JSON.stringify(state().compactionBanner), /PRIVATE-TRANSPORT-ERROR/);
  state().clearCompactionBanner();
  assert.deepEqual(state().providerWarning, problem);
  overrides.set('GET /api/sessions/A', () => json({ ...snapshot('A', 2), providerWarning: problem }));
  await state().selectSession('A');
  assert.deepEqual(state().providerWarning, problem);
  const current = sources.at(-1)!;
  current.record(3, { type: 'compaction.skipped', runId: null, compactionId: 'c2', reason: 'short' });
  assert.deepEqual(state().providerWarning, problem);
  current.record(4, { type: 'compaction.started', runId: null, compactionId: 'c3', durableMessages: 4, estimatedTokens: 500 });
  assert.equal(state().providerWarning, null);
  current.record(5, { type: 'compaction.skipped', runId: null, compactionId: 'c3', reason: 'unchanged' });
  assert.equal(state().providerWarning, null);
});

test('automatic compaction and its terminal error yield one owned warning without echoed transport details', async () => {
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  stream.record(1, { type: 'run.status', status: 'running' });
  stream.record(2, { type: 'compaction.started', compactionId: 'c1', durableMessages: 3, estimatedTokens: 200 });
  stream.record(3, { type: 'compaction.failed', compactionId: 'c1', error: uncertainError });
  stream.record(4, {
    type: 'run.status', status: 'failed',
    error: { ...uncertainError, code: 'CONTEXT_BUDGET_EXCEEDED', details: { ...uncertainError.details, summaryCode: 'provider_network' } },
  });
  assert.deepEqual(state().providerWarning, { ...uncertainRun, seq: 4 });
  assert.equal(state().compactionBanner, null);
  assert.equal(state().lastRunError, null);
});

test('a restarted service can end a stranded compaction without advancing the journal cursor', async () => {
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  const scope = { runId: null, compactionId: 'stranded' };
  stream.record(1, { type: 'compaction.started', ...scope, durableMessages: 5, estimatedTokens: 400 });
  assert.equal(state().activeCompactionId, scope.compactionId);
  const warning = { ...scope, seq: 1, reason: 'interrupted' };
  overrides.set('GET /api/sessions/A', () => json({ ...snapshot('A', 1), providerWarning: warning }));
  await state().refreshActiveSession();
  assert.deepEqual(state().providerWarning, warning);
  assert.equal(state().activity.kind, 'idle');
  assert.equal(state().activeCompactionId, null);
  assert.equal(state().compactionBanner, null);
  stream.record(2, { type: 'compaction.skipped', runId: null, compactionId: 'second', reason: 'no_history' });
  assert.equal(state().compactionBanner?.compactionId, 'second');
  assert.deepEqual(state().providerWarning, warning);
});

test('replayed interruptions match the snapshot and a copied branch run does not warn about a new charge', async () => {
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  stream.record(1, { type: 'run.status', status: 'interrupted', reason: 'fork_history_snapshot' });
  assert.equal(state().providerWarning, null);
  const scope = { runId: null, compactionId: 'summary' };
  stream.record(2, { type: 'compaction.started', ...scope, durableMessages: 5, estimatedTokens: 400 });
  stream.record(3, { type: 'compaction.failed', ...scope, error: { ...uncertainError, code: 'interrupted' } });
  assert.deepEqual(state().providerWarning, { ...scope, seq: 3, reason: 'interrupted' });
  assert.equal(state().compactionBanner, null);
});

test('warnings must belong to a single operation in the visible session through its current cursor', async () => {
  for (const view of [
    { providerWarning: { ...uncertainRun, seq: 3 } },
    { providerWarning: { ...uncertainRun, seq: 0 } },
    { providerWarning: { ...uncertainRun, compactionId: 'ambiguous' } },
    { providerWarning: { ...uncertainRun, runId: null } },
    { providerWarning: uncertainRun, activity: { kind: 'run', run } },
    { providerWarning: uncertainRun, session: snapshot('B').session },
  ]) {
    overrides.set('GET /api/sessions/A', () => json({ ...snapshot('A', 2), ...view }));
    await state().selectSession('A');
    assert.equal(state().providerWarning, null);
  }
});

for (const reason of ['cancelled', 'interrupted'] as const) {
  test(reason + ' runs retain a distinct caution without claiming dispatch or confirmed charges', async () => {
    await state().selectSession('A');
    const stream = sources.at(-1)!;
    stream.record(1, { type: 'run.status', status: 'running' });
    stream.record(2, { type: 'run.status', status: reason, error: null });
    const warning = { ...uncertainRun, reason };
    assert.deepEqual(state().providerWarning, warning);
    overrides.set('GET /api/sessions/A', () => json({ ...snapshot('A', 2), providerWarning: warning }));
    await state().selectSession('A');
    assert.deepEqual(state().providerWarning, warning);
  });
}

test('a late questions list cannot restore an answered question', async () => {
  await state().selectSession('A');
  stopSync = state().startGlobalSync();
  const reply = hold('GET /api/sessions/A/questions');
  const pending = state().refreshPendingQuestions();
  sources.at(-1)!.domain({ type: 'question.resolved', sessionId: 'A', questionId: 'q1' });
  reply(json({ questions: [{ questionId: 'q1', sessionId: 'A' }] }));
  await pending;
  assert.deepEqual(state().pendingQuestions, []);
});

test('a delayed auxiliary snapshot cannot overwrite a newer file list', async () => {
  await state().selectSession('A');
  const reply = hold('GET /api/sessions/A/files');
  const pending = state().refreshActiveSession();
  overrides.set('GET /api/sessions/A/files', () => json({ files: [{ fileId: 'new' }] }));
  await state().refreshSessionFiles();
  reply(json({ files: [{ fileId: 'old' }] }));
  await pending;
  assert.equal(state().sessionFiles[0]?.fileId, 'new');
});

test('a temporary file list failure preserves the last successful result', async () => {
  await state().selectSession('A');
  overrides.set('GET /api/sessions/A/files', () => json({ files: [{ fileId: 'new' }] }));
  await state().refreshSessionFiles();
  overrides.set('GET /api/sessions/A/files', () => new Response('', { status: 503 }));
  await state().refreshActiveSession();
  assert.equal(state().sessionFiles[0]?.fileId, 'new');
});

test('slow session lists cannot undo a more recent list update', async () => {
  const reply = hold('GET /api/sessions');
  const pending = state().loadSessions(false);
  await state().loadSessions(false);
  reply(json([snapshot('old').session]));
  await pending;
  assert.deepEqual(state().sessions.map(item => item.sessionId), ['A', 'B']);
});

test('an old refresh cannot publish after the same session is reselected', async () => {
  await state().selectSession('A');
  const reply = hold('GET /api/sessions/A/files');
  const pending = state().refreshSessionFiles();
  await state().selectSession('B');
  await state().selectSession('A');
  reply(json({ files: [{ fileId: 'old' }] }));
  await pending;
  assert.deepEqual(state().sessionFiles, []);
});

test('a slow peripheral tab does not delay the initial stream or hide the next approval', async () => {
  const reply = hold(observationPath);
  const pending = state().selectSession('A');
  await new Promise<void>(resolve => setImmediate(resolve));
  const stream = sources.at(-1)!;
  assert.ok(stream);
  stream.record(1, { type: 'run.status', status: 'running' });
  stream.record(2, { type: 'approval.requested', approvalId: 'p', toolCallId: 'one', toolName: 'write_file' });
  assert.equal(state().approvals[0]?.approvalId, 'p');
  const tab = state().refreshObservability('A', 'view');
  assert.equal(requests.filter(key => key === observationPath).length, 1);
  reply(observed(1));
  await tab;
  await pending;
  assert.equal(state().approvals[0]?.approvalId, 'p');
});

test('the transcript and visible workbench share one terminal read and re-open still refreshes', async () => {
  const reads = () => requests.filter(key => key === observationPath).length;
  await state().selectSession('A');
  assert.equal(reads(), 1);
  const stream = sources.at(-1)!;
  const reply = hold(observationPath);
  stream.record(1, { type: 'run.status', status: 'completed' });
  const tab = state().refreshObservability('A', 'revision');
  assert.equal(reads(), 2);
  assert.equal(state().observabilityLoading, true);
  reply(observed(2));
  await tab;
  await state().refreshObservability('A', 'revision');
  assert.equal(reads(), 2, 'late revision effect must join the settled terminal read');
  assert.equal(state().sessionObservability?.generatedAt, 2);
  assert.equal(state().observabilityLoading, false);
  stream.record(2, { type: 'tool.finished', toolName: 'read_file', message: {
    role: 'tool', toolCallId: 't', content: 'ok', isError: false,
  } });
  await state().refreshObservability('A', 'revision');
  assert.equal(reads(), 3, 'a later visible revision still requests fresh data');
  await state().refreshObservability('A', 'view');
  assert.equal(reads(), 4, 'diagnostic changes need not advance a workbench revision');
});

test('a terminal refresh updates both turns and only the correct nested receipt without an open tab', async () => {
  const messages = ['first', 'second'].flatMap(content => [
    { role: 'user', content },
    { role: 'assistant', content: '', toolCalls: [{ id: 'p', name: 'run_code', argumentsJson: '{}' }] },
    { role: 'tool', toolCallId: 'p', content: 'handled', isError: false },
  ]);
  overrides.set('GET /api/sessions/A', () => json({
    ...snapshot('A', 6), messages, messageRunIds: ['first', 'first', 'first', 'second', 'second', 'second'],
  }));
  await state().selectSession('A');
  const outer = { toolCallId: 'p', parentToolCallId: null, toolName: 'run_code', isError: false,
    finishedAt: 20, execution: 'returned' };
  const child = { ...outer, toolCallId: 'nested', parentToolCallId: 'p', toolName: 'write_file',
    isError: true, execution: 'denied' };
  overrides.set(observationPath, () => observed(2, [
    { runId: 'first', durationMs: 10, finishedAt: 10, tools: [outer], modelCalls: [] },
    { runId: 'second', durationMs: 20, finishedAt: 30, tools: [outer, child], modelCalls: [] },
  ]));
  sources.at(-1)!.record(7, { type: 'run.status', status: 'completed', runId: 'second' });
  await new Promise<void>(resolve => setImmediate(resolve));
  const { messageRunIds, liveTools, sessionObservability } = state();
  const turns = groupMessagesIntoTurns({
    messages: state().messages, messageRunIds, liveTools, cutIndex: 0, checkpoints: [], observability: sessionObservability,
  }).activeTurns;
  assert.deepEqual(turns.map(turn => [turn.durationMs, turn.stats.subcallCount, turn.stats.errorCount]),
    [[10, 0, 0], [20, 1, 1]]);
  assert.equal(requests.filter(key => key === observationPath).length, 2);
});

test('manual refresh supersedes old work, including late successes and access errors after abort', async () => {
  await state().selectSession('A');
  const first = hold(observationPath);
  const slowSuccess = state().refreshObservability('A', 'manual');
  const second = hold(observationPath);
  const slowError = state().refreshObservability('A', 'manual');
  const third = hold(observationPath);
  const latest = state().refreshObservability('A', 'manual');
  assert.ok(observationSignals.at(-2)?.aborted);
  assert.equal(observationSignals.at(-1)?.aborted, false);
  first(observed(1));
  await slowSuccess;
  assert.equal(state().observabilityLoading, true);
  assert.equal(state().sessionObservability?.generatedAt, 0);
  third(observed(3));
  await latest;
  second(new Response('', { status: 403 }));
  await slowError;
  assert.equal(state().observabilityError, null);
  assert.equal(state().sessionObservability?.generatedAt, 3);

  const stale = hold(observationPath);
  const old = state().refreshObservability('A', 'manual');
  overrides.set(observationPath, () => new Response('', { status: 503 }));
  await state().refreshObservability('A', 'manual');
  stale(observed(4));
  await old;
  assert.match(state().observabilityError!, /503/);
  assert.equal(state().sessionObservability?.generatedAt, 3);
  assert.equal(state().observabilityLoading, false);
  overrides.set(observationPath, () => observed(5));
  await state().refreshObservability('A', 'manual');
  assert.equal(state().observabilityError, null);
  assert.equal(state().sessionObservability?.generatedAt, 5);
});

test('observability cannot cross A → B → A, mismatched responses or deletion', async () => {
  await state().selectSession('A');
  const reply = hold(observationPath);
  const pending = state().refreshObservability('A', 'manual');
  const switching = state().selectSession('B');
  assert.equal(state().sessionObservability, null);
  assert.ok(observationSignals.at(-1)?.aborted);
  await switching;
  await state().refreshObservability('A', 'view');
  assert.equal(state().sessionObservability?.sessionId, 'B');
  await state().selectSession('A');
  reply(observed(2));
  await pending;
  assert.equal(state().sessionObservability?.generatedAt, 0);
  overrides.set(observationPath, () => json({ sessionId: 'B', runs: [] }));
  await state().refreshObservability('A', 'manual');
  assert.match(state().observabilityError!, /不匹配/);
  assert.equal(state().sessionObservability?.sessionId, 'A');
  const late = hold(observationPath);
  const update = state().refreshObservability('A', 'manual');
  stopSync = state().startGlobalSync();
  sources.at(-1)!.domain({ type: 'session.deleted', sessionId: 'A', at: 10 });
  late(observed(3, [withBudget(1, 50)]));
  await update;
  assert.notEqual(state().activeSessionId, 'A');
  assert.notEqual(state().sessionObservability?.sessionId, 'A');
  assert.equal(state().lastBudget, null);
});

test('access loss clears observations and budget, including parallel session refreshes', async () => {
  for (const status of [401, 403, 404, 410]) {
    overrides.set(observationPath, () => observed(1, [withBudget(1, 10)]));
    await state().selectSession('A');
    assert.equal(state().lastBudget?.inputTokens, 10);
    overrides.set(observationPath, () => new Response('', { status }));
    await state().refreshObservability('A', 'manual');
    assert.equal(state().sessionObservability, null);
    assert.equal(state().lastBudget, null);
    assert.ok(state().observabilityError?.includes(String(status)));
  }
  const reply = hold(observationPath);
  overrides.set('GET /api/sessions/A', () => new Response('', { status: 404 }));
  const pending = state().refreshActiveSession();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(observationSignals.at(-1)?.aborted);
  reply(observed(2, [withBudget(2, 20)]));
  await pending;
  const reads = requests.filter(key => key === observationPath).length;
  await state().refreshObservability('A', 'revision');
  assert.equal(requests.filter(key => key === observationPath).length, reads);
  assert.equal(state().sessionObservability, null);
  assert.equal(state().lastBudget, null);
  assert.match(state().observabilityError!, /404/);
});

test('reconnect refreshes budgets without regressing newer stream data or counting inherited calls', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  overrides.set(observationPath, () => observed(1, [withBudget(1, 10), withBudget(2, 99, true)]));
  overrides.set('GET /api/sessions/A', () => json(snapshot('A', 2)));
  await state().selectSession('A');
  assert.equal(state().lastBudget?.inputTokens, 10);
  const stream = sources.at(-1)!;
  stream.onopen?.();
  const reply = hold(observationPath);
  const tab = state().refreshObservability('A', 'view');
  stream.record(3, { type: 'message.assistant', message: { role: 'assistant', toolCalls: [] }, budget: { inputTokens: 30 } });
  reply(observed(2, [withBudget(1, 10)]));
  await tab;
  assert.equal(state().lastBudget?.inputTokens, 30);
  stream.onerror?.();
  t.mock.timers.tick(1_000);
  overrides.set(observationPath, () => observed(3, [withBudget(5, 50)]));
  sources.at(-1)!.onopen?.();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(state().lastBudget?.inputTokens, 50);
  assert.equal(requests.filter(key => key === observationPath).length, 3);
});

test('reconnect resumes after buffered but unpainted deltas, ignores duplicates and late abandoned streams', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  stream.onopen?.();
  stream.record(1, { type: 'assistant.delta', channel: 'content', text: 'abc' });
  stream.onerror?.();
  assert.ok(stream.closed);
  t.mock.timers.tick(1_000);
  const next = sources.at(-1)!;
  assert.ok(next.url.endsWith('/stream?after=1'));
  next.onopen?.();
  stream.record(2, { type: 'assistant.delta', channel: 'content', text: 'wrong' });
  next.record(1, { type: 'assistant.delta', channel: 'content', text: 'abc' });
  next.record(2, { type: 'assistant.delta', channel: 'content', text: 'def' });
  paint();
  assert.equal(state().streamingContent, 'abcdef');
  assert.equal(state().lastSeq, 2);
});

for (const invalid of ['wrong session', 'gap', 'malformed frame']) {
  test('replays from the last accepted cursor after a ' + invalid, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await state().selectSession('A');
    const stream = sources.at(-1)!;
    stream.record(1, { type: 'run.status', status: 'running' });
    if (invalid === 'wrong session') stream.record(2, { type: 'run.status', sessionId: 'B', status: 'failed' });
    if (invalid === 'gap') stream.record(3, { type: 'run.status', status: 'completed' });
    if (invalid === 'malformed frame') stream.dispatchEvent(new MessageEvent('record', { data: '{' }));
    assert.equal(state().lastSeq, 1);
    assert.equal(state().activity.kind, 'run');
    assert.ok(stream.closed);
    t.mock.timers.tick(1_000);
    const replacement = sources.at(-1)!;
    assert.ok(replacement.url.endsWith('/stream?after=1'));
    replacement.record(2, { type: 'message.user', message: { role: 'user', content: 'recovered' } });
    assert.equal(state().messages[0]?.content, 'recovered');
  });
}

test('switching sessions cancels scheduled reconnect and any pending paint', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await state().selectSession('A');
  const stream = sources.at(-1)!;
  stream.record(1, { type: 'assistant.delta', channel: 'reasoning', text: 'A only' });
  stream.onerror?.();
  await state().selectSession('B');
  t.mock.timers.tick(60_000);
  paint();
  assert.equal(state().streamingReasoning, '');
  assert.equal(state().lastSeq, 0);
  assert.equal(sources.length, 2);
  assert.equal(sources[1]?.url, '/api/sessions/B/stream?after=0');
});

test('evidence consent is invalidated by active-session and global settings events, without a workspace scan', async () => {
  await state().selectSession('A');
  stopSync = state().startGlobalSync();
  const bus = sources.at(-1)!;
  const initial = state().evidenceRevision;
  const workspace = state().workbenchRevision;
  requests.length = 0;
  bus.domain({ type: 'evidence.changed', sessionId: 'B', at: 10 });
  assert.equal(state().evidenceRevision, initial);
  bus.domain({ type: 'evidence.changed', sessionId: 'A', at: 10 });
  assert.equal(state().evidenceRevision, initial + 1);
  bus.domain({ type: 'settings.changed', at: 10 });
  assert.equal(state().evidenceRevision, initial + 2, 'same timestamp must not collapse a second invalidation');
  assert.equal(state().workbenchRevision, workspace);
  assert.deepEqual(requests, []);
  await state().selectSession('B');
  const selected = state().evidenceRevision;
  bus.domain({ type: 'evidence.changed', sessionId: 'A', at: 11 });
  assert.equal(state().evidenceRevision, selected);
  bus.domain({ type: 'evidence.changed', sessionId: 'B', at: 12 });
  assert.equal(state().evidenceRevision, selected + 1);
});

test('global reconnect recovers domain changes made while disconnected', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await state().selectSession('A');
  stopSync = state().startGlobalSync();
  const bus = sources.at(-1)!;
  bus.onopen?.();
  bus.onerror?.();
  t.mock.timers.tick(2_000);
  const resumed = sources.at(-1)!;
  assert.notEqual(resumed, bus);
  requests.length = 0;
  overrides.set('GET /api/sessions/A/questions', () => json({ questions: [{ questionId: 'lost' }] }));
  const previousEvidence = state().evidenceRevision;
  resumed.onopen?.();
  assert.equal(state().evidenceRevision, previousEvidence + 1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(requests.includes('GET /api/sessions'));
  assert.equal(state().pendingQuestions[0]?.questionId, 'lost');
});

function sessionMissing(status = 404, code = 'SESSION_NOT_FOUND') {
  return Response.json({ error: { code, message: 'fixture' } }, { status });
}

test('reconnect retires a session deleted while offline and cannot replay its approval or old diagnostics', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await state().loadSessions(false);
  await state().selectSession('A');
  const first = sources.at(-1)!;
  first.onopen?.();
  first.record(1, { type: 'run.status', status: 'running' });
  first.record(2, { type: 'message.user', message: { role: 'user', content: 'old message' } });
  first.record(3, { type: 'approval.requested', approvalId: 'gone', toolCallId: 'one', toolName: 'write_file' });
  assert.equal(state().approvals[0]?.approvalId, 'gone');
  const ui = useUiStore.getState;
  ui().setDraft('A', 'retired draft');
  ui().setDraft('B', 'keep this');
  t.after(() => ui().setDraft('B', ''));
  stopSync = state().startGlobalSync();
  const bus = sources.at(-1)!;
  bus.onopen?.();
  bus.onerror?.();
  first.onerror?.();
  t.mock.timers.tick(2_000);
  const resumed = sources.findLast(s => s.url === '/api/stream')!;
  const orphan = sources.findLast(s => s.url.includes('/sessions/A/stream'))!;
  assert.notEqual(resumed, bus);
  assert.notEqual(orphan, first);
  const staleList = hold('GET /api/sessions');
  const staleView = hold(observationPath);
  const missing = hold('GET /api/sessions/A');
  resumed.onopen?.();
  // Another client stopped and deleted A while this tab was offline.
  overrides.set('GET /api/sessions', () => json([snapshot('B').session]));
  missing(sessionMissing());
  await new Promise<void>(resolve => setImmediate(resolve));
  staleList(json([snapshot('A').session, snapshot('B').session]));
  staleView(observed(10, [withBudget(2, 123)]));
  orphan.record(4, { type: 'approval.requested', approvalId: 'late', toolCallId: 'extra', toolName: 'write_file' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(orphan.closed, true);
  assert.equal(state().activeSessionId, 'B');
  assert.deepEqual(state().sessions.map(s => s.sessionId), ['B']);
  assert.deepEqual(state().messages, []);
  assert.deepEqual(state().approvals, []);
  assert.equal(state().activity.kind, 'idle');
  assert.equal(state().sessionObservability?.sessionId, 'B');
  assert.equal(state().lastBudget, null);
  assert.equal(ui().draftBySession.A, undefined);
  assert.equal(ui().draftBySession.B, 'keep this');
  await assert.rejects(state().decideApproval('gone', 'approve'), /审批/);
  assert.ok(!requests.some(key => key.startsWith('POST ')));
});

test('a missing primary snapshot on selection clears the last deleted session', async () => {
  overrides.set('GET /api/sessions', () => json([snapshot('A').session]));
  await state().loadSessions(false);
  overrides.set('GET /api/sessions/A', () => sessionMissing());
  await state().selectSession('A');
  assert.equal(state().activeSessionId, null);
  assert.deepEqual(state().sessions, []);
  assert.equal(state().loadingSession, false);
  assert.equal(state().streamStatus, 'idle');
});

test('optional reads, uncertain HTTP failures and stale missing snapshots cannot discard a current draft', async () => {
  const path = 'GET /api/sessions/A';
  await state().loadSessions(false);
  await state().selectSession('A');
  const ui = useUiStore.getState;
  ui().setDraft('A', 'keep');
  const verify = () => {
    assert.equal(state().activeSessionId, 'A');
    assert.equal(state().activeSession?.sessionId, 'A');
    assert.ok(state().sessions.some(s => s.sessionId === 'A'));
    assert.equal(ui().draftBySession.A, 'keep');
  };
  overrides.set(observationPath, () => sessionMissing());
  overrides.set('GET /api/sessions/A/files', () => sessionMissing());
  await state().refreshActiveSession();
  verify();
  overrides.set('GET /api/sessions', () => json([snapshot('B').session]));
  await state().loadSessions(false);
  assert.equal(state().activeSessionId, 'A');
  assert.equal(ui().draftBySession.A, 'keep');
  overrides.delete('GET /api/sessions');
  await state().loadSessions(false);
  for (const error of [sessionMissing(404, 'ROUTE_NOT_FOUND'), sessionMissing(403), sessionMissing(503)]) {
    overrides.set(path, () => error);
    await state().refreshActiveSession();
    verify();
  }
  for (const reselect of [false, true]) {
    const stale = hold(path);
    const pending = state().refreshActiveSession();
    if (reselect) {
      await state().selectSession('B');
      await state().selectSession('A');
    } else {
      await state().refreshActiveSession();
    }
    stale(sessionMissing());
    await pending;
    verify();
  }
  const stale = hold(path);
  const pending = state().selectSession('A');
  await state().selectSession('A');
  stale(sessionMissing());
  await pending;
  verify();
});

test('a late permissions change from a past visit cannot overwrite the current policy', async () => {
  await state().selectSession('A');
  const reply = hold('PUT /api/sessions/A/permissions');
  const pending = state().setPermissionMode('sandbox-auto');
  await state().selectSession('B');
  overrides.set('GET /api/sessions/A/permissions', () => json({ mode: 'plan' }));
  await state().selectSession('A');
  reply(json({ mode: 'sandbox-auto' }));
  await pending;
  assert.equal(state().sessionPermissions?.mode, 'plan');
});

test('permission review reports failed reads and revocation only targets a still-visible allow rule', async () => {
  const allow = { id: 'granted', scope: 'session' as const, tool: 'write_file', effect: 'allow' as const, createdAt: 1 };
  const deny = { ...allow, id: 'blocked', effect: 'deny' as const };
  const policy = { mode: 'ask', sessionRules: [allow, deny], persistentRules: [] };
  const read = 'GET /api/sessions/A/permissions';
  const save = 'PUT /api/sessions/A/permissions';
  overrides.set(read, () => json(policy));
  await state().selectSession('A');
  overrides.set(read, () => { throw new Error('offline'); });
  await assert.rejects(state().refreshPermissions(true), /offline/);
  assert.deepEqual(state().sessionPermissions, policy);
  await assert.rejects(state().removePermissionRule('A', deny), /授权范围/);
  await assert.rejects(state().removePermissionRule('A', { ...allow, tool: 'other' }), /授权范围/);
  await assert.rejects(state().removePermissionRule('A', { ...allow, scope: 'persistent' }), /授权范围/);
  assert.ok(!requests.includes(save));
  overrides.set(save, () => json({ ...policy, sessionRules: [deny] }));
  await state().removePermissionRule('A', allow);
  assert.deepEqual(payloads.get(save), { removeRuleId: allow.id });
  assert.deepEqual(state().sessionPermissions?.sessionRules, [deny]);
  await state().selectSession('B');
  await assert.rejects(state().removePermissionRule('A', allow), /会话/);
  await assert.rejects(state().setPermissionMode('auto-edit', 'A'), /会话/);
  assert.ok(!requests.includes('PUT /api/sessions/B/permissions'));
});

test('a completed branch operation cannot steal navigation from a later user choice', async () => {
  await state().selectSession('A');
  const input = { sessionId: 'A', expectedLastSeq: state().lastSeq, messageCount: 0 };
  await assert.rejects(state().rewindToTurn({ ...input, sessionId: 'B' }), /会话/);
  await assert.rejects(state().rewindToTurn({ ...input, expectedLastSeq: input.expectedLastSeq + 1 }), /历史/);
  const path = 'POST /api/sessions/A/rewind';
  assert.ok(!requests.includes(path));
  const sent = Promise.withResolvers<void>();
  const reply = hold(path, sent.resolve);
  const pending = state().rewindToTurn(input);
  await Promise.race([sent.promise, pending]);
  const { requestId, ...body } = payloads.get(path) as { requestId: string };
  assert.match(requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(body, { messageCount: 0, expectedLastSeq: input.expectedLastSeq });
  await assert.rejects(state().rewindToTurn(input), /重复提交/);
  assert.equal(requests.filter(r => r === path).length, 1);
  await state().selectSession('B');
  reply(json({ session: snapshot('branch').session }));
  await pending;
  assert.equal(state().activeSessionId, 'B');
});

test('a lost branch response keeps its intent through explicit retry and checks the branch receipt', async () => {
  const path = 'POST /api/sessions/A/rewind';
  const body = () => payloads.get(path) as { requestId: string };
  const input = { sessionId: 'A', expectedLastSeq: 0, messageCount: 0, newPrompt: 'corrected' };
  await state().selectSession('A');
  overrides.set(path, () => { throw new Error('response lost'); });
  await assert.rejects(state().rewindToTurn(input), /结果未确认/);
  const first = body().requestId;
  assert.match(first, /^[a-f0-9-]{36}$/);
  assert.equal(requests.filter(r => r === path).length, 1);
  await state().selectSession('B');
  await state().selectSession('A');
  overrides.set(path, () => json({ session: snapshot('branch').session, run: { ...run, requestId: first } }));
  await assert.rejects(state().rewindToTurn(input), /结果未确认/);
  assert.equal(state().activeSessionId, 'A');
  assert.equal(body().requestId, first);
  overrides.set(path, () => json({
    session: snapshot('branch').session, run: { ...run, requestId: body().requestId, sessionId: 'branch' },
  }));
  await state().rewindToTurn(input);
  assert.equal(body().requestId, first);
  assert.equal(state().activeSessionId, 'branch');
  await state().selectSession('A');
  await state().rewindToTurn(input);
  assert.notEqual(body().requestId, first, 'a confirmed request is no longer pending');
});

test('editing the branch prompt creates another intent and navigating during preparation cancels before POST', async () => {
  const path = 'POST /api/sessions/A/rewind';
  const input = { sessionId: 'A', expectedLastSeq: 0, messageCount: 0, newPrompt: 'first' };
  await state().selectSession('A');
  const pending = state().rewindToTurn(input);
  const leaving = state().selectSession('B');
  await assert.rejects(pending, /会话或历史/);
  await leaving;
  assert.equal(requests.includes(path), false);

  await state().selectSession('A');
  overrides.set(path, () => new Response('', { status: 503 }));
  await assert.rejects(state().rewindToTurn(input), /结果未确认/);
  const first = (payloads.get(path) as { requestId: string }).requestId;
  const other = { ...input, newPrompt: 'different' };
  overrides.set(path, () => json({
    session: snapshot('branch').session, run: {
      ...run, sessionId: 'branch', requestId: (payloads.get(path) as { requestId: string }).requestId,
    },
  }));
  await state().rewindToTurn(other);
  assert.notEqual((payloads.get(path) as { requestId: string }).requestId, first);
  assert.equal(state().activeSessionId, 'branch');
});

test('the stop action only names the rendered activity and does not change session after navigation', async () => {
  await state().selectSession('A');
  const source = sources.at(-1)!;
  const previous = { kind: 'compaction' as const, compactionId: 'compact-before-run' };
  source.record(1, { type: 'run.status', status: 'running' });
  const active = state().activity;
  assert.equal(active.kind, 'run');
  const path = 'POST /api/sessions/A/cancel';
  const release = hold(path);
  const pending = state().stopActive('A', previous);
  assert.deepEqual(payloads.get(path), { target: previous });
  await state().selectSession('B');
  requests.length = 0;
  release(json({ ok: true }));
  await pending;
  await state().stopActive('A', active);
  await state().stopActive('B', { kind: 'idle' });
  assert.deepEqual(requests, []);
});

test('approval and question actions left over from another session cannot send a POST', async () => {
  await state().selectSession('A');
  const source = sources.at(-1)!;
  source.record(1, { type: 'run.status', status: 'running' });
  source.record(2, { type: 'approval.requested', approvalId: 'old', toolCallId: 'one', toolName: 'write_file' });
  await state().selectSession('B');
  await assert.rejects(state().decideApproval('old', 'approve'), /当前会话/);
  await assert.rejects(state().answerQuestion('old', { action: 'dismiss' }), /当前会话/);
  assert.equal(requests.filter(request => request.startsWith('POST ')).length, 0);
});
