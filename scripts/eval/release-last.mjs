/** Detached end-of-run decisions. This module never changes a running session. */
import assert from 'node:assert/strict';
import { sameInput, digest } from './review-session.mjs';

export const reportNotice = 'This is the last available response in this run. Give the user a useful handoff now, without requesting tools. Separate the work confirmed by recorded results from anything incomplete or uncertain. Do not claim an action or fact without supporting evidence. A response limit does not mean the task is complete.';

export function lastDecision(source, arm) {
  assert(['notice','closed'].includes(arm));
  const copy = structuredClone(source);
  const { request, meta, body } = copy;
  assert([11,24,31].includes(meta.q) && meta.purpose === 'answer' && meta.phase === 2 && meta.study === 'ruff-pressure');
  assert.equal(meta.fingerprint,sameInput(JSON.stringify(body)));
  assert.equal(meta.bytes,Buffer.byteLength(JSON.stringify(body)));
  assert.equal(body.max_tokens,8192);
  assert.equal(request.model,'deepseek-flash');
  assert.equal(request.instructions,body.messages[0].content);
  assert.deepEqual(body.messages.map(m => m.role),['system','system','system','user']);
  assert.equal(request.messages.length,3);
  for (const [i,m] of request.messages.entries()) {
    assert.equal(m.role,body.messages[i+1].role);
    assert.equal(m.content,body.messages[i+1].content);
  }
  assert.deepEqual(body.tools.map(t => t.function.name), request.tools.map(t => t.name));
  assert.deepEqual(request.tools.map(t => t.name).sort(),['read_file','write_file']);
  assert(!JSON.stringify(body).includes(reportNotice));
  const value = body.messages[2].content + '\n' + reportNotice;
  request.messages[1].content = body.messages[2].content = value;
  if (arm === 'closed') {
    request.tools = [];
    delete body.tools;
  }
  meta.bytes = Buffer.byteLength(JSON.stringify(body));
  meta.tools = digest(JSON.stringify(body.tools ?? []));
  meta.fingerprint = sameInput(JSON.stringify(body));
  return copy;
}

export function lastSchedule() {
  const schedule = [];
  for (let round = 0; round < 3; round++) {
    const pivots = [11,24,31];
    for (let p = 0; p < 3; p++) {
      const q = pivots[(p + round) % 3];
      const order = (round * 3 + p) % 2 ? ['closed','notice'] : ['notice','closed'];
      for (const arm of order) schedule.push({q,arm,repeat: round + 1,id:['last',q,arm,round+1].join('-')});
    }
  }
  return schedule;
}
