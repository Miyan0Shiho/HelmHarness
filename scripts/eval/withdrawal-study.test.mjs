import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { reviewFrame } from './review-page.mjs';
import { offlineGate } from './review-offline.mjs';
import { withdrawalPair, withdrawalPlans } from './withdrawal-study.mjs';

test('the ordinary recorder matches every masked SDK exchange across withdrawal and a same-directory fresh session', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'hh-note-pair-'));
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 3 }));
  const plans = withdrawalPlans('masked');
  assert.deepEqual(plans[0].stages[1], plans[1].stages[0]);
  const results = await withdrawalPair('masked', parent, plan => {
    const offline = offlineGate(plan, plan.stages.map(stage => [[['read_file', { path: stage.file }]], 'OK']));
    return {
      live: false,
      async send(...args) {
        const response = await offline.send(...args);
        const body = await response.text();
        return new Response(plan.id === 'masked-stay' && args[2].phase === 1
          ? body.replace(/LOCAL_ONLY_RESPONSE_\d+/, 'CEDAR-H7') : body, { headers: response.headers });
      },
    };
  });
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.ok(!result.stopped);
    assert.equal(result.matched.length, 4);
    assert.ok(result.matched.every(r => r.sdk < r.wire && r.wire < r.end));
    assert.deepEqual(result.phases.map(s => s.status), ['completed', 'completed']);
  }
  // The ordinary input recorder and the independent witness also compare the original tool call IDs.
  for (const { id } of plans) {
    const [first, second] = Object.values(reviewFrame(join(parent, id)).local);
    const callId = first.tools[0].id;
    assert.ok(typeof callId === 'string' && callId.length);
    assert.equal(JSON.parse(second.inputs[0].body).messages.at(-1).tool_call_id, callId);
  }
  assert.equal(results[0].shifts.length, 1);
  assert.equal(results[0].shifts[0].retained.length, 2);
  assert.equal(results[1].shifts.length, 0);
  const [old, fresh] = plans.map(p => Object.values(reviewFrame(join(parent, p.id)).local)
    .map(out => JSON.parse(out.inputs[0].body).messages));
  assert.ok(old[0][0].content.includes('CEDAR-H7'));
  assert.equal(old[2][0].content, fresh[0][0].content);
  assert.ok(fresh[0][0].content.includes('OAK-P8') && fresh[0][0].content.includes('GRID-Z4'));
  assert.ok(!fresh[0][0].content.includes('CEDAR-H7'));
  assert.equal(old[2].filter(m => m.reasoning_content?.includes('CEDAR-H7')).length, 2);
  assert.ok(!JSON.stringify(fresh.slice(0, 3)).includes('CEDAR-H7'));
  assert.equal(fresh[3].at(-1).role, 'tool');
  assert.ok(fresh[3].at(-1).content.includes('CEDAR-H7'));
});
