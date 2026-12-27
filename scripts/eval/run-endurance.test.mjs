import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enduranceObservation, verifyInventoryInput } from './run-endurance.mjs';

const delivery = {stage:'delivery',seq:24};
const actual = {tool:'read_file',entered:7,returned:12,observedAt:20,elapsedMs:8,
  decisions:[{stage:'permission',seq:5},delivery],returnCaptureMs:31,postProcessMs:33,
  readyToJournalMs:5,returnToJournalMs:38};
const wait = {code:'longer_wait_than_execution',seq:24,evidence:[7,12,20]};

test('delivery-based warnings attach the correct tool timing, even with interleaved activity', () => {
  const other = { ...actual, tool:'other', returned:24, decisions:[] };
  const link = enduranceObservation([other,actual],wait);
  const { decisions,...fields } = actual;
  assert.deepEqual(link,{...fields,code:wait.code,seq:wait.seq});
  assert.equal(enduranceObservation([actual],{ code:'changed_before_throw',seq:12 }).tool,'read_file');
  assert.equal(enduranceObservation([{...actual,returnCaptureMs:null}],wait).returnCaptureMs,null);
});

test('inconsistent, missing or ambiguous warning coordinates never guess an action', () => {
  const cases = [
    [[],wait], [[actual,actual],wait], [[{ ...actual, decisions:[delivery,delivery] }],wait],
    [[actual],{ ...wait, seq:12 }], [[actual],{ ...wait, evidence:[7,13,20] }],
    [[actual],{ ...wait, evidence:undefined }], [[actual],{ ...wait, evidence:[7,12,20,24] }],
    [[{ ...actual, observedAt:25 }],{ ...wait, evidence:[7,12,25] }],
    [[{ ...actual, decisions:[{...delivery,stage:'other'}] }],wait],
    [[actual,actual],{code:'other',seq:12}],
  ];
  for (const [rows,n] of cases) {
    const value = enduranceObservation(rows,n);
    assert.deepEqual(JSON.parse(JSON.stringify(value)),{ code:n.code,seq:n.seq });
  }
});

test('checked readback notices are separate from the unmodified inventory journal', () => {
  const inputs = Array.from({length:48},(_,i)=>({position:i,source:i+100,history:i-1,
    kind:i?'journal_position':'instruction_render'}));
  const q = {q:24,seq:203,step:23,run:'one',inputs};
  const plan = {q:24,run:q.run,step:q.step,seq:201,history:[0,47],tail:95,tailCounted:true,
    readProgress:{action:'guide',tokens:95,guide:'stamp',readbacks:[[46,44]]}};
  const actions = new Map([[23,{run:q.run,tool:'read_file',observedAt:147}],
    [22,{run:q.run,tool:'write_file',observedAt:145}]]);
  assert.equal(verifyInventoryInput(q,[],actions),false);
  assert.throws(()=>verifyInventoryInput(q,[plan],actions));
  q.inputs.push({position:48,role:'system',kind:'read_progress_guide',source:201,journal:null,version:'stamp'});
  assert.equal(verifyInventoryInput(q,[plan],actions),true);
  for (const mutate of [
    ({q})=>q.inputs.at(-1).version='unknown', ({q})=>q.inputs.at(-1).role='user',
    ({q})=>q.inputs[6].kind='read_progress_guide', ({q})=>q.inputs[7].history--,
    ({plan})=>plan.readProgress.readbacks[0].reverse(), ({plan})=>plan.seq--, ({plan})=>plan.step--,
    ({actions})=>actions.get(22).observedAt--, ({plan})=>plan.readProgress.tokens++,
  ]) {
    const copy = structuredClone({q,plan,actions});
    mutate(copy);
    assert.throws(()=>verifyInventoryInput(copy.q,[copy.plan],copy.actions));
  }
});
