import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { diagnose } from './diagnose.mjs';
import { localRevisions } from './local-revisions.mjs';
import { localSplits } from './local-splits.mjs';
import { localSplitTrail } from './local-split-trail.mjs';
import { sdkRecording } from './local-splits-sdk-fixture.mjs';

const embedded = runInNewContext('(' + localSplitTrail.toString() + ')', { TextEncoder });

test('trace a split through installed summary, actual SDK body and a verified write only as evidence arrives', async () => {
  const { frame, rows, connections, shortenedOnDisk } = await sdkRecording({ splitRow: 'legacy', writeAfter: true });
  assert.equal(connections, 0);
  assert.ok(shortenedOnDisk);
  const bundle = frame.data, events = bundle.events, full = diagnose(bundle, frame.through);
  const [cut] = localSplits(rows, full, events).splits;
  const summary = full.summaries.find(s => s.requests.includes(cut.right.q));
  const write = full.actions.find(a => a.originQ === 7);
  const answer = full.requests[6];
  assert.equal(full.requests[cut.right.q - 1].run, null); // manual compaction
  assert.ok(answer.run);
  const compute = (q, window, data, report = diagnose(bundle, q)) => localSplitTrail(
    cut, data, report, window, localRevisions(data, report, window, true));
  const points = [cut.right.seq - 1, cut.right.seq, summary.terminal - 1, summary.terminal, answer.wire,
    answer.delivery.terminal, write.changes[0].seq, write.observedAt - 1, write.observedAt, frame.through];
  for (const n of points) {
    const data = rows.filter(r => r.seq <= n);
    const current = events.filter(e => e.traceSeq <= n);
    const report = diagnose({ ...bundle, events: current }, n);
    const result = compute(n, events, rows);
    assert.deepEqual(result, compute(n, current, data, report));
    assert.equal(!!result.installed, n >= summary.terminal);
    assert.equal(!!result.firstCarry, n >= answer.delivery.terminal);
    assert.deepEqual(result.hits.map(h => [h.q, h.field, h.form]), [
      ...(n >= cut.right.seq ? [[6, 'content', 'suffix']] : []),
      ...(n >= write.observedAt ? [[7, 'write', 'suffix']] : []),
    ]);
    assert.ok(!/CD202|Recorded value|selection\.csv|offline-selection/.test(JSON.stringify(result)));
  }
  const verified = localRevisions(rows, full, events, true);
  const a = localSplitTrail(cut, rows, full, events, verified);
  const b = embedded(cut, rows, full, events, verified);
  assert.deepEqual(JSON.parse(JSON.stringify(b)), a);
  const proof = a.hits[1];
  assert.deepEqual([proof.column, proof.line, proof.carried.seq, proof.carried.boundary, proof.slot, proof.effect,
    proof.receipt, proof.readback], [1, 2, answer.wire, 'sdk', 1, write.changes[0].seq, write.observedAt, null]);
  assert(!Object.hasOwn(localRevisions(rows, full, events), 'effects'));
  for (const edit of [
    (r, f) => { f.summaries[0].replaced = false; },
    (r, f) => { f.summaries[0].outputs.at(-1).generated = 'other'; },
    (r, f) => { f.requests[6].inputs[1].source++; },
    (r, f) => { f.requests[6].inputs[1].version = 'other'; },
    r => { r[6].saved.inputs = []; },
    r => { r[6].saved.inputs[0].body = r[6].saved.inputs[0].body.replace('12 for CD202', '13 for CD202'); },
    r => { r[6].partial = true; },
    (r, f) => { f.actions.find(a => a.originQ === 7).error = true; },
    (r, f) => { f.actions.find(a => a.originQ === 7).changes[0].match = false; },
    (r, f) => { f.requests[6].tries.push(f.requests[6].tries[0]); },
  ]) {
    const data = structuredClone(rows), report = structuredClone(full);
    edit(data, report);
    const result = compute(frame.through, events, data, report);
    assert.equal(result.hits.filter(v => v.field === 'write').length, 0, edit.toString());
  }
  assert.deepEqual(compute(frame.through, events, [...rows, rows[5]]).hits, []);
  assert.deepEqual(compute(frame.through, events.slice(1), rows).hits, []);
  assert.deepEqual(compute(frame.through, events, rows.filter(r => r.seq !== cut.right.seq)).hits, []);
  const noLabel = { ...cut, right: { ...cut.right, text: '12' } };
  assert.equal(localSplitTrail(noLabel, rows, full, events, verified).applicable, false);
});

// Controlled input to the matcher only. Recorded SDK evidence is exercised above.
function fixture(text, file = 'code,amount,origin_line\nAB42,76,176', field = 'content', kind = 'number') {
  const cut = { kind, left: { seq: 11, text: kind === 'identifier' ? 'AB4' : '1' },
    right: { seq: 21, input: 20, q: 2, text: kind === 'identifier' ? '2' : '76,AB42' } };
  const events = [], requests = [], rows = [];
  for (const [q, purpose] of [[1,'summary'],[2,'summary'],[3,'answer']]) {
    const seq = q * 10 - 1, end = seq + 2, isSummary = purpose === 'summary';
    const meta = { runId: 'r', modelCallId: 'c' + q, traceId: 'trace', purpose, compactionId: isSummary ? 'cut' : null };
    events.push({ ...meta, kind: 'model.requested', traceSeq: seq });
    requests.push({ seq, q, purpose, run: 'r', inputs: [], compaction: meta.compactionId,
      tries: [{ id: 'a' + q, source: 'guarded', end, terminal: true, finish: 'stop', dispatches: [{}] }] });
    const saved = { state: 'ended', content: '', reasoning_content: '', inputs: [{ seq: end - 1, body: '{}' }], tools: [] };
    if (q === 2) saved[field] = text;
    if (q === 3) saved.tools.push({ index: 0, name: 'write_file', arguments: JSON.stringify({ path: 'out.csv', content: file }) });
    events.push({ ...meta, kind: 'provider.finished', traceSeq: end, attemptId: 'a' + q,
      fields: { validTerminal: true, contentChars: saved.content.length, opaqueChars: saved.reasoning_content.length } });
    rows.push({ seq: end, purpose, saved, partial: false });
  }
  const effect = { seq: 31, q: 3, slot: 1, effect: 32, receipt: 33, readback: 34, input: 35, boundary: 'forwarded' };
  const report = { through: 40, requests, gaps: [], captured: events.length, summaries: [{ id: 'cut', requests: [1,2] }] };
  return localSplitTrail(cut, rows, report, events, { effects: [effect] });
}

test('never count partial digits, adjacent rows, distant IDs, another rule or a different CSV field', () => {
  const text = 'AB42 176\r\n76\r\nAB42 76.4 5.76\nAB42 CD39 76\nAC42 76\nAB42 ' + ' '.repeat(97) +
    '76\nAB42 776 76X\nAB42 76';
  const r = fixture(text);
  assert.deepEqual(r.hits.map(h => [h.field,h.form,h.line,h.column]), [
    ['content','original',1,undefined], ['content','suffix',8,undefined], ['write','original',2,3],
  ]);
  const csv = '\uFEFFcode,a,b,old_line,new_line\r\nAB42,' + 'x'.repeat(240) + ',b,76,176\r\n';
  const m = fixture('76,AB42', csv, 'reasoning_content');
  assert.deepEqual(m.hits.map(h => [h.field,h.column,h.form]),
    [['reason',undefined,'suffix'], ['write',4,'suffix'], ['write',5,'original']]);
  assert.equal(m.hits[1].readback, 34);
  for (const bad of ['code,amount\nAB42,76', 'code,source_line\nAB42,"76"', 'code,old_line,old_line\nAB42,76,176',
    'code,source_line\nAB42,76\nAB42,76', 'code,source_line\nAB42,76,12', 'a\nAB42,76', 'code,origin_line\nAB42,76\n\n']) {
    assert.deepEqual(fixture('', bad).hits, []);
  }
  const intact = fixture('AB42 AB4 2 AB421', undefined, 'content', 'identifier');
  assert.deepEqual(intact.hits.map(h => [h.field,h.form]), [['content','original'],['write','original']]);
  const max = fixture('AB42 76\n'.repeat(120));
  assert.equal(max.limited, true);
  assert.deepEqual(max.hits, []);
});
