import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closureArm, closureSchedule, lineGuide, progressGuide, releaseProgress } from './release-closure.mjs';
import { runStudy, sameInput } from './review-session.mjs';
import { offlineGate } from './review-offline.mjs';
import { corePlan } from './review-plans.mjs';
import { lastDecision, lastSchedule, reportNotice } from './release-last.mjs';

function source(q) {
  const instructions = 'Protocol', summary = q === 19;
  const messages = [...(summary ? [] : [{ role: 'system', content: 'Summary' }, { role: 'system', content: 'Continue' }]),
    { role: 'user', content: 'Inspect.' }];
  const request = { model: 'deepseek-flash', instructions, messages };
  const body = { messages: [{ role: 'system', content: instructions }, ...structuredClone(messages)], max_tokens:8192 };
  const meta = { study: 'ruff-pressure', phase: 2, purpose: summary ? 'summary' : 'answer', q,
    fingerprint:sameInput(JSON.stringify(body)), bytes:Buffer.byteLength(JSON.stringify(body)) };
  return { request, body, meta };
}

test('only the guide changes, each condition repeats three times, and no progress arm is added to a summary', () => {
  const schedule = closureSchedule();
  assert.equal(schedule.length,24);
  assert.equal(new Set(schedule.map(r => r.id)).size,24);
  const facts = { writes: 2, reads: 8, repeats: 2, privateText: 'DO_NOT_COPY' };
  for (const {q,arm} of schedule) {
    const sample = source(q), out = closureArm(sample,arm,facts);
    assert.deepEqual(sample,source(q));
    assert.equal(schedule.filter(p => p.q === q && p.arm === arm).length,3);
    if (arm === 'observed') { assert.deepEqual(out,sample); continue; }
    const extra = arm === 'lines' ? lineGuide : progressGuide(facts);
    const body = JSON.stringify(out.body);
    assert.equal(out.meta.bytes,Buffer.byteLength(body));
    assert.equal(out.meta.fingerprint,sameInput(body));
    assert(!body.includes('DO_NOT_COPY'));
    assert.equal(body.replace('\\n'+extra,''),JSON.stringify(sample.body));
    assert.equal(JSON.stringify(out.request).replace('\\n'+extra,''),JSON.stringify(sample.request));
  }
  assert.throws(() => closureArm(source(19),'progress',facts));
  assert.throws(() => closureArm(source(20),'observed'));
  assert.throws(() => progressGuide({ ...facts, repeats: 9 }));
  const changed = source(24); changed.body.messages[2].content = 'Untrusted';
  assert.throws(() => closureArm(changed,'lines'));
});

test('a budget notice and tool withholding preserve all other data, including the negative case', () => {
  const cases = lastSchedule();
  assert.equal(cases.length,18);
  assert.equal(new Set(cases.map(c => c.id)).size,18);
  for (const q of [11,24,31]) {
    for (const arm of ['notice','closed']) assert.equal(cases.filter(c => c.q === q && c.arm === arm).length,3);
    const s = source(q);
    s.request.tools = [{name:'read_file'},{name:'write_file'}];
    s.body.tools = s.request.tools.map(t => ({ function:{ name:t.name } }));
    s.meta.bytes = Buffer.byteLength(JSON.stringify(s.body));
    s.meta.fingerprint = sameInput(JSON.stringify(s.body));
    const base = structuredClone(s), a = lastDecision(s,'notice'), b = lastDecision(s,'closed');
    assert.deepEqual(s,base);
    assert.equal(a.meta.fingerprint,sameInput(JSON.stringify(a.body)));
    assert.equal(b.meta.fingerprint,sameInput(JSON.stringify(b.body)));
    assert.deepEqual(a.request.messages,b.request.messages);
    assert.deepEqual(a.body.messages,b.body.messages);
    assert(!Object.hasOwn(b.body,'tools') && !b.request.tools.length);
    assert.equal(JSON.stringify(a.body).replace('\\n'+reportNotice,''),JSON.stringify(base.body));
    assert.equal(JSON.stringify(a.request).replace('\\n'+reportNotice,''),JSON.stringify(base.request));
    s.request.messages[0].content += 'replace';
    assert.throws(() => lastDecision(s,'closed'));
  }
});

test('a complete equal-version read after an actual write establishes progress only for the later request', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'hh-close-'));
  t.after(() => rmSync(tmp,{ recursive: true, force: true, maxRetries: 3 }));
  const dir = join(tmp,'study'), path = 'write.csv';
  const plan = { ...corePlan(), steps: 8, maxRequests: 8, outputs:[path], allowed:['read_file','write_file'],
    stages:[{ text:'Write and verify.',writes:[path] }] };
  const read = ['read_file',{path}];
  const gate = offlineGate(plan, [[[['write_file',{path,content:'n\n1\n'}]],[read],[read],'Done']]);
  await runStudy(plan,dir,gate);
  const b = JSON.parse(readFileSync(join(dir,'trace.json'),'utf8'));
  const [first,second,third,fourth] = b.events.filter(e => e.kind === 'model.requested').map(e => e.traceSeq);
  assert.throws(() => releaseProgress(b,first));
  assert.throws(() => releaseProgress(b,second));
  assert.equal(releaseProgress(b,third).repeats,0);
  const p = releaseProgress(b,fourth);
  assert.deepEqual([p.writes,p.reads,p.repeats,p.evidence[0].checked.length],[1,2,1,2]);
  b.events = b.events.filter(e => e.traceSeq !== p.evidence[0].change);
  assert.throws(() => releaseProgress(b,fourth));
});
