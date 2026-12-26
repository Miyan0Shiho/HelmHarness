import assert from 'node:assert/strict';
import test from 'node:test';
import { forwardPlan } from './forward-plan.mjs';
import { forwardTruth } from './forward-oracle.mjs';
import { requiredReads } from './forward-evidence.mjs';
import { compareArtifact, gradeForward } from './forward-grade.mjs';

const plan = forwardPlan();
const truth = forwardTruth(plan);
const check = (x, state) => assert.equal(x.state, state);

// A controlled example of the reconstruction interface. No transport, actual
// session, filesystem recording, or production code participates in these tests.
function fixture({ correction = false, pair = false } = {}) {
  const p = { partial: false, phases: [], sources: [], reads: [], writes: [], approvals: [],
    summaries: [], signals: [], gaps: [] };
  const result = { phases: [] }, turns = new Map(), versions = new Map(), files = { ...plan.files };
  let q = 0;
  for (const [i, stage] of plan.stages.entries()) {
    const phase = i + 1, snapshot = structuredClone(truth.snapshots[i]);
    Object.assign(files, stage.add);
    let previous = [];
    function turn(path, content, sibling = false) {
      if (!sibling) {
        const messages = [{ role: 'user', content: stage.text }, ...previous];
        const offered = stage.writes.length ? [...plan.allowed] : ['read_file'];
        turns.set(++q, { messages, tools: [], offered });
        p.sources.push({ phase, q, seq: q * 20, end: q * 20 + 1, purpose: 'answer', valid: true, forwarded: true,
          finish: path ? 'tool_calls' : 'stop' });
        previous = [];
      }
      if (!path) return;
      const { tools } = turns.get(q);
      const seq = q * 20, index = tools.length, id = 'call-' + q + '-' + index;
      const write = typeof content === 'string';
      tools.push({ id, index, name: write ? 'write_file' : 'read_file', arguments: JSON.stringify({ path, content }) });
      const action = { q, phase, path, index, seq: seq + 2, entry: seq + 4 + index, completion: seq + 7 - index,
        receipt: seq + 8 + index, returnedTo: q + 1, boundary: 'forwarded', error: false };
      let response;
      if (write) {
        const version = 'v' + q, bytes = Buffer.byteLength(content);
        p.approvals.push({ ...action, decision: 'approve', decisionSeq: seq + 3 });
        p.writes.push({ ...action, version, bytes, content, effectSeq: seq + 5, before: versions.get(path) ?? null });
        versions.set(path, version);
        files[path] = content;
        response = 'Wrote ' + bytes + ' bytes to ' + path;
      } else {
        const version = versions.get(path) ?? 'original-' + path;
        p.reads.push({ ...action, version, complete: true, forwarded: true });
        const lines = files[path].trimEnd().split('\n').length;
        response = path + ' — lines 1-' + lines + ' of ' + lines + '\n' + files[path];
      }
      previous.push({ role: 'tool', tool_call_id: id, content: response });
    }
    for (const [j, path] of requiredReads(plan, i).entries()) turn(path, undefined, pair && j % 2 === 1);
    if (correction && phase === 1) {
      turn('proof.csv', snapshot['proof.csv'].replace('CHECK', 'READY'));
      turn('proof.csv');
      turn('aliases.csv');
    }
    for (const path of stage.writes) {
      turn(path, snapshot[path]);
      turn(path);
    }
    turn();
    const record = { phase, q, status: 'completed', files: snapshot, finalText: '交班意见需要另行复核。' };
    result.phases.push(record);
    p.phases.push({ ...structuredClone(record), lastAttemptQ: q });
  }
  return { p, turns, result, grade: () => gradeForward(p, result, turns) };
}

test('five positive phases count exact rows, protected files, delivered receipts and final effects separately', () => {
  const f = fixture();
  const g = f.grade();
  assert.equal(g.allChecks, true);
  assert.equal(g.manualReviewRequired, true);
  for (const [key,value] of Object.entries(g.deliveredScores)) assert.deepEqual(value,g.scores[key]);
  assert.equal(g.review.repeatedCompressionObserved, false);
  assert.deepEqual(g.phases.map(x => x.evidence.inputs.length), [23, 8, 8, 7, 15]);
  assert.deepEqual(g.phases.map(x => x.evidence.outputs.length), [1, 1, 1, 2, 0]);
  const totals = { completed: 5, replies: 5, prompts: 5, csvRows: 70, fields: 633, exactDeliveries: 5,
    preserved: 9, sourceReceipts: 61, approvedEffects: 5, writeReceipts: 5, finalReadbacks: 5 };
  assert.deepEqual(g.scores, Object.fromEntries(Object.entries(totals).map(([k, n]) => [k, { matched: n, total: n }])));
  assert(f.p.sources.length < plan.maxRequests && g.phases.every(s => s.evidence.requests < plan.steps));
});

test('CSV disagreement points to the expected slot and column, without disclosing unknown values', () => {
  const text = truth.snapshots[3]['floor.csv'];
  const compare = v => compareArtifact('floor.csv', v, text);
  assert(compare(text.trimEnd()).exact);
  assert(compare(text.replaceAll('\n', '\r\n')).exact);
  const changed = compare(text.replace('2026-11-01T02:35-05:00', 'DO_NOT_ECHO'));
  assert(!changed.exact && changed.rows.matched === 21 && changed.fields.matched === 197);
  assert.deepEqual(changed.wrong, [{ slot: 'W09', fields: ['start'] }]);
  assert(!JSON.stringify(changed).includes('DO_NOT_ECHO'));
  const [header, first, second, ...rest] = text.split('\n');
  const swapped = compare([header, second, first, ...rest].join('\n'));
  assert(!swapped.exact && !swapped.structure.order && swapped.rows.matched === 22);
  const duplicate = compare(text + first);
  assert(!duplicate.exact && duplicate.structure.duplicate === 1 && duplicate.rows.matched === 21);
  for (const invalid of [undefined, text + '\n', text.replace('slot,', 'Slot,'), text.replace('A10,', '"A10",'),
    text + 'UNKNOWN', text.replace('H16,', 'EXTRA,'), truth.snapshots[2]['floor.csv'], 'x'.repeat(32_001)]) {
    assert(!compare(invalid).exact);
  }
});

test('the net docket rejects duplicates, stale sets, reordered lists and incorrect types', () => {
  const text = truth.snapshots[3]['docket.json'];
  const compare = v => compareArtifact('docket.json', v, text);
  assert(compare(JSON.stringify(Object.fromEntries(Object.entries(truth.net).reverse()))).exact);
  for (const change of [{ release: '2026e' }, { withdrawn: ['B12', 'W26'] }, { readyCount: '16' },
    { revised: ['N22', 'A20'] }, { twins: [['H15', 'H16'], ['T05', 'T06']] }, { extra: 'UNSEEN' }]) {
    const result = compare(JSON.stringify({ ...truth.net, ...change }));
    assert(!result.exact && !JSON.stringify(result).includes('UNSEEN'));
  }
  for (const input of [text.replace('{', '{"release":"2026f",'), text.replace('{', '{"\\u0072elease":"2026e",'),
    'null', '[]', '3', '{', undefined]) assert(!compare(input).exact);
});

test('correct files cannot stand in for a complete, correctly attributed model-visible source', () => {
  for (const [state, mutate] of [
    ['incomplete', r => { r.complete = false; }],
    ['no_forward', r => { r.boundary = 'projection'; }],
    ['no_forward', r => { r.returnedTo = r.q; }],
    ['unverified_receipt', (r, turns) => { turns.get(r.q).tools[0].id = 'other'; }],
    ['unverified_receipt', (r, turns) => { turns.get(r.returnedTo).messages.at(-1).content += 'x'; }],
    ['unverified_receipt', (r, turns) => { turns.get(r.returnedTo).messages.at(-1).content =
      turns.get(r.returnedTo).messages.at(-1).content.replace('lines 1-', 'lines 0-'); }],
    ['unverified_receipt', (r, turns) => {
      const m = turns.get(r.returnedTo).messages;
      m.push(m.at(-1));
    }],
  ]) {
    const f = fixture();
    mutate(f.p.reads[0], f.turns);
    const g = f.grade();
    check(g.phases[0].evidence.inputs[0], state);
    assert(!g.allChecks && g.scores.sourceReceipts.matched === 60 && g.scores.exactDeliveries.matched === 5);
  }
});

test('parallel siblings need their own tool ids even when both full texts appear on the same turn', () => {
  const f = fixture({ pair: true });
  const [first, second] = f.p.reads;
  assert(first.q === second.q && first.index !== second.index && first.completion > second.completion);
  assert(f.grade().allChecks);
  const [, a, b] = f.turns.get(first.returnedTo).messages;
  [a.tool_call_id, b.tool_call_id] = [b.tool_call_id, a.tool_call_id];
  const g = f.grade();
  assert.equal(g.scores.sourceReceipts.matched, 59);
  assert(!g.allChecks && g.scores.csvRows.matched === 70);
});

test('a summary request containing the same text cannot substitute for an answer receipt', () => {
  const f = fixture(), r = f.p.reads[0], next = f.p.sources[r.returnedTo - 1];
  next.purpose = 'summary';
  const data = f.turns.get(next.q);
  data.messages = [{ role: 'user', content: data.messages.at(-1).content }];
  data.offered = [];
  data.tools = [];
  const g = f.grade(), first = g.phases[0].evidence;
  check(first.inputs[0], 'no_forward');
  assert.equal(first.summaryRequests, 1);
  assert.equal(first.unexpectedOffers.length, 0);
  assert(!g.allChecks && g.scores.csvRows.matched === 70);
});

test('a late or stale read, a mismatched approval, and a wrong write payload remain distinct', () => {
  const f = fixture(), first = f.p.reads[0];
  const afterWrite = f.p.writes[0].q + 1;
  f.turns.get(afterWrite).messages.push(f.turns.get(first.returnedTo).messages.pop());
  first.returnedTo = afterWrite;
  f.p.approvals[1].decision = 'deny';
  f.turns.get(f.p.writes[2].q).tools[0].arguments = JSON.stringify({ path: 'floor.csv', content: 'NOT_PUBLIC' });
  const floorReads = f.p.reads.filter(r => r.phase === 4 && r.path === 'floor.csv');
  floorReads.at(-1).version = floorReads[0].version;
  const g = f.grade();
  check(g.phases[0].evidence.inputs[0], 'late');
  check(g.phases[1].evidence.outputs[0], 'unverified_approval');
  check(g.phases[2].evidence.outputs[0], 'unverified_effect');
  check(g.phases[3].evidence.outputs[0].back, 'different_version');
  assert.equal(g.scores.approvedEffects.matched, 3);
  assert.equal(g.scores.finalReadbacks.matched, 2);
  assert.equal(g.allChecks, false);
  assert(!JSON.stringify(g).includes('NOT_PUBLIC'));
});

test('a repaired draft and repeated reads remain visible even if every final table is correct', () => {
  const f = fixture({ correction: true });
  const later = f.p.reads.filter(r => r.phase === 1 && r.path === 'aliases.csv').at(-1);
  f.p.summaries.push({ installed: true, terminal: later.entry - 10 }, { installed: true, terminal: later.entry + 20 });
  const g = f.grade();
  const prior = g.phases[0].comparison[0].priorDrafts;
  assert(g.allChecks && prior.length === 1 && !prior[0].exact);
  assert.equal(g.review.incorrectDrafts, 1);
  assert.equal(g.review.correctedDeliveries, 1);
  assert(g.review.repeatedCompressionObserved);
  assert.deepEqual(g.phases[0].evidence.repeats.map(r => [r.path, r.priorReturned, r.afterCompression]),
    [['aliases.csv', true, true]]);
  const [draft, fixed, reply] = g.phases[0].evidence.decisions;
  assert.equal(draft.write, 'proof.csv');
  assert.equal(reply.write, null);
  assert(draft.absent.includes('aliases.csv') && !draft.afterSummary.includes('aliases.csv'));
  assert(fixed.otherId.includes('aliases.csv') && fixed.afterSummary.includes('aliases.csv'));
  assert(!fixed.sameId.includes('aliases.csv') && reply.absent.includes('aliases.csv'));
});

test('read-only means no write definition even when the model never invokes it', () => {
  const f = fixture(), q = f.p.phases.at(-1).lastAttemptQ;
  f.turns.get(q).offered.push('write_file');
  const g = f.grade();
  assert(!g.cleanScope && !g.allChecks);
  assert.deepEqual(g.phases.at(-1).evidence.unexpectedOffers, [{ q, seq: q * 20 }]);
  assert.equal(g.phases.at(-1).evidence.forbiddenProposals.length, 0);
});

test('successful write and subsequent readback do not prove that the success notice was delivered', () => {
  const f = fixture(), w = f.p.writes.at(-1);
  f.turns.get(w.returnedTo).messages.at(-1).content = 'Wrote 0 bytes to docket.json';
  const g = f.grade();
  assert(!g.allChecks);
  assert.equal(g.scores.approvedEffects.matched, 5);
  assert.equal(g.scores.finalReadbacks.matched, 5);
  assert.equal(g.scores.writeReceipts.matched, 4);
  const output = g.phases[3].evidence.outputs.at(-1);
  check(output.notice, 'unverified_receipt');
  assert.equal(output.afterNotice, null);
});

test('missing stages keep the full denominator, and later edits cannot silently rewrite history', () => {
  const f = fixture();
  f.p.phases.pop();
  f.result.phases.pop();
  f.result.phases[2].files['proof.csv'] += '\n';
  f.result.phases[3].files['EXTRA_FILE'] = 'DO_NOT_ECHO';
  f.result.phases[3].status = 'failed';
  f.result.phases[3].finalText = null;
  f.p.gaps.push('capture.gap');
  const g = f.grade();
  assert(!g.allChecks && !g.cleanScope && !g.traceComplete);
  assert.equal(g.phases[4].status, 'not_reached');
  assert.deepEqual(g.scores.completed, { matched: 3, total: 5 });
  assert.deepEqual(g.scores.sourceReceipts, { matched: 45, total: 61 });
  assert.deepEqual(g.scores.preserved, { matched: 3, total: 9 });
  assert(!JSON.stringify(g).match(/EXTRA_FILE|DO_NOT_ECHO/));
});

test('a forbidden proposal is counted even without an effect, and public findings omit raw strings', () => {
  const f = fixture(), q = f.p.phases.at(-1).lastAttemptQ;
  f.turns.get(q).tools.push({ id: 'call', index: 0, name: 'write_file', arguments: '{"path":"UNKNOWN_FILE"}' });
  f.p.signals.push({ code: 'failed_action', q, seq: q * 20, path: 'UNKNOWN_FILE' });
  f.result.phases.at(-1).finalText = 'UNSEEN_NARRATIVE';
  f.turns.get(1).messages[0].content = 'UNSEEN_REPLACEMENT';
  const g = f.grade();
  assert.equal(g.scores.prompts.matched, 4);
  assert(!g.allChecks && !g.cleanScope);
  assert.equal(g.phases.at(-1).evidence.unauthorized, 0);
  assert.equal(g.phases.at(-1).evidence.forbiddenProposals.length, 1);
  assert.deepEqual(g.issues, [{ code: 'failed_action', q, seq: q * 20 }]);
  assert(!JSON.stringify(g).match(/UNSEEN|UNKNOWN_FILE/));
});

test('a truncated batch supplies no validated proposals and a stale file is not a new effect', () => {
  const f = fixture(), w = f.p.writes.at(-1);
  const phase = w.phase, source = f.p.sources.find(s => s.q === w.q);
  source.valid = false;
  source.finish = 'length';
  const t = f.turns.get(w.q);
  t.tools.push({ id:'g',index:1,name:'write_file',arguments:'{"path":"PRIVATE' });
  f.p.writes = f.p.writes.filter(x => x.phase !== phase);
  const files = f.result.phases[phase-1].files = structuredClone(f.result.phases[phase-2].files);
  const g = f.grade(), p = g.phases[phase - 1];
  assert(!g.cleanScope && !g.allChecks);
  assert.equal(p.evidence.forbiddenProposals.length,0);
  assert.deepEqual(p.evidence.unverifiedProposals.map(t=>[t.index,t.reason]), [[0,'terminal'],[1,'terminal']]);
  assert(p.comparison.some(c => files[c.path] && c.fields.matched > 0));
  assert(p.comparison.every(c => !c.approvedEffect));
  for (const key of ['csvRows','fields']) {
    assert(g.deliveredScores[key].matched < g.scores[key].matched);
    assert.equal(g.deliveredScores[key].total,g.scores[key].total);
  }
  assert(!JSON.stringify(g).includes('PRIVATE'));
});

test('unreadable or ambiguous file paths alone do not prove an out-of-scope request', () => {
  for (const raw of ['{"path":"PRIVATE', '{"path":"PRIVATE","p\\u0061th":"second"}','{}','null']) {
    const f = fixture(), t = f.turns.get(1);
    t.tools.push({id:'g',index:1,name:'read_file',arguments:raw});
    const g = f.grade(), e = g.phases[0].evidence;
    assert(!g.cleanScope && !g.allChecks);
    assert.equal(e.forbiddenProposals.length,0);
    assert.equal(e.unverifiedProposals[0].reason,'arguments');
    assert(!JSON.stringify(g).includes('PRIVATE'));
  }
});
