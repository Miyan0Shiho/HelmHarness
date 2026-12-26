import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportEvidenceInstruction, reportTimelineInstruction } from '../../apps/server/src/session-instructions.ts';
import { sameInput, digest } from './review-session.mjs';
import { timingInput } from './field-contrast.mjs';

test('the four narrative arms modify only the tested instruction or a single signature, with no generated answers', () => {
  const instructions = 'Instructions\n' + reportEvidenceInstruction;
  const summary = { role:'system', content:'Received RV50 PINE picture rev3 FAIL SIGNED.' };
  const request = { instructions, messages: [summary] };
  const body = { messages:[{role:'system',content:instructions},structuredClone(summary)], max_tokens:8192 };
  const meta = { study:'tour-river', q:82, phase:3, purpose:'answer',system:digest(instructions),
    fingerprint:sameInput(JSON.stringify(body)),bytes:Buffer.byteLength(JSON.stringify(body)) };
  const source = { request,body,meta };
  const pins = new Set();
  for (const timeline of [false,true]) for (const draft of [false,true]) {
    const p = timingInput(source,{ timeline,draft });
    if (!draft && !timeline) assert.deepEqual(p,source);
    assert.equal(p.request.instructions.includes(reportTimelineInstruction),timeline);
    assert.equal(p.request.messages[0].content.includes('DRAFT'),draft);
    assert.equal(p.request.messages[0].content,p.body.messages[1].content);
    assert.equal(p.meta.system,digest(p.request.instructions));
    assert.equal(p.meta.bytes,Buffer.byteLength(JSON.stringify(p.body)));
    pins.add(p.meta.fingerprint);
    let json = JSON.stringify(p.body);
    if (timeline) json = json.replace('\\n' + reportTimelineInstruction,'');
    if (draft) json = json.replace('DRAFT','SIGNED');
    assert.equal(json,JSON.stringify(body));
  }
  assert.equal(pins.size,4);
  body.messages.push({role:'user',content:'RV50'});
  meta.fingerprint = sameInput(JSON.stringify(body));
  assert.throws(() => timingInput(source,{timeline:true,draft:false}));
});
