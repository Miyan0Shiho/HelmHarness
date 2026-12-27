import assert from 'node:assert/strict';
import test from 'node:test';
import { checkAttribution, cutFrame, examine, verifyCursor } from './check-replay-evidence.mjs';
import { sdkRecording } from '../trace/local-splits-sdk-fixture.mjs';

test('full reports cannot backdate a lead or borrow earlier evidence first linked after the cursor', () => {
  const x = { code: 'continued', seq: 8, evidence: [4, 5, 11] };
  const full = { anomalies: [x, x] };
  const current = { ...x, evidence: [4, 5] };
  const check = (...anomalies) => checkAttribution(full, { through: 8, anomalies });
  check(current, current);
  assert.throws(() => check(current), /UNSUPPORTED_ALERT_ANCHOR/);
  assert.throws(() => check(current, { ...current, evidence: [4] }), /UNSUPPORTED_ALERT_ANCHOR/);
  assert.throws(() => check(current, { ...current, seq: 9 }), /UNSUPPORTED_ALERT_ANCHOR/);
});

test('a physical prefix cannot contain a future response, totals or unused evidence', () => {
  const source = {
    through: 12, restricted: false,
    data: {
      manifest: { scope: 'session', through: 12, range: { after: 3, before: 13 } },
      overview: { through: 12, rows: 3, totals: 'future_1' },
      events: [
        { traceSeq: 4, kind: 'provider.finished', fields: { version: 'content', state: 'positions', detail: 'shared' } },
        { traceSeq: 7, kind: 'transport.dispatched', fields: {} },
        { traceSeq: 12, kind: 'provider.finished', fields: { version: 'next', state: 'reviewed', detail: 'future_2' } },
      ],
      evidence: [{ version: 'shared', contentVersion: 'content' }, { version: 'future_2', contentVersion: 'next' }],
    },
    local: { 4: { content: 'present' }, 7: { content: 'future_3' }, 12: { content: 'future_4' } },
    recording: { records: [{ seq: 12, payload: 'future_5' }] },
  };
  const cut = cutFrame(source, 7);
  assert.ok(cut.restricted);
  assert.deepEqual(cut.data.overview, {});
  assert.deepEqual(cut.data.manifest.range, { after: 3 });
  assert.deepEqual(cut.data.evidence, [{ version: 'shared', contentVersion: 'content' }]);
  assert.deepEqual(Object.keys(cut.local), ['4']);
  assert.doesNotMatch(JSON.stringify(cut), /future_/);
  source.data.events[0].fields.detail = 'changed';
  source.local[4].content = 'changed';
  assert.equal(cut.local[4].content, 'present');
  assert.equal(cut.data.events[0].fields.detail, 'shared');
  for (const n of [-1, NaN, 1.5, 13]) assert.throws(() => cutFrame(source, n), /INVALID_FRAME/);
  assert.throws(() => cutFrame(cut, 5), /INVALID_FRAME/);
});

test('actual SDK fixture yields identical public and private diagnostics at both sides of each response', async () => {
  const { frame, rows, connections } = await sdkRecording({ writeAfter: true, splitRow: 'legacy' });
  assert.equal(connections, 0);
  assert.equal(rows.length, 8);
  for (const { seq } of rows) {
    const prefix = cutFrame(frame, seq - 1);
    assert.equal(prefix.local[seq], undefined);
    assert.equal(verifyCursor(frame, seq - 1).report.through, seq - 1);
    assert.equal(verifyCursor(frame, seq).report.through, seq);
  }
  const all = examine(frame, frame.through);
  assert.equal(all.splits.splits.length, 1);
  assert.ok(all.revisions.covered > 0);
  assert.ok(all.trails.some(t => t.hits.some(h => h.field === 'write')));
  const outputs = Object.fromEntries(rows.map(({ seq, saved: { inputs, ...saved } }) => [seq, saved]));
  for (const local of [outputs, undefined]) {
    const partial = examine({ ...frame, local }, frame.through);
    assert.deepEqual(partial.report, all.report);
    assert.equal(partial.revisions.covered, 0);
    assert.equal(partial.splits.splits.length, 0);
    assert.equal(partial.citations.mismatches.length, 0);
    assert.equal(partial.tables.covered, 0);
    assert.deepEqual(partial.trails, []);
  }
});
