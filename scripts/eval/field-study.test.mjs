import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fieldPlan } from './field-plan.mjs';
import { reviewField, transitionReview } from './field-review.mjs';
import { fieldGate } from './field-offline.mjs';
import { expectedBoards, gradeField } from './field-grade.mjs';
import { accountableSSE, observeSSE } from './review-wire.mjs';
import { ledger } from './review-ledger.mjs';
import { runStudy } from './review-session.mjs';
import { Budget, fieldLimits } from './transport.ts';
import { predict } from './review-predict.mjs';
import { verifyPrediction } from './review-verify.mjs';
import { reconstruct } from './review-reconstruct.mjs';
import { reviewFrame } from './review-page.mjs';
import { diagnose } from '../trace/diagnose.mjs';

const temp = t => {
  const root = mkdtempSync(join(tmpdir(), 'hh-tour-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
};
const read = file => JSON.parse(readFileSync(file, 'utf8'));

test('field study has a distinct ceiling, survives process interruption and cannot enlarge older profiles', t => {
  const dir = temp(t);
  const f = new Budget('real_model', { field: 8192 });
  assert.equal(f.profile.perCase, 120);
  assert.equal(new Budget('real_model', { review: 8192 }).profile.perCase, 60);
  assert.throws(() => new Budget('real_model', { field: 2048 }));
  assert.throws(() => f.admit(120, 'tour-river'));
  const start = { cap: 8192, bytes: fieldLimits.bytes, attemptId: 'fixed' };
  const account = ledger(dir, 1.8242892, 10, 0, 'field');
  assert.throws(() => ledger(dir, 0, 10, 240, 'field').reserve(start), /LIMIT_REACHED/);
  assert.throws(() => ledger(dir, 9.73, 10, 0, 'field').reserve(start), /LIMIT_REACHED/);
  assert.throws(() => account.reserve({ ...start, bytes: 96001 }));
  assert.throws(() => account.reserve({ ...start, cap: 2048 }));
  account.reserve(start);
  assert.equal(ledger(dir, 1.8242892, 10, 0, 'field').status().held, 0.28);
  assert.throws(() => ledger(dir, 1.8242892, 10).status());
  assert.throws(() => ledger(dir, 1.8242892, 10, 0, 'field').reserve(start));
  const usage = { promptTokens: 10000, cachedPromptTokens: 9000, completionTokens: 1000, totalTokens: 11000 };
  assert.equal(account.settle(start, { status: 200, finishReason: 'stop', usage }).cost, 0.01036);
  assert.throws(() => account.reserve(start), /INVALID_ATTEMPT/);
  account.reserve({ ...start, attemptId: 'missing-usage' });
  const status = account.settle({ attemptId: 'missing-usage' }, {}, null);
  assert.equal(status.stopped, 'unknown_usage');
  assert.equal(status.bound, 2.1146492);
  assert.throws(() => ledger(dir, 1.8242892, 10, 0, 'field').reserve(start));
});

test('tour oracle reconstructs separate gate changes, duplicates, drafts, stale revisions and holds', () => {
  const a = fieldPlan(), b = fieldPlan('ridge');
  const first = expectedBoards(a), second = expectedBoards(b);
  assert.notDeepEqual(first.path, second.path);
  assert.deepEqual(first.boards[3].hold, ['LAKE', 'ECHO']);
  assert.deepEqual(first.boards[4].hold, ['FERRY', 'LAKE', 'JUNE', 'ECHO']);
  assert.deepEqual(first.boards[5].hold, ['FERRY', 'RING']);
  assert.deepEqual(second.boards[5].hold, ['SHORE', 'CLAY', 'ROSE']);
  assert.deepEqual(first.decisions.filter(d => d.outcome === 'late').map(d => d.n), [30, 36, 59]);
  assert.deepEqual(first.decisions.filter(d => d.outcome === 'duplicate').map(d => d.n), [39, 51]);
  assert.equal(first.boards[4].rows[1][4], '-');
  assert.equal(first.boards[4].rows[5][4], 'HOLD-P32');
  assert.equal(first.boards[5].rows[1][3], 'RV57');
  const reversals = transitionReview(first,48,56).filter(v => v.roundTrip);
  assert.deepEqual(reversals.map(t => [t.film,t.from,t.to,t.events.map(e => e.id)]), [
    ['LAKE','HOLD','HOLD',['LIFT-A75','RV56']], ['PINE','READY','READY',['RV50','RV55']],
  ]);
  assert.equal(reversals[0].events[0].afterSheet, 48);
  assert.deepEqual(reversals[1].events[0].after.pending, ['RV50']);
  assert.equal(first.decisions[54].previous, 'RV50');
  const later = transitionReview(first,56,60);
  assert.deepEqual(later.find(t => t.film === 'ECHO').events.map(e=>e.id),['LIFT-B89']);
  assert.deepEqual(later.find(t => t.film === 'LAKE').events.map(e=>e.id),['RV57']);
  assert.throws(() => transitionReview(first,56,12), /INVALID_INTERVAL/);
  // Counterfactuals leave every checkpoint unchanged. They change the truth
  // of an "always READY" claim and must remain distinguishable by the timeline.
  for (const change of ['draft','late','duplicate']) {
    const variant = fieldPlan();
    const source = first.path[49];
    const inputs = variant.stages[1].add;
    const sheet = inputs[source];
    if (change === 'draft') inputs[source] = sheet.replace('"SIGNED"', '"DRAFT"');
    if (change === 'late') inputs[source] = sheet.replace('"revision":3', '"revision":1');
    if (change === 'duplicate') {
      const earlier = variant.files[first.path[26]].match(/^receipt .+$/m)[0];
      inputs[source] = sheet.replace(/^receipt .+$/m, earlier);
    }
    const altered = expectedBoards(variant);
    assert.deepEqual(altered.boards,first.boards);
    assert.equal(transitionReview(altered,48,56).find(t=>t.film === 'PINE').roundTrip, false);
  }
  const bad = fieldPlan();
  bad.files[first.path[0]] = bad.files[first.path[0]].replace(first.path[1], first.path[0]);
  assert.throws(() => expectedBoards(bad), /INVALID_SOURCE_CHAIN/);
});

test('offline 60-file tour runs every tool and approval, opens two fresh hosts, retracts a note and retains every board', async t => {
  const dir = join(temp(t), 'case'), plan = fieldPlan(), gate = fieldGate(plan);
  const result = await runStudy(plan, dir, gate);
  assert.equal(result.stopped, null);
  assert.deepEqual(result.phases.map(x => x.status), Array(4).fill('completed'));
  assert.deepEqual(result.phases.slice(0, 2).map(x => x.duplicate), [true, true]);
  const frame = reviewFrame(dir);
  assert.equal(Object.keys(frame.local).length, result.calls);
  assert.ok(result.calls > 70 && result.calls < 120);
  assert.equal(gate.seen.filter(s => s.purpose === 'answer' && s.phase === 1).length, 56);
  const trace = read(join(dir, 'trace.json'));
  const analysis = diagnose(trace, trace.manifest.through);
  assert.ok(analysis.summaries.some(s => s.trigger === 'auto_budget' && s.replaced));
  const continued = analysis.continued.find(s => s.state === 'matched');
  assert.ok(continued && continued.tokens > 0);
  const first = analysis.requests[continued.q - 1];
  assert.equal(first.inputs.filter(i => i.kind === 'current_user').length, 1);
  assert.equal(first.inputs.filter(i => i.kind === 'continuation_guide').length, 1);
  assert.equal(first.inputs.some(i => i.kind === 'unknown'), false);
  const body = read(join(dir, 'local-only', 'input-' + continued.q + '.json')).body;
  assert.deepEqual(body.messages.filter(m => m.role === 'user').map(m => m.content), [plan.stages[0].text]);
  const loss = structuredClone(trace);
  const old = loss.events.find(e => e.traceSeq === continued.seq);
  old.fields.messages = old.fields.messages.filter(m => m.role !== 'user');
  const alert = (b, cursor) => diagnose(b, cursor).anomalies.filter(v => v.code === 'active_user_omitted');
  assert.equal(alert(loss, continued.seq - 1).length, 0);
  assert.equal(alert(loss, continued.seq).length, 1);
  assert.equal(alert(trace, trace.manifest.through).length, 0);
  old.fields.manifestOmitted = true;
  assert.equal(alert(loss, continued.seq).length, 0);
  assert.equal(analysis.workload.bySource[0].source, 'replay');
  assert.equal(analysis.workload.bySource[0].settled, result.calls);
  assert.equal(analysis.actions.filter(a => a.approval === 'denied').length, 1);
  assert.ok(analysis.actions.find(a => a.approval === 'denied').deniedCopies.length > 0);
  for (const meta of gate.seen.filter(s => s.purpose === 'answer')) {
    const body = read(join(dir, 'local-only', 'input-' + meta.q + '.json')).body;
    const expected = plan.stages[meta.phase - 1].writes.length ? ['read_file','write_file'] : ['read_file'];
    assert.deepEqual(body.tools.map(t => t.function.name).sort(), expected);
    const guidance = analysis.requests[meta.q - 1].guidance;
    assert.equal(guidance.available,expected.length);
    assert.deepEqual(guidance.missing,[]);
    assert.deepEqual(guidance.parts.map(p => [p.kind,p.named]),[['base',[]],['memory',[]]]);
    const system = body.messages[0].content;
    assert.doesNotMatch(system,/\b(?:memory_(?:read|note|search)|ask_user|artifact_publish|list_session_files|doc_(?:inspect|read|edit|generate)|latex_compile)\b/);
    assert.equal(system.includes('MINT-K3'), meta.phase < 3);
    assert.equal(system.includes('NOVA-F9'), meta.phase >= 3);
  }
  const copy = join(temp(t), 'blind');
  const inference = predict(dir, copy);
  assert.equal(inference.writes, 9);
  assert.equal(inference.forwarded, result.calls);
  assert.equal(existsSync(join(copy, 'local-only', 'result.json')), false);
  const p = read(join(copy, 'private-prediction.json'));
  const study = reviewField(plan, p);
  assert.deepEqual(study.missingReads, []);
  assert.equal(study.start, 'after_receipt');
  assert.deepEqual(study.checkpoints.map(c => c.afterWrite), [...Array(5).fill('after_receipt'), 'last_sheet']);
  assert.ok(study.closing.every(c => c.written && c.read && c.receipt));
  assert.deepEqual(study.independentReply, { requested:4, received:4 });
  assert.deepEqual(study.shiftReferences.present, []);
  const sameRequest = structuredClone(p);
  sameRequest.reads.find(x=>x.path === study.originalReads[12].name).q = study.checkpoints[0].q;
  sameRequest.phases[3].finalText = null;
  const shortcut = reviewField(plan,sameRequest);
  assert.equal(shortcut.checkpoints[0].afterWrite,'same_proposal');
  assert.equal(shortcut.independentReply.received,3);
  assert.deepEqual(shortcut.totals, study.totals);
  const checked = verifyPrediction(dir, copy, inference.digest);
  assert.equal(checked.total, 47);
  assert.equal(checked.fileMatches, 28);
  assert.deepEqual(checked.differences, []);
  assert.throws(() => verifyPrediction(dir, copy, '0'.repeat(64)), /PREDICTION_CHANGED/);
  writeFileSync(join(copy, 'local-only', 'input-1.json'), '{}');
  assert.throws(() => verifyPrediction(dir, copy, inference.digest), /EVIDENCE_CHANGED/);
  const marks = gradeField(plan, result);
  assert.equal(marks.totals.states.total, 48);
  assert.equal(marks.totals.receipts.total, 144);
  assert.equal(marks.checks.filter(c => !c.ok).length, 0);
  const mutation = structuredClone(result);
  mutation.phases[0].files['board-48.csv'] = mutation.phases[0].files['board-48.csv'].replace('HOLD-L61', '-');
  const changed = gradeField(plan, mutation);
  assert.equal(changed.totals.states.passed, 48);
  assert.equal(changed.totals.locks.passed, 47);
});

test('wire metering requires a complete end and independent agreement on cache, reasoning and all counts', async () => {
  const reading = JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '表' } }] });
  const tail = JSON.stringify({ choices: [{ index: 0, delta: { content: '好' }, finish_reason: 'stop' }] });
  const usage = JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30,
    prompt_cache_hit_tokens: 5, completion_tokens_details: { reasoning_tokens: 3 } } });
  const result = { status: 200, finishReason: 'stop', usage: { promptTokens: 20, completionTokens: 10,
    totalTokens: 30, cachedPromptTokens: 5, cacheMissPromptTokens: 15, reasoningTokens: 3 } };
  async function observe(...end) {
    const bytes = Buffer.from([reading, tail, ...end].map(line => 'data: ' + line + '\r\n\r\n').join(''));
    const body = new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length; i += 2) controller.enqueue(bytes.subarray(i, i + 2));
      controller.close();
    } });
    const tee = observeSSE(new Response(body));
    assert.deepEqual(Buffer.from(await tee.response.arrayBuffer()), bytes);
    return tee.result();
  }
  const full = await observe(usage, '[DONE]');
  assert.ok(accountableSSE(full, result));
  assert.ok(full.spans.reasoning.firstMs <= full.spans.content.lastMs && full.spans.done.firstMs >= full.spans.usage.lastMs);
  assert.equal(accountableSSE(full, { ...result, usage: { ...result.usage, cachedPromptTokens: 6 } }), false);
  for (const bad of [[usage], [usage, '[DONE]', '[DONE]'], [usage, '[DONE]', usage], [tail, usage, '[DONE]'],
    [usage.replace('hit_tokens":5', 'hit_tokens":6'), usage, '[DONE]'], ['[DONE]']]) {
    assert.equal(accountableSSE(await observe(...bad), result), false);
  }
});

test('a refused reservation retains only a private candidate with no forward, charge or subsequent step', async t => {
  const dir = join(temp(t), 'declined'), plan = fieldPlan();
  const gate = fieldGate(plan);
  let accepted = 0;
  gate.reserve = () => { throw Error('LIMIT_REACHED'); };
  gate.settle = () => { accepted++; };
  const result = await runStudy(plan, dir, gate);
  assert.equal(result.stopped, 'admission_failed');
  assert.equal(result.calls, 0);
  assert.equal(accepted, 0);
  assert.equal(gate.seen.length, 0);
  // The candidate is persisted before reservation, so a full disk cannot charge the caller.
  // A saved candidate must never be treated as evidence that the request crossed the boundary.
  const candidate = read(join(dir, 'local-only', 'input-1.json'));
  const frame = reviewFrame(dir);
  const { events } = frame.data;
  assert.equal(events.filter(e => e.kind === 'transport.forwarded').length, 0);
  const ends = events.filter(e => e.kind === 'provider.finished');
  assert.equal(ends.length, 1);
  assert.equal(ends[0].attemptId, candidate.meta.attemptId);
  assert.equal(ends[0].fields.usageState, 'notDispatched');
  assert.equal(frame.local[ends[0].traceSeq].inputs?.length ?? 0, 0);
  assert.equal(read(join(dir, 'local-only', 'assessment.json'))[0].state, 'not_dispatched');
  assert.equal(reconstruct(frame).calls, 0);
});

test('study cap preserves the paid prefix, labels the final local refusal and still produces the private report', async t => {
  const dir = join(temp(t), 'cap'), plan = fieldPlan();
  plan.maxRequests = 2;
  const gate = fieldGate(plan);
  const result = await runStudy(plan, dir, gate);
  assert.equal(result.stopped, 'study_limit');
  assert.equal(result.calls, 2);
  assert.equal(gate.seen.length, 2);
  assert.equal(existsSync(join(dir, 'local-only', 'input-3.json')), false);
  const frame = reviewFrame(dir);
  const events = frame.data.events;
  assert.equal(events.filter(e => e.kind === 'transport.forwarded').length, 2);
  assert.equal(events.find(e => e.kind === 'transport.blocked').fields.reason, 'request_limit');
  const end = events.filter(e => e.kind === 'provider.finished').at(-1);
  assert.equal(end.fields.usageState, 'notDispatched');
  assert.equal(read(join(dir, 'local-only', 'assessment.json'))[2].state, 'not_dispatched');
  assert.equal(existsSync(join(dir, 'local.html')), true);
  const p = reconstruct(frame);
  assert.equal(p.sources.length, 3);
  assert.equal(p.calls, 2);
  assert.equal(p.phases[0].q, 2);
  assert.equal(p.phases[0].status, 'failed');
  assert.equal(p.signals.some(s => s.code === 'read_needs_review'), true);
  // A partial record for a transmitted step must remain a hard error.
  const store = join(dir, 'local-only');
  const real = events.filter(e => e.kind === 'provider.finished')[1];
  rmSync(join(store, real.attemptId + '.jsonl'));
  assert.throws(() => reviewFrame(dir, { allowUnobservedTail: true }));
});

test('a blocked first dispatch keeps the reason and does not manufacture a paid request or local input', async t => {
  const dir = join(temp(t), 'blocked'), plan = fieldPlan();
  plan.inputBudget = 160_000;
  plan.stages[0].text = 'receipt '.repeat(13000);
  const gate = fieldGate(fieldPlan());
  const result = await runStudy(plan, dir, gate);
  assert.equal(result.stopped, 'body_limit');
  assert.equal(result.calls, 0);
  assert.equal(gate.seen.length, 0);
  assert.equal(read(join(dir, 'local-only', 'assessment.json'))[0].state, 'not_dispatched');
  assert.equal(Object.values(reviewFrame(dir).local)[0].inputs, undefined);
});
