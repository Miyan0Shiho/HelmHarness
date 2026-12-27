/** A detached summary replay. Only the two printed row numbers on one
 * complete read differ. Keep all other historical headers as they were. */
import assert from 'node:assert/strict';
import { digest, sameInput } from './review-session.mjs';

export function headerSchedule() {
  const result = [];
  for (let i = 1; i <= 6; i++) {
    const pair = ['positions', 'physical'];
    for (const arm of (i % 2 ? pair : pair.reverse())) {
      result.push({ q: 19, arm, repeat: i, id: ['header', 19, arm, i].join('-') });
    }
  }
  return result;
}

export function headerDecision(source, arm, csv) {
  assert(['positions', 'physical'].includes(arm));
  const copy = structuredClone(source);
  const { meta, request, body } = copy;
  assert(meta.q === 19 && meta.purpose === 'summary' && meta.phase === 2 && meta.study === 'ruff-pressure');
  const raw = JSON.stringify(body);
  assert(meta.fingerprint === sameInput(raw) && meta.bytes === Buffer.byteLength(raw));
  assert(meta.cap === 8192 && body.max_tokens === meta.cap && body.model === 'deepseek-flash'
    && request.model === body.model && body.thinking.type === 'enabled' && body.reasoning_effort === 'low');
  assert(!body.tools && request.tools.length === 0 && meta.tools === digest('[]'));
  assert.deepEqual(body.messages.map(m => m.role), ['system', 'user']);
  assert(request.instructions === body.messages[0].content && meta.system === digest(request.instructions));
  const text = body.messages[1].content;
  assert(request.messages.length === 1 && request.messages[0].role === 'user' && request.messages[0].content === text);
  const header = 'watch.csv — lines 1-28 of 28\n';
  const index = text.indexOf(header);
  assert(typeof csv === 'string' && /^[^\r\n]+(?:\n[^\r\n]+){26}\n$/.test(csv));
  assert(index >= 0 && index === text.lastIndexOf(header) && text.startsWith(header + csv + '\n', index));
  if (arm === 'physical') {
    const next = text.slice(0, index) + 'watch.csv — lines 1-27 of 27\n' + text.slice(index + header.length);
    request.messages[0].content = body.messages[1].content = next;
    const updated = JSON.stringify(body);
    assert(Buffer.byteLength(updated) === meta.bytes);
    meta.fingerprint = sameInput(updated);
  }
  return copy;
}
