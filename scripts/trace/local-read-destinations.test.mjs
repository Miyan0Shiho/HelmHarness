import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { diagnose } from './diagnose.mjs';
import { localInputHistory, inputHistoryRange } from './local-input-history.mjs';
import { localReadDestinations, readDestinationRange } from './local-read-destinations.mjs';
import { localSplits } from './local-splits.mjs';
import { sdkRecording } from './local-splits-sdk-fixture.mjs';

const embedded = runInNewContext('(' + localReadDestinations.toString() + ')');
function analyse(frame, rows, through = frame.through) {
  const report = diagnose(frame.data, through), events = frame.data.events.filter(e => e.traceSeq <= through);
  const visible = rows.filter(r => r.seq <= through);
  const history = localInputHistory(visible, report, events);
  const splits = localSplits(visible, report, events, true);
  const routes = localReadDestinations(history, splits, report, events);
  const visibleRange = inputHistoryRange(history, 1, 1);
  const tally = readDestinationRange(routes, visibleRange);
  const check = embedded(history, splits, report, frame.data.events);
  assert.equal(JSON.stringify(routes), JSON.stringify(check));
  return { tally, routes, history, splits, report, events };
}

test('a later summary does not erase direct receipt delivery or count as a new read', async () => {
  const { frame, rows, connections } = await sdkRecording({ splitRow: 'legacy', writeAfter: true });
  assert.equal(connections, 0);
  const { report, tally, routes, history } = analyse(frame, rows);
  assert.equal(tally.rows.length, 2);
  assert.equal(tally.both, 2);
  assert.equal(tally.answersFirst, 2);
  assert.equal(tally.summariesFirst, 0);
  assert.equal(tally.multiple, 1);
  assert.deepEqual(readDestinationRange(routes, inputHistoryRange(history, 2, 6)).rows, []);
  assert.doesNotMatch(JSON.stringify(routes), /TOOL RESULT|CD202|\.csv|tool_call_id|reasoning_content/);
  const inputs = ({ q, position }) => JSON.parse(frame.local[report.requests[q - 1].tries[0].end]
    .inputs[0].body).messages[position - 1];
  for (const d of tally.rows) {
    assert.equal(d.answer.q, 2);
    assert.equal(d.answer.boundary, 'sdk');
    assert.equal(d.summary.boundary, 'sdk');
    const value = inputs(d.answer);
    const slices = d.summary.pieces.map(p => {
      const summary = inputs(p);
      assert.equal(summary.role, 'user');
      assert.equal(report.requests[p.q - 1].wire, p.wire);
      return summary.content.slice(p.from, p.to);
    });
    assert.equal(value.role, 'tool');
    assert.equal(slices.join(''), value.content);
    assert.equal(d.length, value.content.length);
  }
  const a = tally.rows[0];
  assert.deepEqual(a.summary.pieces.map(p => p.q), [5, 6]);
  const before = n => analyse(frame, rows, n).tally;
  assert.equal(before(a.source - 1).rows.length, 0);
  assert.equal(before(a.source).unknown, 1);
  assert.equal(before(report.requests[1].tries[0].end - 1).unknown, 2);
  assert.equal(before(report.requests[1].tries[0].end).answerOnly, 2);
  assert.equal(before(report.requests[5].tries[0].end - 1).both, 0);
  assert.equal(before(report.requests[5].tries[0].end).both, 2);
});

test('missing inputs, clipped sources and mismatched read identities cannot borrow another path', async () => {
  const { frame, rows } = await sdkRecording({ splitRow: 'lines', existing: true });
  const { history, splits, report, events, tally } = analyse(frame, rows);
  assert.equal(tally.both, 2);
  const withoutInput = rows.map(r => ({ ...r, saved: { ...r.saved, inputs: [] } }));
  assert.equal(analyse(frame, withoutInput).routes.reads.length, 0);
  // With a pre-existing journal, this unit covers three input segments.
  // Withhold only the middle one. The next complete source remains usable.
  const first = tally.rows[0].summary;
  assert.equal(first.pieces.length, 3);
  const middle = rows.filter(r => r.seq !== report.requests[first.pieces[1].q - 1].tries[0].end);
  assert.equal(analyse(frame, middle).tally.both, 1);
  const missing = rows.filter(r => r.seq !== report.requests[first.last - 1].tries[0].end);
  assert.equal(analyse(frame, missing).tally.answerOnly, 2);
  const read = tally.rows[0];
  const summary = splits.receipts.find(v => v.source === read.source);
  const restrict = mutator => {
    const b = structuredClone({ history, splits, report, events });
    mutator(b);
    return localReadDestinations(b.history, b.splits, b.report, b.events);
  };
  for (const change of [
    a => { a.journalResult++; }, a => { a.pathId = 'other'; }, a => { a.entered = null; },
    a => { a.content = 'different'; }, a => { a.child = true; }, a => { a.originQ = 2; },
    a => { a.read.exactUtf8 = false; }, a => { a.read.coverage = 'selection'; }, a => { a.error = true; },
  ]) {
    const result = restrict(b => change(b.report.actions[read.action - 1]));
    assert.equal(result.reads.length, 1);
    assert.equal(result.reads[0].source, tally.rows[1].source);
  }
  for (const change of [
    s => { s.pieces[0].wire--; }, s => { s.pieces[0].from++; },
    s => { s.render = s.source; }, s => { s.pieces.pop(); },
  ]) {
    const r = restrict(b => change(b.splits.receipts.find(v => v.source === read.source)));
    assert.equal(r.reads[0].summary, null);
    assert.equal(r.reads[0].answer.q, 2);
  }
  for (const kind of ['tool.executing', 'tool.returned', 'journal.link']) {
    const r = restrict(b => {
      const a = b.report.actions[read.action - 1];
      const seq = kind === 'tool.executing' ? a.entered : kind === 'tool.returned' ? a.returned : a.observedAt;
      b.events.find(e => e.traceSeq === seq).fields.tool = 'other';
    });
    assert.equal(r.reads.length, 1);
    assert.equal(r.reads[0].source, tally.rows[1].source);
  }
  const shortened = structuredClone(frame);
  const event = shortened.data.events.find(e => e.traceSeq === summary.render);
  event.fields.sources.find(s => s.historyIndex === summary.historyIndex).omitted = [[0, 2]];
  assert.equal(analyse(shortened, rows).tally.both, 1);
  const gap = restrict(b => { b.events[0].kind = 'capture.gap'; });
  assert.equal(gap.incomplete, true);
  assert.equal(readDestinationRange(gap, inputHistoryRange(history, 1, 1)), null);
});
