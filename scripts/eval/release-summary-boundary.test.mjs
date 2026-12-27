import test from 'node:test';
import assert from 'node:assert/strict';
import { digest, sameInput } from './review-session.mjs';
import { boundarySchedule, boundaryDecision, summaryDirective, summaryFooter } from './release-summary-boundary.mjs';

test('balanced detached summary forks never supply the result of the pending user instruction', () => {
  const model = 'deepseek-flash', instructions = 'make a summary', content = 'USER:\n此时没有范围补丁。';
  const request = { instructions, messages: [{ role: 'user', content }], tools: [], model };
  const body = { model, thinking: { type: 'enabled' }, reasoning_effort: 'low', max_tokens: 8192,
    messages: [{ role: 'system', content: instructions }, ...structuredClone(request.messages)] };
  const raw = JSON.stringify(body);
  const meta = { q: 11, phase: 2, purpose: 'summary', study: 'ruff-pressure', cap: 8192,
    tools: digest('[]'), system: digest(instructions), bytes: Buffer.byteLength(raw), fingerprint: sameInput(raw) };
  const source = { request, body, meta };
  const calls = boundarySchedule();
  assert.equal(calls.length, 12);
  assert.equal(new Set(calls.map(x => x.id)).size, 12);
  for (const round of [1, 2, 3]) {
    const keys = new Set();
    for (const { arm } of calls.filter(v => v.repeat === round)) {
      const result = boundaryDecision(source, arm);
      assert.deepEqual(result.body.messages, [
        { role: 'system', content: ['system', 'both'].includes(arm) ? summaryDirective : instructions },
        { role: 'user', content: content + (['footer', 'both'].includes(arm) ? summaryFooter : '') },
      ]);
      assert.equal(result.request.instructions, result.body.messages[0].content);
      assert.deepEqual(result.request.messages, result.body.messages.slice(1));
      assert.equal(result.meta.bytes, Buffer.byteLength(JSON.stringify(result.body)));
      keys.add(result.meta.fingerprint);
    }
    assert.equal(keys.size, 4);
  }
  assert.equal(raw, JSON.stringify(body));
  assert.deepEqual(boundaryDecision(source, 'observed'), source);
  assert.throws(() => boundaryDecision(source, 'new'));
  assert.throws(() => boundaryDecision({ ...source, meta: { ...meta, q: 12 } }, 'both'));
  assert.throws(() => boundaryDecision({ ...source, request: { ...request, tools: [{}] } }, 'system'));
});
