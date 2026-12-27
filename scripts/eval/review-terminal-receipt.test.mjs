import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { diagnose } from '../trace/diagnose.mjs';
import { offlineGate } from './review-offline.mjs';
import { reviewFrame } from './review-page.mjs';
import { corePlan } from './review-plans.mjs';
import { predict } from './review-predict.mjs';
import { reconstruct } from './review-reconstruct.mjs';
import { runStudy } from './review-session.mjs';
import { verifyPrediction } from './review-verify.mjs';

// The first phase reads a file whose name is absent from the marker catalogue.
// The second phase either hits the output cap or ends on a real tool receipt.
async function study(t, text) {
  const root = mkdtempSync(join(tmpdir(), 'hh-terminal-receipt-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const dir = join(root, 'study'), isolated = join(root, 'prediction');
  const plan = corePlan(), read = [['read_file', { path: 'verification.txt' }]];
  const gate = offlineGate(plan, [[read, 'first answer'], [read]]);
  const actual = await runStudy(plan, dir, { ...gate, async send(url, init, meta) {
    if (meta.phase !== 2 || text === null) return gate.send(url, init, meta);
    const records = [
      { choices: [{ index: 0, delta: { reasoning_content: 'synthetic' } }] },
      { choices: [{ index: 0, delta: text ? { content: text } : {}, finish_reason: 'length' }] },
      { choices: [], usage: { prompt_tokens: 40, completion_tokens: 8192, total_tokens: 8232,
        completion_tokens_details: { reasoning_tokens: text ? 8180 : 8192 } } },
    ];
    return new Response(records.map(v => 'data: ' + JSON.stringify(v) + '\n\n').join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  } });
  assert.deepEqual(actual.phases.map(p => [p.status, p.finalText]), [['completed', 'first answer'], ['failed', text]]);
  const seal = predict(dir, isolated);
  assert.deepEqual(verifyPrediction(dir, isolated, seal.digest).differences, []);
  return reviewFrame(dir);
}

for (const text of ['', '已复核一部分，余下 📝 ']) {
  test('reconstructs a persisted length-limited ' + (text ? 'fragment' : 'empty string'), async t => {
    const frame = await study(t, text), report = diagnose(frame.data);
    const answer = report.requests.at(-1), { terminal, assistant } = answer.delivery;
    const at = through => reconstruct({ ...frame, through }).phases.at(-1).finalText;
    assert.equal(answer.tries[0].finish, 'length');
    assert.equal(answer.tries[0].usage.reasoningTokens, text ? 8180 : 8192);
    // Even a normal stop is not a saved message before the corresponding journal link.
    assert.equal(at(report.requests[1].delivery.terminal), null);
    assert.equal(at(report.runs.at(-1).start), null);
    assert.equal(at(terminal), null);
    assert.equal(at(assistant), text);
    assert.equal(at(report.through), text);
    for (const mutate of [
      f => { f.data.events.find(e => e.traceSeq === assistant).fields.content.version = 'other'; },
      f => { f.data.events.find(e => e.traceSeq === terminal).fields.output.content.version = 'other'; },
      f => { f.data.events.find(e => e.traceSeq === assistant).runId = report.runs[0].run; },
      f => { f.data.events.find(e => e.traceSeq === assistant).journalSeq = 0; },
      f => { f.local[terminal].state = 'interrupted'; },
      f => { f.local[terminal].content += 'extra'; },
    ]) {
      const changed = structuredClone(frame);
      mutate(changed);
      assert.equal(reconstruct(changed).phases.at(-1).finalText, null);
    }
  });
}

test('keeps a final tool receipt distinct from a saved empty assistant body', async t => {
  const frame = await study(t, null), report = diagnose(frame.data);
  const tool = report.actions.at(-1);
  assert.equal(tool.run, report.runs.at(-1).run);
  assert.equal(tool.execution, 'returned');
  assert.equal(reconstruct({ ...frame, through: tool.seq }).phases.at(-1).finalText, '');
  assert.equal(reconstruct({ ...frame, through: tool.observedAt }).phases.at(-1).finalText, null);
  assert.equal(reconstruct(frame).phases.at(-1).finalText, null);
  const gap = frame.data.events.find(e => e.traceSeq === tool.observedAt);
  gap.kind = 'capture.gap';
  gap.fields = {};
  assert.equal(reconstruct(frame).phases.at(-1).finalText, null);
  frame.data.events = frame.data.events.filter(e => e !== gap);
  assert.equal(reconstruct(frame).phases.at(-1).finalText, null);
});

test('proves an unmarked read only with its exact forwarded proposal and whole receipt', async t => {
  const frame = await study(t, ''), report = diagnose(frame.data);
  const [a] = report.actions;
  assert.deepEqual(a.path, []);
  const next = report.requests[a.nextReceiptQ - 1], end = next.tries[0].end;
  const receipt = next.inputs.find(i => i.source === a.observedAt);
  const check = (f, complete) => {
    const p = reconstruct(f);
    assert.equal(p.reads[0].complete, complete);
    assert.equal(p.signals.some(s => s.code === 'read_needs_review'), !complete);
  };
  check(frame, true);
  for (const mutate of [
    f => { f.local[end].inputs[0].source = 'sdk'; },
    f => { f.data.events.find(e => e.traceSeq === a.returned).fields.read.path.version = 'other'; },
    f => {
      const input = f.local[end].inputs[0], body = JSON.parse(input.body);
      const item = body.messages[receipt.position];
      item.tool_call_id = 'x'.repeat(item.tool_call_id.length);
      input.body = JSON.stringify(body);
    },
    f => {
      const input = f.local[end].inputs[0], body = JSON.parse(input.body);
      const item = body.messages[receipt.position];
      item.content = item.content.replace('verification.txt', 'different123.txt');
      input.body = JSON.stringify(body);
    },
  ]) {
    const changed = structuredClone(frame);
    mutate(changed);
    check(changed, false);
  }
  check({ ...frame, through: next.wire - 1 }, false);
});
