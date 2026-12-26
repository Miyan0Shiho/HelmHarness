import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { offlineGate } from '../eval/review-offline.mjs';
import { reviewFrame } from '../eval/review-page.mjs';
import { corePlan } from '../eval/review-plans.mjs';
import { runStudy } from '../eval/review-session.mjs';
import { confirmedLocalStops, diagnose } from './diagnose.mjs';
import { localInputHistory } from './local-input-history.mjs';
import { localReadCounts } from './local-read-counts.mjs';
import { localReadDestinations } from './local-read-destinations.mjs';
import { wholeReadBody } from './local-read-receipt.mjs';
import { localSplits } from './local-splits.mjs';
import { sdkRecording } from './local-splits-sdk-fixture.mjs';
import { localWriteChecks } from './local-write-checks.mjs';

const embedded = runInNewContext([confirmedLocalStops, wholeReadBody, localInputHistory, localReadDestinations,
  localReadCounts, localSplits, localWriteChecks].map(f => f.toString()).join('\n') + '\nlocalWriteChecks', { TextEncoder });
const path = 'report.md', content = '正文🍃\r\nsecond\n';
const write = (body = content, target = path) => ['write_file', { path: target, content: body }];
const read = (args = {}) => ['read_file', { path, ...args }];

// Use the real approvals, journal, checkpoints, host compactor and wire
// recorder with a scripted local stream. No archived or model-generated data.
async function fixture(turns = [[write()], [read()], 'done'], options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hh-write-check-')), directory = join(root, 'study');
  const connect = Socket.prototype.connect;
  let connections = 0;
  try {
    Socket.prototype.connect = function () { connections++; throw Error('OFFLINE_ONLY'); };
    const plan = { ...corePlan(), id: 'write-check', files: {}, markers: [], captureToolIds: true,
      adviceFromPhase: 1, maxRequests: 16, steps: 12, allowed: ['read_file', 'write_file'], outputs: [path],
      stages: [{ text: 'Create and verify a report.', writes: [path] }], ...options };
    await runStudy(plan, directory, offlineGate(plan, plan.stages.length > 1 ? turns : [turns]));
    const frame = reviewFrame(directory), data = frame.data;
    const rows = data.events.filter(e => e.kind === 'provider.finished').map(e => ({
      seq: e.traceSeq, purpose: e.purpose, partial: !e.fields.validTerminal || e.fields.finish === 'length',
      saved: frame.local[e.traceSeq],
    }));
    return { data, rows };
  } finally {
    Socket.prototype.connect = connect;
    rmSync(root, { recursive: true, force: true });
    assert.equal(connections, 0);
  }
}

let base;
async function normal() {
  return structuredClone(base ??= await fixture());
}
function check({ data, rows }, through = data.manifest.through, edit) {
  const report = diagnose(data, through), events = data.events;
  edit?.(report);
  const args = [rows, report, events];
  const result = localWriteChecks(...args);
  assert.equal(JSON.stringify(embedded(...args)), JSON.stringify(result));
  assert.doesNotMatch(JSON.stringify(result), /正文|second|LOCAL_ONLY|reasoning|offline-\d|h_[a-f0-9]{32}|A full read/);
  return result;
}

test('a private receipt has distinct proposal, effect, tool, answer and reminder coordinates', async () => {
  const ctx = await normal();
  const report = diagnose(ctx.data, ctx.data.manifest.through);
  const [w, r] = report.actions, q = report.requests[2], budget = report.budgets.at(-1);
  assert.deepEqual(budget.readProgress.readbacks, [[4, 2]]);
  const actual = check(ctx);
  assert.deepEqual(actual, {
    skipped: 0, denied: 0, incomplete: false, limited: false,
    checks: [{ w: 1, r: 2, q: 1, seq: w.changes[0].seq, path, state: 'matched', write: w.observedAt, read: r.observedAt,
      answer: { q: 3, wire: q.wire, position: 6, boundary: 'forwarded', replay: true }, summary: null,
      guide: { q: 3, wire: q.wire, position: 7, boundary: 'forwarded', replay: true, seq: budget.seq } }],
  });
  assert.equal(q.inputs[actual.checks[0].answer.position - 1].source, r.observedAt);
  assert.equal(q.inputs[actual.checks[0].guide.position - 1].source, budget.seq);
});

test('a cursor never borrows an approval, a read or a private packet from its future', async () => {
  const ctx = await normal();
  const report = diagnose(ctx.data, ctx.data.manifest.through);
  const [w, r] = report.actions, q = report.requests[2];
  assert.equal(check(ctx, w.seq).checks.length, 0);
  assert.equal(check(ctx, w.seq).skipped, 1);
  assert.equal(check(ctx, w.changes[0].seq).checks[0].state, 'unverified');
  assert.equal(check(ctx, w.observedAt).checks[0].state, 'unread');
  assert.equal(check(ctx, w.observedAt).checks[0].path, null);
  for (const through of [r.observedAt, q.seq - 1, q.wire, q.tries[0].end - 1]) {
    const result = check(ctx, through), c = result.checks[0];
    assert.equal(c.state, 'matched');
    assert.equal(c.read, r.observedAt);
    assert.equal(c.guide, null);
    assert.equal(c.answer, null);
    assert.deepEqual(result, check({
      data: { ...ctx.data, events: ctx.data.events.filter(e => e.traceSeq <= through) },
      rows: ctx.rows.filter(row => row.seq <= through),
    }, through));
  }
  assert.equal(check(ctx, q.tries[0].end).checks[0].guide.q, 3);
  const stale = check(ctx, w.observedAt, v => { v.actions = report.actions; });
  assert.deepEqual(stale.checks, []);
  assert.equal(stale.incomplete, true);
});

test('the receipt may reach a summary alone while a separate reminder reaches an answer', async () => {
  const ctx = await fixture([[write('abc'.repeat(950))], [read()], 'done'], { inputBudget: 1800 });
  const c = check(ctx).checks[0];
  assert.equal(c.state, 'matched');
  assert.equal(c.answer, null);
  assert.deepEqual(c.summary, { first: 3, last: 3, boundary: 'forwarded' });
  assert.equal(c.guide?.q, 4);
  const early = check(ctx, ctx.rows[2].seq).checks[0];
  assert.deepEqual(early.summary, c.summary);
  assert.equal(early.guide, null);
  const input = ctx.rows[2].saved.inputs[0];
  const at = input.body.lastIndexOf('abc');
  assert(at >= 0);
  input.body = input.body.slice(0, at) + 'xyz' + input.body.slice(at + 3);
  assert.equal(check(ctx).checks[0].state, 'unverified');
});

test('a verified local refusal is neither a delivered hint nor a missing tool result', async () => {
  const ctx = await fixture(undefined, { maxRequests: 2 });
  const report = diagnose(ctx.data, ctx.data.manifest.through);
  assert.equal(report.requests.at(-1).origin, 'blocked');
  assert.deepEqual(report.budgets.at(-1).readProgress.readbacks, [[4, 2]]);
  const actual = check(ctx), c = actual.checks[0];
  assert.equal(c.state, 'matched');
  assert.equal(c.answer, null);
  assert.equal(c.guide, null);
  assert.equal(actual.incomplete, false);
  const returned = ctx.data.events.find(e => e.kind === 'tool.returned' && e.fields.read);
  const receipt = ctx.data.events.find(e => e.fields.type === 'tool.finished' && e.fields.tool === 'read_file');
  returned.fields.rawResult.chars++;
  receipt.fields.content.chars = returned.fields.rawResult.chars;
  assert.equal(check(ctx).checks[0].state, 'unverified');
});

test('legacy inputs without raw call IDs and readbacks can prove a delivery, never the hint', async () => {
  const ctx = await fixture(undefined, { adviceFromPhase: undefined, captureToolIds: false });
  const c = check(ctx).checks[0];
  assert.equal(c.state, 'matched');
  assert.equal(c.answer.q, 3);
  assert.equal(c.guide, null);
});

test('field order may change during preparation, but path identity must remain independently provable', async () => {
  const reordered = await fixture([[['write_file', { content, path }]], [read()], 'done']);
  const matched = check(reordered).checks[0];
  assert.equal(matched.state, 'matched');
  assert.equal(matched.guide.q, 3);
  // The runtime normalizes "./" for its advisory. The trace has different
  // executor and effect path IDs. A private pairing is insufficient on its own.
  const alias = await fixture([[write(content, './' + path)], [read()], 'done']);
  const budget = alias.data.events.findLast(e => e.kind === 'context.budget');
  assert.deepEqual(budget.fields.readProgress.readbacks, [[4, 2]]);
  const uncertain = check(alias).checks[0];
  assert.equal(uncertain.state, 'unverified');
  assert.equal(uncertain.path, null);
  assert.equal(uncertain.guide, null);
});

test('only the exact, unique readback pair and reminder in its own system position qualifies', async () => {
  for (const change of [
    (p, input) => { input.body = input.body.replace('A full read', 'A fake read'); },
    p => { p.readbacks = [[2, 4]]; },
    p => { p.readbacks = [[4, 2], [4, 2]]; },
    p => { p.readbacks = [[4, 1]]; },
    p => { p.readbacks = [[4, 2, 0]]; },
    p => { p.consecutive = 2; },
    p => { p.recentFailures = 2; },
    p => { delete p.readbacks; },
  ]) {
    const ctx = await normal();
    const budget = ctx.data.events.findLast(e => e.kind === 'context.budget');
    change(budget.fields.readProgress, ctx.rows.at(-1).saved.inputs[0]);
    const c = check(ctx).checks[0];
    assert.equal(c.guide, null);
    assert.equal(c.state, 'matched');
    assert.equal(c.answer.q, 3);
  }
});

test('parallel paths, reverse read order and forged pairings do not cross-link files', async () => {
  const other = 'backup.md';
  const ctx = await fixture([[write(), write(content, other)], [read({ path: other }), read()], 'done'],
    { outputs: [path, other], stages: [{ text: 'Check both.', writes: [path, other] }] });
  const result = check(ctx);
  assert.deepEqual(result.checks.map(c => [c.w, c.r, c.path, c.state, c.guide?.q]),
    [[1, 4, path, 'matched', 3], [2, 3, other, 'matched', 3]]);
  const p = ctx.data.events.findLast(e => e.kind === 'context.budget').fields.readProgress;
  const [a, b] = p.readbacks;
  p.readbacks = [[a[0], b[1]], [b[0], a[1]]];
  assert.deepEqual(check(ctx).checks.map(c => [c.r, c.guide]), [[4, null], [3, null]]);
});

test('a newer version prevents even identical later bytes from reviving an older write', async () => {
  const ctx = await fixture([[write()], [write('changed')], [write()], [read()], 'done']);
  assert.deepEqual(check(ctx).checks.map(c => [c.w, c.r, c.state, c.guide?.q]),
    [[1, null, 'overwritten', undefined], [2, null, 'overwritten', undefined], [3, 4, 'matched', 5]]);
  const old = await fixture([[write()], [read()], [write('updated')], 'done']);
  const [first, last] = check(old).checks;
  assert.equal(first.state, 'overwritten');
  assert.equal(first.r, 2);
  assert.equal(last.state, 'unread');
  assert.equal(last.guide, null);
});

test('a different observed version, partial read or subsequent run cannot certify a write', async () => {
  const ctx = await normal();
  const returned = ctx.data.events.find(e => e.kind === 'tool.returned' && e.fields.tool === 'read_file');
  returned.fields.read.fileVersion = 'h_' + 'f'.repeat(32);
  const c = check(ctx).checks[0];
  assert.equal(c.state, 'mismatch');
  assert.equal(c.guide, null);
  assert.equal(c.r, 2);
  const partial = await fixture([[write()], [read({ limit: 1 })], 'done']);
  assert.equal(check(partial).checks[0].state, 'unverified');
  const later = await fixture([[[write()], 'done'], [[read()], 'done']], {
    stages: [{ text: 'Create.', writes: [path] }, { text: 'Read.', writes: [] }],
  });
  assert.equal(check(later).checks[0].state, 'unread');
});

test('a partial conflicting version breaks continuity and a restore boundary is not crossed', async () => {
  const ctx = await fixture([[write()], [read({ limit: 1 })], [read()], 'done']);
  const complete = check(ctx).checks[0];
  assert.equal(complete.state, 'matched');
  assert.equal(complete.r, 3);
  const returned = ctx.data.events.find(e => e.kind === 'tool.returned' && e.fields.read);
  returned.fields.read.fileVersion = 'h_' + 'b'.repeat(32);
  assert.equal(check(ctx).checks[0].state, 'unverified');
  const restored = await normal();
  const result = check(restored, undefined, v => { v.files[0].restores = [v.requests[1].seq]; });
  assert.equal(result.checks[0].state, 'unverified');
  assert.equal(result.checks[0].guide, null);
});

test('a denied or unconfirmed operation cannot lend a path, a guide or a receipt', async () => {
  const denied = await fixture([[write()], 'done'], { deny: [path] });
  assert.deepEqual(check(denied), { checks: [], skipped: 0, denied: 1, incomplete: false, limited: false });
  for (const change of [
    ctx => { ctx.rows[0].saved.tools[0].arguments = ctx.rows[0].saved.tools[0].arguments.replace(path, 'secret.md'); },
    ctx => { ctx.rows[0].saved.tools[0].id = 'wrong-id'; },
    ctx => { ctx.rows[0].saved.tools.push(ctx.rows[0].saved.tools[0]); },
    ctx => { ctx.rows[0].partial = true; },
    ctx => { delete ctx.rows[0].saved.inputs; },
    ctx => { ctx.data.events.find(e => e.fields.type === 'approval.resolved').fields.decision = 'denied'; },
    ctx => { ctx.data.events.find(e => e.fields.stage === 'pre_hook').fields.changed = true; },
    ctx => { ctx.data.events.find(e => e.fields.stage === 'changed').fields.source = 'shadow'; },
    ctx => { ctx.data.events.find(e => e.kind === 'tool.effect' && e.fields.stage === 'before').fields.targets = []; },
  ]) {
    const ctx = await normal();
    change(ctx);
    const c = check(ctx).checks[0];
    assert.equal(c.state, 'unverified', String(change));
    assert.equal(c.path, null);
    assert.equal(c.answer, null);
    assert.equal(c.guide, null);
  }
});

test('same-length receipt substitution, missing rows or gaps do not create delivery claims', async () => {
  for (const change of [
    ctx => { ctx.rows[1].saved.tools[0].id = 'unrelated'; },
    ctx => { ctx.rows[1].saved.tools[0].arguments = ctx.rows[1].saved.tools[0].arguments.replace(path, 'secret.md'); },
    ctx => {
      const input = ctx.rows[2].saved.inputs[0], body = JSON.parse(input.body);
      const message = body.messages.findLast(m => m.role === 'tool');
      message.content = message.content.replace('second', 'broken');
      input.body = JSON.stringify(body);
    },
    ctx => { ctx.rows.splice(2); },
    ctx => { ctx.rows.splice(1, 1); },
    ctx => { ctx.data.events.find(e => e.kind === 'tool.returned' && e.fields.read).fields.read.exactUtf8 = false; },
    ctx => { ctx.data.events.find(e => e.kind === 'tool.returned' && e.fields.read).fields.rawResult.version = 'other'; },
  ]) {
    const ctx = await normal();
    change(ctx);
    const c = check(ctx).checks[0];
    assert.equal(c.state, 'unverified');
    assert.equal(c.guide, null);
    assert.equal(c.answer, null);
  }
  for (const change of [
    ctx => { ctx.rows.push(ctx.rows[1]); },
    ctx => { ctx.data.events.splice(2, 1); },
    ctx => { ctx.data.events[0].kind = 'capture.gap'; },
    ctx => { ctx.data.overview.gaps.push('dropped'); },
  ]) {
    const ctx = await normal();
    change(ctx);
    assert.deepEqual(check(ctx), { checks: [], skipped: 0, denied: 0, incomplete: true, limited: false });
  }
  const ctx = await normal();
  assert.equal(check(ctx, undefined, r => { r.captured = 131073; }).limited, true);
});

test('an SDK session recording can start after session creation and still prove a later write', async () => {
  const { frame, rows, connections } = await sdkRecording();
  assert.equal(connections, 0);
  const actual = check({ data: frame.data, rows });
  assert.equal(actual.incomplete, true);
  assert.deepEqual(actual.checks.map(c => [c.path, c.state, c.answer, c.guide]), [['report.md', 'unread', null, null]]);
});

// Memory operations have their own trace but share the database sequence.
// Exercise the actual store and reader, including a restart between writes.
let session;
async function withMemory() {
  return structuredClone(session ??= await fixture([
    [[write()], [read()], 'done'],
    [[write('updated')], [read()], 'done'],
  ], { note: 'Synthetic first note', stages: [
    { text: 'Create a report.', writes: [path], reopen: true },
    { text: 'Revise the report.', writes: [path], replacesNote: 'Synthetic second note' },
  ] }));
}

test('a complete session with memory activity keeps both writes and their distinct delivery points', async () => {
  const ctx = await withMemory(), { data } = ctx;
  const { overview, events } = data, report = diagnose(data);
  assert.deepEqual(overview.gaps, []);
  assert.equal(overview.rows, events.length);
  assert.equal(overview.eventBytes, events.reduce((n, { traceSeq, ...row }) => n + Buffer.byteLength(JSON.stringify(row)), 0));
  assert.equal(report.sessionOrder.jumps.length, 2);
  assert.equal(overview.through - overview.rows, 3);
  assert.deepEqual(report.sessionOrder.jumps.map(([a, b]) => b - a), [2, 3]);
  const actual = check(ctx);
  assert.equal(actual.incomplete, false);
  assert.deepEqual(actual.checks.map(c => [c.path, c.w, c.r, c.state, c.answer.q, c.guide.q]), [
    [path, 1, 2, 'overwritten', 3, 3], [path, 3, 4, 'matched', 6, 6],
  ]);
});

test('a limited marker position list is independent of the session event count and file version', async () => {
  const ctx = await fixture([[write('XYZ'.repeat(400))], [read()], 'done'],
    { note: 'Synthetic note', markers: ['XYZ'] });
  assert.deepEqual(ctx.data.overview.gaps, []);
  const report = diagnose(ctx.data);
  assert(report.sessionOrder.jumps.length > 0);
  assert(report.gaps.includes('position_limit'));
  assert.equal(check(ctx).checks[0].state, 'matched');
  // The same string in the stored overview is not a reader-only warning.
  ctx.data.overview.gaps.push('position_limit');
  assert.deepEqual(check(ctx).checks, []);
});

test('the global first sequence need not be one, with and without internal gaps', async () => {
  for (const ctx of [await normal(), await withMemory()]) {
    const original = check(ctx), { data, rows } = ctx;
    const shift = 1200;
    // traceSeq is attached after decoding. Only coordinates change, never
    // the encoded rows, captured request bodies or local output text.
    for (const e of data.events) e.traceSeq += shift;
    for (const row of rows) {
      row.seq += shift;
      row.saved.inputs[0].seq += shift;
    }
    data.overview.firstSeq += shift;
    data.overview.through += shift;
    data.manifest.through += shift;
    const expected = structuredClone(original);
    for (const c of expected.checks) {
      for (const key of ['seq', 'write', 'read']) c[key] += shift;
      c.answer.wire += shift;
      c.guide.wire += shift;
      c.guide.seq += shift;
    }
    assert.deepEqual(check(ctx), expected);
    delete data.overview.firstSeq;
    assert.deepEqual(check(ctx).checks, []);
  }
});

test('missing, injected, duplicated and reordered events never qualify as global sequence gaps', async () => {
  for (const edit of [
    ({ events }) => { events.splice(5, 1); },
    ({ events }) => { events.splice(1, 0, { ...events[0], traceSeq: 2, eventId: 'extra-event' }); },
    ({ events }) => { [events[4], events[5]] = [events[5], events[4]]; },
    ({ events }) => { events[1].traceSeq = events[0].traceSeq; },
    ({ events }) => { events[1].eventId = events[0].eventId; },
    ({ events }) => { events[1].traceId = 'other-trace'; },
    ({ events }) => { events[1].kind = 'capture.gap'; },
    ({ events }) => { events[1].fields.extra = 'unsourced'; },
    ({ overview }) => { overview.eventBytes++; },
    ({ overview }) => { overview.rows--; },
    ({ overview }) => { overview.firstSeq++; },
    ({ overview }) => { overview.through++; },
    ({ overview }) => { overview.dropped++; },
    ({ overview }) => { overview.removed++; },
    ({ overview }) => { overview.inherited = true; },
    ({ overview }) => { overview.runId = 'one-run-only'; },
    ({ overview }) => { overview.coverage = 'partial'; },
    ({ overview }) => { overview.gaps.push('expired'); },
    ({ overview }) => { overview.gaps.push('window'); },
    ({ manifest }) => { manifest.range = { after: 1 }; },
    ({ manifest }) => { manifest.scope = 'run'; },
  ]) {
    const ctx = await withMemory();
    edit(ctx.data);
    const rejected = check(ctx);
    assert.equal(rejected.incomplete, true, String(edit));
    assert.deepEqual(rejected.checks, [], String(edit));
  }
  // A valid report for the same number of events cannot authorize a
  // different set of sequence holes in a second, equally long list.
  const { data, rows } = await withMemory(), report = diagnose(data);
  data.events[1].traceSeq--;
  assert.deepEqual(localWriteChecks(rows, report, data.events).checks, []);
});

test('a partial cursor cannot borrow final totals, jumps or future packet contents', async () => {
  const { data, rows } = await withMemory(), full = diagnose(data);
  const through = rows[2].seq;
  const visible = data.events.filter(e => e.traceSeq <= through);
  const physical = { data: { manifest: { scope: 'session', through: through + 1 }, overview: {},
    evidence: data.evidence, events: visible }, rows: rows.slice(0, 3) };
  const expected = check(physical, through);
  assert.deepEqual(expected.checks, []);
  assert.equal(expected.incomplete, true);
  let leaks = 0;
  const forbidden = () => { leaks++; throw Error('FUTURE_ACCESS'); };
  data.overview = new Proxy({}, { get: forbidden });
  for (const e of data.events) if (e.traceSeq > through) Object.defineProperty(e, 'fields', { get: forbidden });
  for (const r of rows) if (r.seq > through) Object.defineProperty(r, 'saved', { get: forbidden });
  assert.equal(Object.hasOwn(diagnose(data, through), 'sessionOrder'), false);
  assert.deepEqual(check({ data, rows }, through), expected);
  assert.deepEqual(check({ data, rows }, through, r => { r.sessionOrder = full.sessionOrder; }), expected);
  assert.equal(leaks, 0);
});
