import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { diagnose } from './diagnose.mjs';
import { localInputHistory } from './local-input-history.mjs';
import { localReadDestinations } from './local-read-destinations.mjs';
import { localReadCounts } from './local-read-counts.mjs';
import { wholeReadBody } from './local-read-receipt.mjs';
import { localSplits } from './local-splits.mjs';
import { sdkRecording } from './local-splits-sdk-fixture.mjs';

const embedded = runInNewContext(wholeReadBody.toString() + '\n(' + localReadCounts.toString() + ')', { TextEncoder });

function inputs({ frame, rows }, through = frame.through) {
  const events = frame.data.events;
  const report = diagnose(frame.data, through);
  const history = localInputHistory(rows, report, events);
  const routes = localReadDestinations(history, localSplits(rows, report, events, true), report, events);
  return { routes, history, rows, report, events };
}
function verify({ routes, history, rows, report, events }) {
  const args = [routes, history, rows, report, events];
  const result = localReadCounts(...args);
  assert.equal(JSON.stringify(embedded(...args)), JSON.stringify(result));
  assert.doesNotMatch(JSON.stringify(result), /vol-|\.csv|CD202|112,|reasoning_content|PRIVATE/);
  return result;
}

// Deliberately edit only in-memory fixtures. Use the historic count, keep the
// body unchanged, and supply known text at the two direct destinations.
function past(original) {
  const ctx = structuredClone(original);
  const { rows, routes, report, events } = ctx;
  const target = routes.reads[1];
  const action = report.actions[target.action - 1];
  delete action.read.headerMode;
  delete events.find(e => e.traceSeq === action.returned).fields.read.headerMode;
  for (const row of rows) {
    const input = row.saved.inputs[0];
    input.body = input.body.replace('vol-02.csv — lines 1-3 of 3', 'vol-02.csv — lines 1-4 of 4');
  }
  function replace(q, key, text) {
    const row = rows[q - 1];
    row.saved[key] = text;
    const end = events.find(e => e.traceSeq === row.seq);
    end.fields[key === 'content' ? 'contentChars' : 'opaqueChars'] = text.length;
  }
  replace(target.answer.q, 'reasoning_content', 'PRIVATE vol-02.csv 有 4 行，需核对。');
  replace(target.summary.last, 'content', 'vol-02.csv read back 4 lines, 3 physical.');
  replace(target.summary.last, 'reasoning_content', 'vol-02.csv has 3 lines');
  return { ctx, target, action, replace };
}

test('SDK receipts with LF and CRLF, a cross-segment source and a historic header with output leads', async () => {
  const recording = await sdkRecording({ trailingTerminators: true });
  assert.equal(recording.connections, 0);
  const now = inputs(recording);
  assert(now.routes.reads[0].summary.pieces.length > 1);
  assert.deepEqual(verify(now).checks.map(c => [c.physical, c.printed, c.lf, c.blank, c.near.length]),
    [[2, 2, true, false, 0], [3, 3, true, false, 0]]);
  const { ctx, target, replace } = past(now);
  const earlier = ctx.routes.reads[0];
  const firstRead = ctx.report.actions[earlier.action - 1];
  delete firstRead.read.headerMode;
  delete ctx.events.find(e => e.traceSeq === firstRead.returned).fields.read.headerMode;
  for (const row of ctx.rows) {
    const input = row.saved.inputs[0];
    input.body = input.body.replace('vol-01.csv — lines 1-2 of 2', 'vol-01.csv — lines 1-3 of 3');
  }
  replace(earlier.summary.first, 'content', 'vol-01.csv has 3 lines.');
  replace(earlier.summary.first + 1, 'content', 'vol-01.csv has 3 lines.');
  const data = verify(ctx), old = data.checks[1];
  const later = target.summary.pieces[0].q;
  assert(later > earlier.summary.first);
  target.summary.first = earlier.summary.first; // Only the render prefix, no bytes of the second receipt.
  assert.deepEqual(verify(ctx).checks[1], old);
  assert.deepEqual(data.checks[0].near.map(n => n.q), [earlier.summary.first]);
  assert.equal(old.printed, 4);
  assert.equal(old.physical, 3);
  assert.equal(old.blank, false);
  assert.deepEqual(old.near.map(h => [h.q, h.reason, h.number]), [
    [target.answer.q, true, 4], [target.summary.last, false, 4], [target.summary.last, true, 3],
  ]);
  for (const hit of old.near) {
    const value = ctx.rows[hit.q - 1].saved[hit.reason ? 'reasoning_content' : 'content'];
    assert(value.startsWith('vol-02.csv', hit.pathOffset));
    assert.equal(value.slice(hit.offset, hit.offset + hit.length), hit.number + (hit.q === 2 ? ' 行' : ' lines'));
  }
  const early = inputs(recording, ctx.rows[target.summary.last - 1].seq - 1);
  assert.equal(verify(early).checks[1].near.length, 0);
  // A stale, later association is never allowed to pull future text across the cursor.
  ctx.report.through = early.report.through;
  ctx.report.captured = early.report.captured;
  assert(!verify(ctx).checks.some(c => c.near.some(h => h.q === target.summary.last)));
});

test('a different path, partial proof or merely similar number cannot create a finding', async () => {
  const now = inputs(await sdkRecording({ trailingTerminators: true }));
  const { ctx, target, replace } = past(now);
  const other = 'vol-02.csvx 4 lines, wrong/vol-02.csv 4 lines\nvol-02.csv\n4 lines. '
    + 'vol-02.csv: 14 lines, 4 records, 1.4 lines. ' + ' '.repeat(195) + '4 lines. '
    + ['vol-02.csv 读过了，b.csv 4 行', '前vol-02.csv 4 行', 'vol-02.csv 第 4 行', 'vol-02.csv 2-4行',
      'vol-02.csv X4 lines', 'vol-02.csv\u2028 4 行', 'vol-02.csv 004 行', 'vol-02.csv: +4 行',
      'vol-02.csv ok. Something else has 4 lines', 'vol-02.csv 4 行号',
      'vol-02.csv 第2/4行', 'vol-02.csv 文件 2 / 4 行', 'vol-02.csv 第2、4行'].join('\n');
  replace(target.answer.q, 'reasoning_content', other);
  replace(target.summary.last, 'content', other);
  replace(target.summary.last, 'reasoning_content', other);
  assert.deepEqual(verify(ctx).checks[1].near, []);
  for (const [q, ending] of [[target.answer.q, 'length'], [target.summary.last, 'content_filter']]) {
    const mixed = past(now).ctx;
    const r = mixed.rows[q - 1];
    r.partial = ending === 'length';
    mixed.report.requests[q - 1].tries[0].finish = ending;
    mixed.events.find(e => e.traceSeq === r.seq).fields.finish = ending;
    const result = verify(mixed).checks[1];
    assert(result.near.length && result.near.every(h => h.q !== q));
  }
  for (const edit of [
    v => { v.ctx.rows[0].saved.tools[1].arguments = '{"path":"vol-03.csv"}'; },
    v => { v.ctx.rows[0].saved.tools[1].id = 'unrelated'; },
    v => { v.ctx.rows[0].saved.tools[0].index = 1; },
    v => { v.ctx.events.find(e => e.traceSeq === v.ctx.rows[0].seq).fields.slots[0].index = 1; },
    v => { v.ctx.report.requests[1].tries[0].finish = 'content_filter'; },
    v => { v.ctx.events.find(e => e.traceSeq === v.ctx.rows[1].seq).fields.finish = null; },
    v => { v.action.read.headerMode = 'physical'; },
    v => { v.ctx.report.requests[1].tries[0].source = 'unattributed'; },
    v => { v.ctx.rows[v.target.answer.q - 1].saved.inputs[0].body =
      v.ctx.rows[v.target.answer.q - 1].saved.inputs[0].body.replace('1-4 of 4', '1-3 of 3'); },
    v => { v.target.summary.pieces[0].from++; },
    v => { v.action.read.exactUtf8 = false; },
    v => { v.ctx.events[0].kind = 'capture.gap'; },
    v => { v.ctx.rows.push(v.ctx.rows[0]); },
  ]) {
    const broken = past(now);
    edit(broken);
    assert(!verify(broken.ctx).checks.some(v => v.source === broken.target.source));
  }
});
