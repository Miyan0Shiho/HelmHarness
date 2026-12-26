import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnose } from './diagnose.mjs';
import { localCitations } from './local-citations.mjs';
import { localSplits } from './local-splits.mjs';
import { localTables } from './local-tables.mjs';
import { sdkRecording } from './local-splits-sdk-fixture.mjs';

function inspect(rows, report, events) {
  const t = localTables(rows, report, events), c = localCitations(rows, report, events);
  const s = localSplits(rows, report, events);
  return { files: t.covered, mentions: t.groups[0]?.mentions.length ?? 0,
    citations: c.mismatches.map(m => m.kind), splits: s.splits.length };
}

function timeline(frame, report, rows) {
  const events = frame.data.events, [, proposal, answer, , , , right] = report.requests;
  const cuts = report.requests.flatMap(q => [q.seq, q.wire, q.tries[0].end, q.delivery?.assistant]).filter(Boolean);
  for (const seq of [...cuts, frame.through]) {
    const before = diagnose(frame.data, seq);
    const evidence = inspect(rows, before, events);
    const expected = {
      files: seq >= proposal.delivery.terminal ? 2 : 0, mentions: seq >= answer.delivery.assistant ? 1 : 0,
      citations: seq < proposal.delivery.assistant ? [] : seq < answer.delivery.assistant ? ['write_file'] : ['write_file', 'answer'],
      splits: seq >= right.tries[0].end ? 1 : 0,
    };
    assert.deepEqual(evidence, expected, '#' + seq);
    const prefix = { ...frame.data, events: events.filter(e => e.traceSeq <= seq) };
    assert.deepEqual(inspect(rows.filter(r => r.seq <= seq), diagnose(prefix, seq), prefix.events), evidence);
  }
}

test('the SDK sees physical counts but the complete bodies still end with LF and CRLF', async () => {
  const { frame, rows, connections } = await sdkRecording({ trailingTerminators: true });
  assert.equal(connections, 0);
  const report = diagnose(frame.data, frame.through);
  const reads = report.actions.filter(a => a.tool === 'read_file').map(a => a.read);
  assert.deepEqual(reads.map(r => [r.headerMode, r.coverage, r.lines, r.physicalLines, r.endsWithLf, r.lastPhysicalLineEmpty]),
    [['physical','whole',3,2,true,false], ['physical','whole',4,3,true,false]]);
  const input = rows[1].saved.inputs[0];
  assert.equal(input.source, 'sdk');
  const messages = JSON.parse(input.body).messages.filter(m => m.role === 'tool');
  assert.equal(messages.length, 2);
  assert.equal(messages[0].content, 'vol-01.csv — lines 1-2 of 2\nsource_line,code,value\n812,CD202,'
    + 'x'.repeat(1100) + ':812:' + 'y'.repeat(385) + '\n');
  assert.equal(messages[1].content, 'vol-02.csv — lines 1-3 of 3\nsource_line,code,value\n824,CD233,y\n825,CD244,z\r\n');
  const { files, mentions, citations } = inspect(rows, report, frame.data.events);
  assert.deepEqual({ files, mentions, citations }, { files: 2, mentions: 1, citations: ['write_file','answer'] });
});

test('ordinary SDK recording proves a three-part source and keeps tables, proposals and answers at their own cursors', async () => {
  const { frame, trace, rows, calls, connections, written, shortenedOnDisk } = await sdkRecording({ writeAfter: true });
  const events = frame.data.events, report = diagnose(frame.data, frame.through);
  assert.equal(connections, 0);
  assert.equal(calls, 9);
  assert.equal(rows.length, calls);
  assert.ok(written);
  assert.ok(rows.every(r => r.saved?.inputs?.length === 1 && r.saved.inputs[0].source === 'sdk'));
  assert.ok(report.requests.every(q => q.origin === 'sdk' && q.tries[0].source === 'official'));
  assert.ok(!events.some(e => e.kind === 'transport.forwarded'));
  for (const value of [trace, frame.data, report]) {
    const json = JSON.stringify(value);
    assert.ok(!['offline-fixture-only', 'vol-01.csv', 'CD202', 'x'.repeat(100)].some(s => json.includes(s)));
  }

  const [, , , , first, left, right] = report.requests;
  const values = localSplits(rows, report, events);
  assert.equal(values.checked, 2);
  assert.equal(values.gaps, 0);
  assert.equal(values.skipped, 0);
  assert.equal(values.splits.length, 1);
  const [hit] = values.splits;
  assert.equal(hit.source, report.actions[0].observedAt);
  assert.equal(hit.historyIndex, 2);
  assert.equal(hit.reference, null);
  assert.equal(hit.coverage.count, 3);
  assert.equal(hit.coverage.first.seq, first.tries[0].end);
  assert.equal(hit.coverage.last.seq, right.tries[0].end);
  assert.equal(hit.left.text, '8');
  assert.equal(hit.right.text, '12');
  // This later mistake is scripted. Establish the emission, proposal and
  // verified disk effect separately. A split cannot explain its cause.
  const write = report.actions.find(a => a.originQ === 8 && a.tool === 'write_file');
  assert.ok(hit.coverage.last.seq < write.seq && write.seq < write.entered
    && write.entered < write.returned && write.returned < write.observedAt);
  assert.equal(write.execution, 'returned');
  assert.equal(write.error, false);
  assert.ok(shortenedOnDisk);
  const proposal = frame.local[report.requests[7].delivery.terminal].tools[0];
  assert.equal(JSON.parse(proposal.arguments).content, 'source_line,code\n12,CD202');
  for (const [q, side] of [[left, hit.left], [right, hit.right]]) {
    assert.equal(side.q, q.q);
    assert.equal(side.seq, q.tries[0].end);
    assert.equal(side.input, q.wire);
    assert.equal(side.boundary, 'sdk');
    assert.equal(side.position, 1);
    const span = events.find(e => e.traceSeq === side.segment).fields.spans[0];
    const edge = q === left ? 1 : 0;
    assert.equal(side.offset, span.to[edge]);
    assert.equal(hit.offset, span.from[edge]);
    const input = frame.local[side.seq].inputs[0];
    const text = JSON.parse(input.body).messages[side.position].content;
    const start = side.offset - (edge ? side.text.length : 0);
    assert.equal(text.slice(start, start + side.text.length), side.text);
  }

  timeline(frame, report, rows);
  for (const removed of [first, left, right]) {
    const partial = rows.filter(row => row.seq !== removed.tries[0].end);
    assert.deepEqual(localSplits(partial, report, events).splits, []);
  }
});

test('a fixed wrong answer cannot imply an input cut, even when both arms save it to disk', async () => {
  const old = await sdkRecording({ writeAfter: true, splitRow: 'legacy' });
  const current = await sdkRecording({ writeAfter: true, splitRow: 'lines' });
  const inspect = sample => {
    const { frame, rows, calls, connections, shortenedOnDisk } = sample;
    assert.equal(connections, 0);
    assert.equal(calls, 8);
    assert.equal(shortenedOnDisk, true);
    const report = diagnose(frame.data, frame.through);
    const cuts = localSplits(rows, report, frame.data.events);
    assert.equal(cuts.checked, 1);
    assert.equal(cuts.gaps, 0);
    const [a, b] = rows.slice(4, 6).map(r => JSON.parse(r.saved.inputs[0].body).messages[1].content);
    const ends = frame.data.events.filter(e => e.kind === 'context.segment' && e.fields.stage === 'segment')
      .map(e => e.fields.recordEnd);
    return { a, b, cuts: cuts.splits, ends };
  };
  const a = inspect(old), b = inspect(current);
  assert.deepEqual(a.cuts.map(c => [c.left.text, c.right.text]), [['8', '12,CD202']]);
  assert.deepEqual(b.cuts, []);
  const boundary = a.cuts[0];
  const before = boundary.left.offset - 1, after = boundary.right.offset;
  assert.equal(a.a.slice(0, before) + a.a.slice(before + 1), b.a);
  // Compare the complete recorded transcript separately from the host's
  // instruction. The legacy arm has no footer in either segment.
  const transcript = a.b.slice(0, after) + '8' + a.b.slice(after);
  assert.deepEqual(a.ends, [undefined, undefined]);
  assert.deepEqual(b.ends, [{ state: 'no_room', offset: b.a.length, tokens: 0 },
    { state: 'guided', offset: transcript.length, tokens: 69 }]);
  assert.equal(b.b.slice(0, b.ends[1].offset), transcript);
  assert.equal(b.b.slice(b.ends[1].offset), '\n\n[End of recorded data. Return a brief factual handoff in your own words. '
    + 'Keep exact IDs and source locations, confirmed effects, denials and unresolved questions. '
    + 'A proposal alone proves no execution. Do not continue the task, simulate actions or reproduce a tool transcript.]');
  assert.equal(old.rows[6].saved.tools[0].arguments, current.rows[6].saved.tools[0].arguments);
});

test('an existing session keeps absolute indices and refuses an unverified missing prefix', async () => {
  const { frame, rows, trace, connections, calls } = await sdkRecording({ existing: true });
  assert.equal(connections, 0);
  assert.equal(calls, 8);
  assert.equal(rows.length, 7);
  const full = diagnose(trace);
  const [source] = localSplits(rows, full, trace.events).splits;
  assert.equal(source.historyIndex, 4);
  assert.equal(source.source, full.actions[0].observedAt);
  assert.deepEqual(inspect(rows, full, trace.events), {
    files: 2, mentions: 1, citations: ['write_file', 'answer'], splits: 1,
  });

  const { events } = frame.data, actual = diagnose(frame.data, frame.through);
  assert.deepEqual(frame.data.manifest.range, { after: events[0].traceSeq - 1 });
  assert.ok(!frame.local[full.requests[0].tries[0].end]);
  assert.ok(actual.requests[0].inputs.every(m => !m.historyOffset));
  assert.equal(actual.requests[1].inputs.filter(m => m.kind === 'outside_recording').length, 2);
  const [hit] = localSplits(rows, actual, events).splits;
  assert.equal(hit.historyOffset, 2);
  assert.equal(hit.source, source.source);
  assert.equal(hit.historyIndex, source.historyIndex);
  assert.equal(hit.left.input, source.left.input);
  assert.equal(hit.right.input, source.right.input);
  assert.equal(hit.offset, source.offset);
  timeline(frame, actual, rows);

  for (const invalidate of [
    m => { delete m.historyOffset; },
    m => { m.historyOffset++; },
    m => { m.source++; },
    m => { m.history--; },
    m => { m.kind = 'unique_version'; },
    m => { m.budget = null; },
  ]) {
    const modified = structuredClone(actual);
    for (const q of modified.requests) for (const m of q.inputs) if (m.source === hit.source) invalidate(m);
    assert.deepEqual(localSplits(rows, modified, events).splits, []);
  }
  const broken = structuredClone(frame.data);
  broken.events.find(e => e.kind === 'context.budget').fields.historyCandidates++;
  assert.deepEqual(localSplits(rows, diagnose(broken, frame.through), broken.events).splits, []);

  // Older books have no explicit initial waterline. Even if exactly one
  // version matches, never reconstruct an offset from this coincidence.
  const window = structuredClone(frame.data);
  delete window.manifest.range;
  const report = diagnose(window, frame.through);
  assert.ok(report.gaps.includes('window'));
  assert.ok(window.events[0].traceSeq > 1);
  assert.deepEqual(localSplits(rows, report, window.events).splits, []);
});

test('the same real service run without input opt-in cannot reveal a joined fragment or CSV evidence', async () => {
  const { frame, rows, calls, connections } = await sdkRecording({ includeInputs: false });
  assert.equal(connections, 0);
  assert.equal(calls, 7);
  assert.equal(rows.length, calls);
  assert.ok(rows.every(r => r.saved && r.saved.inputs === undefined));
  assert.deepEqual(inspect(rows, diagnose(frame.data, frame.through), frame.data.events), {
    files: 0, mentions: 0, citations: [], splits: 0,
  });
});
