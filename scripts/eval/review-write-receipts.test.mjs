import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { corePlan } from './review-plans.mjs';
import { offlineGate } from './review-offline.mjs';
import { runStudy } from './review-session.mjs';
import { diagnose } from '../trace/diagnose.mjs';

async function exercise(t, policy, closing) {
  const root = mkdtempSync(join(tmpdir(), 'hh-verified-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const folder = join(root,'trace');
  const output = 'observed.md';
  const plan = { ...corePlan(), id:'hidden-receipt', captureToolIds:true, adviceFromPhase:1,
    fieldStudy:true, files:{ 'input.md':'本地测试隔离材料'.repeat(1000) },
    markers:[], steps:8, maxRequests:14, inputBudget:4096,
    outputs:[output], allowed:['read_file','write_file'],
    stages:[{ text:'Save and verify the output. Check the input.', writes:[output],
      ...(closing ? { reportAtStep:4 } : {}) }], writeReceiptPolicy:policy, remindAfterTools:true };
  const response = await runStudy(plan, folder, offlineGate(plan, [[
    [['write_file',{ path:output, content:'recorded result\n' }]],
    [['read_file',{ path:'input.md' }]],
    [['read_file',{ path:output }]],
    'A response.',
  ]]));
  const data = JSON.parse(readFileSync(join(folder,'trace.json'),'utf8'));
  const report = diagnose(data);
  assert.equal(response.stopped,null);
  assert.equal(response.approvals.length,1);
  assert.equal(response.phases[0].files[output],'recorded result\n');
  assert.equal(response.phases[0].status,closing ? 'failed' : 'completed');
  assert.equal(report.actions.filter(a => a.tool === 'write_file').length,1);
  assert.ok(response.calls > 4);
  const final = JSON.parse(readFileSync(join(folder,'local-only','input-' + response.calls + '.json'),'utf8')).body;
  return { report, data, final };
}

for (const [policy,closing,included] of [['off',true,false], ['handoff',false,false],
  ['handoff',true,true], ['auto',false,true]]) {
  test('session receipt crosses a checkpoint with ' + policy + ', closing=' + closing, async t => {
    const { report,data,final } = await exercise(t,policy,closing);
    const budget = report.budgets.at(-1);
    const guide = final.messages.find(m => m.role === 'system' && m.content.includes('Action history for this'));
    assert.equal(!!guide,included);
    assert.equal(!!budget.writeReceipts,included);
    assert.equal(!!final.tools,!closing);
    assert.equal(report.requests.at(-1).inputs.some(m => m.kind === 'write_receipt_guide'),included);
    if (!included) return;
    const entry = budget.writeReceipts;
    assert.deepEqual(entry.pairs,[[6,2]]);
    assert.ok(entry.pairs[0][1] < budget.history[0] && entry.pairs[0][0] >= budget.history[0]);
    assert.ok(entry.tokens > 0 && budget.tail >= entry.tokens);
    assert.equal(entry.state,'included');
    assert.match(guide.content,/\["observed\.md"\]/);
    assert.doesNotMatch(guide.content,/recorded result|input\.md/);
    assert.doesNotMatch(JSON.stringify(entry),/observed\.md|recorded result/);
    assert.equal(final.messages.filter(m => m.role === 'tool' && m.content.includes('recorded result')).length,1);
    assert.equal(final.messages.some(m => m.tool_calls?.some(c => c.function.name === 'write_file')),false);
    if (closing) assert.match(final.messages.at(-1).content,/Tools are closed/);
    const e = data.events.findLast(e => e.kind === 'context.budget' && e.fields.writeReceipts);
    e.fields.writeReceipts.guide = 'altered';
    assert.equal(diagnose(data).requests.at(-1).inputs.some(i => i.kind === 'write_receipt_guide'),false);
  });
}
