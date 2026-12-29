// Internal to upgrade.mjs. Each invocation owns a single service lifetime.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { blockNetwork } from './upgrade.mjs';

const [phase, root] = process.argv.slice(2);
const report = { phase, externalAttempts: 0, unexpectedCalls: 0, providerCalls: 0, duplicates: 0 };
blockNetwork(report);
const scratch = realpathSync(process.cwd());
assert.match(basename(scratch), /^helmharness-upgrade-[a-z0-9_-]+$/i);
assert.equal(dirname(realpathSync(tmpdir())), scratch);
assert.equal(process.env.HOME, join(scratch, 'home'));
const workspace = join(scratch, 'workspace'), dataDir = join(scratch, 'state');
const app = join(root, 'apps', 'server');
const load = name => import(pathToFileURL(join(app, 'src', name)).href);
const { openHarnessStore, HARNESS_DATABASE_FILE } = await load('storage/index.ts');
const { createHarnessService } = await load('service.ts');
const { SettingsStore } = await load('settings.ts');
const Sqlite = createRequire(join(app, 'package.json'))('better-sqlite3');

const save = (name, value) => writeFileSync(name + '.json', JSON.stringify(value), { flag: 'wx' });
const read = name => JSON.parse(readFileSync(name + '.json', 'utf8'));
const file = name => join(workspace, name);
const original = '原件第 4 版\n', revision = '修订第 1 版\n', correction = '保留原件第四版的说明。';
const output = file('document.txt');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function fingerprint(value) {
  return hash(JSON.stringify(value, (_key, data) => data && typeof data === 'object' && !Array.isArray(data)
    ? Object.fromEntries(Object.keys(data).sort().map(key => [key, data[key]])) : data));
}

const steps = [];
const provider = {
  id: 'offline-upgrade',
  stream(request, { signal }) {
    report.providerCalls++;
    const step = steps.shift();
    if (!step) {
      report.unexpectedCalls++;
      throw new Error('Unexpected model request.');
    }
    return step(request, signal);
  },
};
function answer(content, toolCalls = []) {
  return async function* () {
    if (content) yield { type: 'content', delta: content };
    const finishReason = toolCalls.length ? 'tool_calls' : 'stop';
    yield { type: 'turn', usage: null, message: { role: 'assistant', content, reasoning: '', toolCalls, finishReason } };
  };
}
function propose(id, name, input) {
  return answer('', [{ id, name, argumentsJson: JSON.stringify(input) }]);
}

const db = await openHarnessStore({ dataDir });
const service = createHarnessService({
  store: db.store, dataDir, defaultWorkspace: workspace, providerFactory: () => provider,
  settings: new SettingsStore({ dataDir, environment: {
    HELMHARNESS_BASE_URL: 'https://upgrade.invalid/v1', HELMHARNESS_API_KEY: 'offline-fixture',
  } }),
  memory: { environment: {}, initialConfig: { enabled: false }, modelFactory: () => null },
  instructions: { userInstructionFiles: [], userSkillDirectories: [] },
  runtimeConfig: { maxProviderRetries: 0 }, toolAllowlist: ['read_file', 'write_file'],
});
const get = sessionId => service.getSession({ sessionId });
const goal = sessionId => service.getGoal({ sessionId });
const create = async title => (await service.createSession({ title })).sessionId;
const events = sessionId => service.events({ sessionId });
const stages = id => service.checkpoints.listCheckpoints(id, workspace);
async function until(id, ready) {
  const deadline = Date.now() + 45_000;
  do {
    const view = await get(id);
    if (await ready(view)) return view;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error('Service did not settle.');
}
const idle = id => until(id, view => view.activity.kind === 'idle');
const approval = async id => (await until(id, view => view.approvals.length === 1)).approvals[0];

async function submit(sessionId, requestId, text) {
  const input = { sessionId, requestId, text };
  const result = await service.submit(input);
  assert.equal(result.duplicate, false);
  return { input, runId: result.run.runId };
}
async function terminal(item, expected = 'completed') {
  const view = await idle(item.input.sessionId);
  const run = await db.store.getRun(item.runId);
  assert.equal(run.status, expected);
  return view;
}
async function replay(items) {
  for (const { input, runId } of items) {
    const before = await db.store.getRun(runId);
    const retried = await service.submit(input);
    assert.equal(retried.duplicate, true);
    assert.deepEqual(retried.run, before);
    report.duplicates++;
  }
}

// Cross-check the public projection against the original on-disk ledger.
function rows(sql, ...args) {
  const handle = new Sqlite(join(dataDir, HARNESS_DATABASE_FILE), { readonly: true, fileMustExist: true });
  try { return handle.prepare(sql).all(...args); }
  finally { handle.close(); }
}
const runs = () => rows('SELECT session_id, run_id, request_id, status, error_json, finish_reason FROM runs ORDER BY run_id');
const approvals = () => rows('SELECT approval_id, run_id, session_id, decision FROM approvals ORDER BY approval_id');
function checkFiles() {
  for (const name of ['denied.txt', 'unanswered.txt']) assert.equal(existsSync(file(name)), false);
}
function integrity() {
  const schemas = {};
  for (const name of readdirSync(dataDir).filter(name => name.endsWith('.sqlite'))) {
    const handle = new Sqlite(join(dataDir, name), { readonly: true, fileMustExist: true });
    try {
      assert.equal(handle.pragma('quick_check', { simple: true }), 'ok');
      assert.deepEqual(handle.pragma('foreign_key_check'), []);
      schemas[name] = handle.pragma('user_version', { simple: true });
    } finally { handle.close(); }
  }
  assert.ok(HARNESS_DATABASE_FILE in schemas && 'goals.sqlite' in schemas && 'checkpoints.sqlite' in schemas);
  return schemas;
}
async function snapshot(ids) {
  const state = {};
  let messages = 0, records = 0;
  for (const [name, id] of Object.entries(ids)) {
    const view = await get(id), journal = await events(id);
    const owners = rows('SELECT e.run_id FROM messages m LEFT JOIN events e ON e.event_id=m.event_id '
      + 'AND e.session_id=m.session_id WHERE m.session_id=? ORDER BY m.position', id).map(row => row.run_id);
    assert.equal(view.activity.kind, 'idle');
    assert.equal(view.approvals.length, 0);
    assert.equal(journal.length, view.lastSeq);
    assert.equal(owners.length, view.messages.length);
    if (phase === 'upgrade' || phase === 'reopen') assert.deepEqual(view.messageRunIds, owners);
    state[name] = fingerprint({ id, owners, journal, title: view.session.title, messages: view.messages,
      checkpoint: view.checkpoint, lineage: (await service.getWorkflow({ sessionId: id })).lineage });
    messages += view.messages.length;
    records += journal.length;
  }
  report.history = { sessions: Object.keys(ids).length, messages, events: records, fingerprint: fingerprint(state) };
  return state;
}
async function checkGoals(ids) {
  const saved = {};
  for (const [name, status, used, limit] of [
    ['paused', 'paused', 1, 3], ['cancelled', 'cancelled', 0, 2], ['dormant', 'active', 0, 4],
  ]) {
    const view = await goal(ids[name]);
    assert.equal(view.driver.armed, false);
    assert.equal(view.driver.pendingRunId, null);
    const g = view.goal;
    assert.deepEqual([g.status, g.roundsUsed, g.maxRounds], [status, used, limit]);
    saved[name] = [g.goalId, g.revision, g.objective, g.sourceRequest, g.progress, g.blockers, g.evidence];
  }
  return saved;
}

// The old driver admitted a run before debiting its goal. Abort just that SQLite
// update, retaining the real accepted run and its original automation metadata.
async function seedUnrecordedRound(sessionId) {
  const created = await service.createGoal({ sessionId, objective: '仅执行一轮', maxRounds: 1 });
  const ref = { sessionId, goalId: created.goal.goalId };
  await service.controlGoal({ ...ref, action: 'pause' }); // Exercise a non-initial dispatch epoch.
  const ledger = new Sqlite(join(dataDir, 'goals.sqlite'), { fileMustExist: true });
  try {
    assert.equal(ledger.pragma('user_version', { simple: true }), 2);
    ledger.exec("CREATE TRIGGER reject_debit BEFORE UPDATE OF rounds_used ON goals "
      + "WHEN NEW.rounds_used > OLD.rounds_used BEGIN SELECT RAISE(ABORT, 'fixture debit failure'); END");
    steps.push(answer('首轮已执行。'));
    const expectedRevision = (await goal(sessionId)).goal.revision;
    await service.controlGoal({ ...ref, action: 'resume', expectedRevision });
    await until(sessionId, async view => view.activity.kind === 'idle' &&
      (await goal(sessionId)).driver.lastAction === 'failed');
    const admitted = runs().filter(row => row.session_id === sessionId);
    assert.equal(admitted.length, 1);
    assert.equal(admitted[0].status, 'completed');
    const { goal: missingDebit } = await goal(sessionId);
    assert.deepEqual([missingDebit.status, missingDebit.roundsUsed], ['active', 0]);
    return missingDebit.revision;
  } finally {
    try { ledger.exec('DROP TRIGGER IF EXISTS reject_debit'); }
    finally { ledger.close(); }
  }
}

async function checkReconciledRound(before) {
  const sessionId = before.ids.unrecorded;
  const { goal: recovered, driver } = await goal(sessionId);
  assert.deepEqual([recovered.status, recovered.roundsUsed, recovered.maxRounds, driver.armed], ['blocked', 1, 1, false]);
  const control = { sessionId, goalId: recovered.goalId, action: 'resume' };
  await assert.rejects(service.controlGoal({ ...control, expectedRevision: before.oldRevision }),
    { code: 'GOAL_REVISION_CONFLICT' });
  const result = await service.controlGoal({ ...control, expectedRevision: recovered.revision });
  assert.deepEqual(result.goal, recovered);
  assert.equal(result.driver.lastAction, 'budget-exhausted');
  assert.equal(result.driver.armed, false);
  assert.equal(report.providerCalls, 0);
  assert.equal(runs().filter(row => row.session_id === sessionId).length, 1);
  report.reconciled = { debited: recovered.roundsUsed, maxRounds: recovered.maxRounds, armed: result.driver.armed };
}

async function seed() {
  writeFileSync(output, original, { flag: 'wx' });
  const sessionId = await create('Source conversation');
  const ids = { parent: sessionId }, requests = [];
  // The first proposal was overtaken by a correction. Only the next read should succeed.
  const gate = Promise.withResolvers();
  steps.push(async function* () {
    await gate.promise;
    yield* propose('superseded', 'read_file', { path: 'document.txt' })();
  }, propose('read', 'read_file', { path: 'document.txt' }), answer('已核对。'));
  const first = await submit(sessionId, 'first', '读取原件。');
  requests.push(first);
  await until(sessionId, () => report.providerCalls === 1);
  try {
    const queued = await service.steer({ sessionId, runId: first.runId, requestId: 'clarify', text: correction });
    assert.equal(queued.duplicate, false);
  } finally { gate.resolve(); }
  const view = await terminal(first);
  assert.equal(view.messages.filter(m => m.role === 'user' && m.content === correction).length, 1);
  assert.ok(view.messages.some(m => m.role === 'tool' && m.toolCallId === 'superseded' && m.isError));
  assert.ok(view.messages.some(m => m.role === 'tool' && m.toolCallId === 'read' && !m.isError && m.content.includes(original.trim())));

  for (const [decision, path] of [['approve', 'document.txt'], ['deny', 'denied.txt']]) {
    steps.push(propose(decision, 'write_file', { path, content: revision }), answer('已收到工具结果。'));
    const item = await submit(sessionId, decision, '提议修订。');
    requests.push(item);
    const ask = await approval(sessionId);
    assert.equal(ask.runId, item.runId);
    assert.equal(readFileSync(output, 'utf8'), decision === 'approve' ? original : revision);
    await service.approve({ approvalId: ask.approvalId, decision });
    const done = await terminal(item);
    const receipt = done.messages.filter(m => m.role === 'tool' && m.toolCallId === decision);
    assert.equal(receipt.length, 1);
    assert.equal(receipt[0].isError, decision === 'deny');
  }
  assert.deepEqual(approvals().map(a => a.decision).sort(), ['approved', 'denied']);
  assert.equal(readFileSync(output, 'utf8'), revision);
  ids.branch = (await service.forkSession({ sessionId, title: 'Snapshot' })).sessionId;
  assert.deepEqual((await get(ids.branch)).messages, (await get(sessionId)).messages);

  ids.failed = await create('Provider failure');
  steps.push(async function* () { throw new Error('Simulated transport failure.'); });
  const failure = await submit(ids.failed, 'failure', '不要盲目重试。');
  requests.push(failure);
  await terminal(failure, 'failed');

  ids.paused = await create('Paused');
  steps.push(async function* (_, signal) {
    yield { type: 'content', delta: '已开始' };
    await delay(90_000, undefined, { signal });
  });
  await service.createGoal({ sessionId: ids.paused, objective: '保存进展', maxRounds: 3, arm: true });
  await until(ids.paused, async s => s.activity.kind === 'run' && steps.length === 0 && (await goal(ids.paused)).goal.roundsUsed === 1);
  await service.cancel({ sessionId: ids.paused });
  await idle(ids.paused);
  ids.cancelled = await create('Cancelled');
  const cancelled = await service.createGoal({ sessionId: ids.cancelled, objective: '不再执行', maxRounds: 2 });
  await service.controlGoal({ sessionId: ids.cancelled, goalId: cancelled.goal.goalId, action: 'cancel' });
  ids.dormant = await create('Dormant');
  await service.createGoal({ sessionId: ids.dormant, objective: '等待确认', maxRounds: 4 });
  ids.unrecorded = await create('Unrecorded debit');
  const oldRevision = await seedUnrecordedRound(ids.unrecorded);
  const checkpoints = stages(sessionId);
  assert.equal(checkpoints.length, 1);
  assert.deepEqual(checkpoints[0].files.map(f => [f.relPath, f.beforeSha256, f.afterSha256]),
    [['document.txt', hash(original), hash(revision)]]);
  save('before', { ids, requests, oldRevision, checks: await checkGoals(ids), checkpoints, approvals: approvals(),
    runs: runs(), state: await snapshot(ids) });
}

async function interrupt(before) {
  assert.deepEqual(await snapshot(before.ids), before.state);
  assert.deepEqual(await checkGoals(before.ids), before.checks);
  assert.equal(report.providerCalls, 0);
  const id = await create('Awaiting approval');
  steps.push(propose('unanswered', 'write_file', { path: 'unanswered.txt', content: '未获批准' }));
  const item = await submit(id, 'pending', '请求审批。');
  const ask = await approval(id);
  assert.equal((await db.store.getRun(item.runId)).status, 'awaiting_approval');
  save('interruption', { id, item, approvalId: ask.approvalId, prefix: await events(id) });
  checkFiles();
  save(phase, report);
  process.exit(86); // Deliberate unclean exit of this synthetic worker only.
}

async function checkInterruption(flight, before) {
  const { id, item, approvalId, prefix } = flight;
  assert.equal((await db.store.getRun(item.runId)).status, 'interrupted');
  const journal = await events(id);
  assert.deepEqual(journal.slice(0, prefix.length), prefix);
  assert.equal(journal.filter(r => r.event.type === 'run.status' && r.event.status === 'interrupted').length, 1);
  const replies = (await get(id)).messages.filter(m => m.role === 'tool' && m.toolCallId === 'unanswered');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].isError, true);
  const records = approvals();
  assert.deepEqual(records.filter(a => a.approval_id !== approvalId), before.approvals);
  assert.deepEqual(records.find(a => a.approval_id === approvalId),
    { approval_id: approvalId, run_id: item.runId, session_id: id, decision: 'cancelled' });
  await assert.rejects(service.approve({ approvalId, decision: 'approve' }), { code: 'APPROVAL_NOT_FOUND' });
  report.recovered = { events: journal.length - prefix.length, closedTools: replies.length };
}

function restore(before) {
  const sessionId = before.ids.parent;
  const [stage] = stages(sessionId);
  assert.equal(stage.checkpointId, before.checkpoints[0].checkpointId);
  assert.deepEqual(stage.files, before.checkpoints[0].files);
  const apply = (expectedFiles, force = false) => service.checkpoints.restore({
    sessionId, cwd: workspace, checkpointId: stage.checkpointId, scope: 'stage', expectedFiles, force,
  });
  writeFileSync(output, '用户新保存的内容');
  assert.throws(() => apply(stages(sessionId)[0].files), { code: 'CHECKPOINT_CONFLICT' });
  assert.throws(() => apply(stage.files, true), { code: 'CHECKPOINT_FILES_CHANGED' });
  assert.equal(readFileSync(output, 'utf8'), '用户新保存的内容');
  writeFileSync(output, revision);
  assert.deepEqual(apply(stages(sessionId)[0].files).restored, ['document.txt']);
  assert.equal(readFileSync(output, 'utf8'), original);
  report.restored = hash(original);
}

async function upgrade(before, flight) {
  const { parent, branch, failed, cancelled } = before.ids;
  assert.deepEqual(await snapshot(before.ids), before.state);
  assert.deepEqual(runs().filter(r => r.session_id !== flight.id), before.runs);
  const copy = (await service.listBranches({ sessionId: parent })).find(b => b.sessionId === branch);
  const main = await get(parent), fork = await get(branch);
  assert.equal(copy.parentSessionId, parent);
  assert.equal(copy.forkMessageCount, fork.messages.length);
  assert.deepEqual(fork.messages, main.messages);
  assert.ok(main.messageRunIds.every(Boolean) && fork.messageRunIds.every(id => id && !main.messageRunIds.includes(id)));
  assert.deepEqual(stages(branch), []);
  report.ownedMessages = main.messages.length + fork.messages.length;
  const { goal: stopped } = await goal(cancelled);
  await assert.rejects(service.controlGoal({ sessionId: cancelled, goalId: stopped.goalId,
    action: 'budget', expectedRevision: stopped.revision, maxRounds: 5 }), { code: 'GOAL_TRANSITION_INVALID' });
  await replay([...before.requests, flight.item]);
  assert.deepEqual(await snapshot(before.ids), before.state);
  assert.equal(runs().length, before.runs.length + 1);
  restore(before);
  assert.equal(report.providerCalls, 0);
  steps.push(answer('显式继续成功。'));
  const next = await submit(failed, 'new-request', '手动继续。');
  assert.equal((await terminal(next)).messages.at(-1).content, '显式继续成功。');
  assert.equal((await db.store.getRun(before.requests.at(-1).runId)).status, 'failed');
  assert.equal(report.providerCalls, 1);
  const ids = { ...before.ids, recovered: flight.id };
  save('after', { ids, next, runs: runs(), state: await snapshot(ids) });
}

async function run() {
  if (phase === 'seed') return seed();
  const before = read('before');
  if (phase === 'pending') return interrupt(before);
  const flight = read('interruption');
  await checkInterruption(flight, before);
  await checkReconciledRound(before);
  if (phase === 'upgrade') await upgrade(before, flight);
  else {
    assert.equal(phase, 'reopen');
    const after = read('after');
    await replay([after.next, before.requests.at(-1), flight.item]);
    assert.deepEqual(await snapshot(after.ids), after.state);
    assert.deepEqual(runs(), after.runs);
    assert.equal(readFileSync(output, 'utf8'), original);
    assert.ok(stages(before.ids.parent).every(stage => stage.files.every(f => !f.externallyModified)));
    assert.equal(report.providerCalls, 0);
  }
  assert.deepEqual(await checkGoals(before.ids), before.checks);
}

try {
  await run();
  assert.equal(steps.length, 0);
  checkFiles();
} catch (error) {
  // Avoid leaking local paths, assertion data or tool arguments in the parent's report.
  const line = error.stack?.match(/upgrade-worker\.mjs:(\d+)/)?.[1] ?? 'unknown';
  console.error('upgrade failure: ' + (error.name === 'AssertionError' ? 'assertion' : 'worker') + ' line ' + line);
  throw error;
} finally {
  await service.close();
  db.close();
}
report.schemas = integrity();
save(phase, report);
