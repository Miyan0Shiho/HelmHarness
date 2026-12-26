import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { corePlan } from './review-plans.mjs';
import { runStudy } from './review-session.mjs';
import { offlineGate } from './review-offline.mjs';
import { diagnose } from '../trace/diagnose.mjs';

const two = [['read_file', { path: 'a.md' }], ['read_file', { path: 'b.md' }]];
const deny = [['write_file', { path: 'a.md', content: 'wrong' }]];
async function run(t, steps, lines = 470, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'helm-anomalies-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'private');
  const plan = { ...corePlan(), id: 'repetition', allowed: ['read_file','write_file'],
    files: { 'a.md': 'A页真实条目。'.repeat(lines), 'b.md': 'B页真实条目。'.repeat(lines) },
    markers: ['a.md', 'b.md'], steps: 12, maxRequests: 22, calibrateInputTokens: false,
    stages: [{ text: '核对两个文件并汇报。', writes: [] }], ...overrides };
  const result = await runStudy(plan, dir, offlineGate(plan, [[...steps, 'done']]));
  assert.equal(result.stopped, null);
  return JSON.parse(readFileSync(join(dir, 'trace.json'), 'utf8'));
}

test('a cut followed by the same two whole-file versions is visible only after the second reread', async t => {
  const b = await run(t, [two, two]);
  const a = diagnose(b);
  assert.equal(a.rereads.length, 1);
  const [r] = a.rereads;
  assert.deepEqual([r.before, r.summaries, r.after, r.boundary], [1, [2], 3, 'forwarded']);
  assert.equal(r.bytes, 2 * Buffer.byteLength('A页真实条目。'.repeat(470)));
  assert.deepEqual(r.items.map(x => x.path[0]), ['a.md', 'b.md']);
  const code = 'batch_reread_after_cut';
  assert.equal(a.anomalies.find(x => x.code === code).seq, r.trigger);
  const early = diagnose(b, r.trigger - 1);
  assert.ok(!early.anomalies.some(x => x.code === code));
  assert.equal(early.rereads[0].items.length, 1);
  assert.equal(diagnose(b, r.wire).rereads.length, 0);
  for (const item of r.items) assert.ok(item.prior < item.render && item.render < r.terminal
    && r.terminal < r.wire && r.wire < item.again);
  const incomplete = structuredClone(b);
  const render = incomplete.events.find(e => e.traceSeq === r.items[0].render);
  render.fields.sources.find(s => s.historyIndex === r.items[0].history).content.version = 'changed';
  assert.equal(diagnose(incomplete).rereads[0].items.length, 1);
  const partial = structuredClone(b);
  const again = a.actions.find(i => i.observedAt === r.items[0].again);
  partial.events.find(e => e.traceSeq === again.returned).fields.read.exactUtf8 = false;
  assert.equal(diagnose(partial).rereads[0].items.length, 1);
  const changed = structuredClone(b);
  const returned = a.actions.find(i => i.observedAt === r.items[0].again).returned;
  const receipt = changed.events.find(e => e.traceSeq === returned);
  receipt.fields.read.fileVersion = 'other';
  assert.equal(diagnose(changed).rereads[0].items.length, 1);
});

test('two later batches of identical reads require a complete equal-version readback and settled cost boundaries', async t => {
  const file = 'result.csv';
  const write = [['write_file', { path: file, content: 'n\n874\n' }]];
  const check = [['read_file', { path: file }]];
  const config = { outputs: [file], stages: [{ text: '核验并再查原件。', writes: [file] }] };
  const b = await run(t, [two,write,check,two,two,two], 12, config);
  const report = diagnose(b);
  assert.equal(report.revisits.length,1);
  const [r] = report.revisits;
  assert.deepEqual([r.writeQ,r.checkedQ,r.lastQ,r.reads,r.repeats,r.summaries],[2,3,6,6,6,0]);
  assert.deepEqual(r.counts,[{ source: 'replay', calls: 3, tokens:180 }]);
  assert.equal(r.writes[0].change,report.actions[2].changes[0].seq);
  assert.equal(r.writes[0].read,report.actions[3].observedAt);
  assert.equal(r.trigger,r.groups[2].end);
  assert.equal(report.anomalies.find(v => v.code === 'reads_after_verified_write').seq,r.trigger);
  assert.deepEqual(diagnose(b,r.trigger-1).revisits,[]);
  const at = diagnose(b,r.trigger).revisits[0];
  assert.equal(at.lastQ,5);
  assert.equal(at.repeats,4);
  assert.equal(at.counts[0].tokens,120);
  assert.equal(at.groups.flatMap(g => g.items).every(i => i.read <= r.trigger),true);
  const missing = structuredClone(b);
  missing.events = missing.events.filter(e => e.traceSeq !== r.writes[0].change);
  assert.deepEqual(diagnose(missing).revisits,[]);
  const first = report.actions[3];
  for (const change of [{ returnedChars:1 }, { fileVersion:'other' }, { exactUtf8:false }, { start:1 }]) {
    const altered = structuredClone(b);
    const row = altered.events.find(e => e.traceSeq === first.returned);
    Object.assign(row.fields.read,change);
    assert.deepEqual(diagnose(altered).revisits,[]);
  }
  const noReadback = await run(t,[two,write,two,two,two],12,config);
  assert.deepEqual(diagnose(noReadback).revisits,[]);
  const interrupted = await run(t,[two,write,check,two,deny,two],12,config);
  assert.deepEqual(diagnose(interrupted).revisits,[]);
});

test('an opted-in automatic cut can carry the entire last read batch once without new executions', async t => {
  const b = await run(t, [two, two, deny, deny], 310, { preserveRecentReads: true });
  const a = diagnose(b);
  const lifted = a.budgets.filter(x => x.recentReads?.state === 'carried');
  assert.equal(lifted.length, 1);
  const step = lifted[0], hints = step.recentReads;
  assert.ok(hints.allowance + hints.tokens <= hints.room);
  assert.equal(step.headroom, hints.room - hints.tokens);
  const q = a.requests[step.q - 1];
  const copies = q.inputs.filter(m => m.recentRead);
  assert.deepEqual(copies.map(i => i.role), ['assistant','tool','tool']);
  assert.deepEqual(copies.slice(1).map(i => i.source), a.actions.slice(2,4).map(i => i.observedAt));
  assert.equal(a.actions.filter(i => i.tool === 'read_file').length, 4);
  assert.ok(a.actions.slice(2,4).every(i => i.nextReceiptQ === q.q));
  assert.equal(a.continued[0].state, 'matched');
  assert.ok(!a.requests.slice(step.q).flatMap(q => q.inputs).some(i => i.recentRead));
  const mismatch = structuredClone(b);
  mismatch.events.find(e => e.traceSeq === step.seq).fields.recentReads.start++;
  assert.ok(!diagnose(mismatch).requests[step.q - 1].inputs.some(i => i.recentRead));
  const noRoom = diagnose(await run(t, [two, two], 470, { preserveRecentReads: true }));
  assert.equal(noRoom.rereads.length, 1);
  assert.ok(noRoom.budgets.some(x => x.recentReads?.state === 'no_room'));
  assert.ok(!noRoom.requests.flatMap(q => q.inputs).some(i => i.recentRead));
});

test('plain rechecks before a later cut and a serial rejection with changed arguments have no batch warning', async t => {
  const b = await run(t, [two, two, deny, [['write_file', { path: 'a.md', content: 'corrected' }]]], 190);
  const a = diagnose(b);
  assert.equal(a.repeats.length, 2);
  assert.deepEqual(a.rereads, []);
  assert.deepEqual(a.blockedWrites, []);
});

test('identical calls of an unavailable tool fail validation before hooks or preparation', async t => {
  const b = await run(t,[deny,deny]);
  const a = diagnose(b);
  assert.equal(a.blockedWrites.length,1);
  const [pair] = a.blockedWrites;
  assert.deepEqual([pair.before.kind,pair.after.kind],['validate','validate']);
  assert.ok(a.actions.every(x => x.entered == null && x.error === true && x.disk === 'no_invocation'));
  assert.ok(a.actions.every(x => !x.decisions.some(d => d.stage === 'pre_hook' || d.stage === 'prepare')));
  assert.deepEqual(pair.direct.map(x => x.q),[2]);
  assert.deepEqual(diagnose(b,pair.after.receipt).blockedWrites,[]);
  assert.ok(pair.trigger > pair.after.receipt);
  assert.equal(diagnose(b, pair.trigger).blockedWrites.length, 1);
  const missing = structuredClone(b);
  missing.events = missing.events.filter(e => e.traceSeq !== pair.before.decision);
  assert.deepEqual(diagnose(missing).blockedWrites,[]);
  const conflict = structuredClone(b);
  conflict.events.find(e => e.traceSeq === pair.after.decision).fields.outcome = 'unknown';
  assert.deepEqual(diagnose(conflict).blockedWrites,[]);
});

test('identical write rejections need two complete linked outcomes, and direct delivery is a separate check', async t => {
  // The tool is offered for a different path. Both a.md writes reach preparation.
  const config = { outputs:['report.md'], stages:[{text:'只允许写报告。',writes:['report.md']}] };
  const b = await run(t, [deny, deny],470,config);
  const a = diagnose(b);
  assert.equal(a.blockedWrites.length, 1);
  const [p] = a.blockedWrites;
  assert.deepEqual([p.before.q,p.after.q,p.before.kind,p.after.kind], [1,2,'prepare','prepare']);
  assert.deepEqual(p.direct.map(t => t.q), [2]);
  assert.deepEqual(diagnose(b, p.after.receipt - 1).blockedWrites, []);
  const flag = a.anomalies.find(x => x.code === 'same_write_blocked_twice');
  assert.equal(flag.seq, p.trigger);
  assert.equal(p.trigger, a.actions[1].decisions.find(d => d.stage === 'delivery').seq);
  assert.ok(flag.evidence.includes(p.after.receipt) && flag.seq > p.after.receipt);
  assert.deepEqual(diagnose(b, p.trigger - 1).blockedWrites, []);
  assert.deepEqual(diagnose(b, p.trigger).blockedWrites, [p]);
  const collision = structuredClone(b);
  const end = collision.events.find(e => e.traceSeq === p.trigger);
  collision.events.push({ ...end, traceSeq: b.manifest.through + 1 });
  collision.manifest.through++;
  assert.deepEqual(diagnose(collision).blockedWrites, []);
  const damaged = structuredClone(b);
  const wire = damaged.events.find(e => e.traceSeq === p.direct[0].wire);
  wire.fields.messages.find(m => m.role === 'tool').content.version = 'other';
  assert.deepEqual(diagnose(damaged).blockedWrites[0].direct, []);
  const unknown = structuredClone(b);
  unknown.events.find(e => e.traceSeq === p.before.decision).fields.outcome = 'unknown';
  assert.deepEqual(diagnose(unknown).blockedWrites, []);
  const hooked = structuredClone(b);
  hooked.events.find(e => e.traceSeq === a.actions[1].decisions.find(i => i.stage === 'pre_hook').seq).fields.changed = true;
  assert.deepEqual(diagnose(hooked).blockedWrites, []);
  const sameTurn = diagnose(await run(t, [[...deny, ...deny]],470,config));
  assert.deepEqual(sameTurn.blockedWrites, []);
});

test('only counts actual same-version read groups, carries a measured guide, then stops at a marked handoff', async t => {
  const b = await run(t, Array(6).fill(two), 12);
  const a = diagnose(b);
  assert.equal(a.actions.length, 12);
  assert.equal(a.runs[0].reason, 'read_stalled');
  assert.equal(a.runs[0].outcome, 'failed');
  assert.equal(a.runs[0].error, 'TOOL_LOOP_LIMIT');
  assert.deepEqual(a.budgets.map(x => x.readProgress?.action),
    [undefined,'observe','observe','guide','guide','guide','handoff']);
  assert.deepEqual(a.budgets[3].readProgress.pairs, [[8,5,5],[9,6,6]]);
  const q = a.requests[3];
  assert.equal(q.inputs.at(-1).kind, 'read_progress_guide');
  assert.equal(q.inputs.at(-1).source, a.budgets[3].seq);
  assert.equal(q.inputs.filter(i => i.kind === 'journal_position').length, 10);
  assert.equal(a.budgets[3].readProgress.tokens, a.budgets[3].tail);
  assert.equal(a.requests.at(-1).guidance.available, 0);
  assert.equal(a.budgets.at(-1).reportOnly, true);
  const tampered = structuredClone(b);
  tampered.events.find(e => e.traceSeq === a.budgets[3].seq).fields.readProgress.guide = 'unverified';
  assert.equal(diagnose(tampered).requests[3].inputs.at(-1).kind, 'unknown');
  const aligned = diagnose(await run(t, Array(6).fill(two), 12, { readLoopPolicy: 'off' }));
  assert.equal(aligned.runs[0].outcome, 'completed');
  assert.equal(aligned.budgets.some(x => x.readProgress), false);
});

test('repeated reads swallowed by compaction are distinguished from evidence available to the answer', async t => {
  const a = diagnose(await run(t, Array(3).fill(two)));
  const next = a.budgets.filter(b => b.readProgress);
  assert.ok(next.length >= 3);
  assert.ok(next.every(b => b.readProgress.hidden === 2 && b.action === 'fits'));
  assert.ok(next.at(-1).readProgress.pairs.every(p => p[2] === null));
  assert.equal(next.at(-1).readProgress.action, 'guide');
  assert.equal(a.requests.at(-1).inputs.at(-1).kind, 'read_progress_guide');
});
