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
async function run(t, steps, lines = 470) {
  const root = mkdtempSync(join(tmpdir(), 'helm-anomalies-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'private');
  const plan = { ...corePlan(), id: 'repetition', allowed: ['read_file','write_file'],
    files: { 'a.md': 'A页真实条目。'.repeat(lines), 'b.md': 'B页真实条目。'.repeat(lines) },
    markers: ['a.md', 'b.md'], steps: 12, maxRequests: 22, calibrateInputTokens: false,
    stages: [{ text: '核对两个文件并汇报。', writes: [] }] };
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

test('plain rechecks before a later cut and a serial rejection with changed arguments have no batch warning', async t => {
  const b = await run(t, [two, two, deny, [['write_file', { path: 'a.md', content: 'corrected' }]]], 190);
  const a = diagnose(b);
  assert.equal(a.repeats.length, 2);
  assert.deepEqual(a.rereads, []);
  assert.deepEqual(a.blockedWrites, []);
});

test('identical write rejections need two complete linked outcomes, and direct delivery is a separate check', async t => {
  const b = await run(t, [deny, deny]);
  const a = diagnose(b);
  assert.equal(a.blockedWrites.length, 1);
  const [p] = a.blockedWrites;
  assert.deepEqual([p.before.q,p.after.q,p.before.kind,p.after.kind], [1,2,'prepare','prepare']);
  assert.deepEqual(p.direct.map(t => t.q), [2]);
  assert.deepEqual(diagnose(b, p.after.receipt - 1).blockedWrites, []);
  assert.equal(a.anomalies.find(x => x.code === 'same_write_blocked_twice').seq, p.after.receipt);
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
  const sameTurn = diagnose(await run(t, [[...deny, ...deny]]));
  assert.deepEqual(sameTurn.blockedWrites, []);
});
