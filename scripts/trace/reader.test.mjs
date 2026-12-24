import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { asLines, readExport, sha, verify } from './format.mjs';
import { diagnose } from './diagnose.mjs';

const ref = n => 'h_' + n.toString(16).padStart(32, '0');
const catalog = { version: ref(1), markers: [{ label: 'CHECK', chars: 5, literalId: ref(2) }], tags: [] };
const detail = { version: ref(3), contentVersion: ref(4), tags: [{ label: 'CHECK', start: 0, end: 5 }] };
const hit = { version: ref(4), catalog: ref(1), chars: 5, state: 'positions', detail: ref(3) };
const miss = { version: ref(5), catalog: ref(1), chars: 10, state: 'redacted' };
function sample(inputs = [hit, miss, hit], evidence = [catalog, detail]) {
  const events = inputs.map((content, i) => ({
    traceSeq: 3 * i + 1, traceId: ref(10), eventId: ref(i + 20), schemaVersion: 1,
    step: i, purpose: 'answer', runId: ref(11), kind: 'model.requested', modelCallId: ref(100 + i),
    fields: { messages: [{ role: 'user', content }] },
  }));
  const through = events.at(-1).traceSeq;
  const overview = { traceId: ref(10), through, rows: events.length, gaps: [], schemaVersion: 1, overall: {
    modelCalls: events.length, attempts: 0, dispatches: 0, terminals: 0, pending: 0,
    settled: 0, totalTokens: 0, provisionalTokens: 0,
  } };
  const text = JSON.stringify({ overview, events, evidence });
  return { manifest: { format: 'helmharness-trace', schemaVersion: 1, through, scope: 'session',
    includesRawProtocol: false, untrustedData: true, size: Buffer.byteLength(text), sha256: sha(text) }, overview, events, evidence };
}

test('JSONL round trip preserves the original digest, missing pages and tampered fields fail closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hh-reader-'));
  try {
    const bundle = sample(), path = join(dir, 'a.jsonl');
    const lines = asLines(bundle);
    writeFileSync(path, lines);
    assert.deepEqual(readExport(path).bundle, bundle);
    writeFileSync(path, lines.split('\n').filter((_, i) => i !== 2).join('\n'));
    assert.throws(() => readExport(path), /INTEGRITY/);
    const tampered = sample();
    tampered.events[0].traceSeq = 2;
    assert.throws(() => verify(tampered), /INTEGRITY/);
    const bad = sample();
    bad.events[2].traceSeq = 1;
    const { overview, events, evidence } = bad;
    bad.manifest.sha256 = sha(JSON.stringify({ overview, events, evidence }));
    assert.throws(() => verify(bad), /UNORDERED/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a non-contiguous global cursor is valid and forward-only analysis cannot see a future recovery', () => {
  const bundle = sample();
  verify(bundle);
  const all = diagnose(bundle);
  assert.deepEqual(all.gaps, []);
  assert.deepEqual(all.markers[0].spans.map(span => span.transition), ['seen', 'lost', 'restored']);
  const limited = diagnose(bundle, 4);
  assert.equal(limited.partial, true);
  assert.equal(limited.totals.modelCalls, 2);
  assert.equal(limited.markers[0].spans.at(-1).transition, 'lost');
  assert.equal(limited.requests.length, 2);
  assert.equal(diagnose(bundle, 0).markers.length, 0);
});

test('unreviewed, expired, clipped or redefined labels never imply absence', () => {
  const unreviewed = { version: ref(6), state: 'not_captured', chars: 12 };
  const clipped = { ...hit, state: 'truncated', detail: ref(7) };
  const data = sample([hit, unreviewed, clipped], [catalog, detail,
    { version: ref(7), contentVersion: hit.version, tags: [], clipped: true }]);
  assert.deepEqual(diagnose(data).markers[0].spans.map(s => s.status), ['seen', 'unknown']);
  assert.equal(diagnose(sample([miss], [])).reviewed, 0);
  const redefined = sample([hit, miss], [catalog, detail,
    { ...catalog, version: ref(9), markers: [{ ...catalog.markers[0], literalId: ref(8) }] }]);
  assert.ok(diagnose(redefined).gaps.includes('redefined_marker'));
  assert.equal(diagnose(redefined).reviewed, 0);
  assert.equal(diagnose(sample([hit], [catalog])).markers[0].spans[0].status, 'unknown');
});

test('a full presence pass can prove absence while clipped ranges still remain partial', () => {
  const clipped = { ...hit, state: 'truncated', detail: ref(7) };
  const index = { ...catalog, markers: [...catalog.markers, { label: 'MISS', chars: 5, literalId: ref(90) }] };
  const entry = { ...detail, version: ref(7), clipped: true };
  const a = diagnose(sample([clipped], [index, entry]));
  const b = diagnose(sample([clipped], [index, { ...entry, completePresence: true }]));
  assert.deepEqual(a.requests[0].unavailable, ['MISS']);
  assert.deepEqual(b.requests[0].unavailable, []);
  assert.ok(b.gaps.includes('position_limit'));
  assert.equal(b.markers[1].spans[0].status, 'absent');
});

test('changing tool labels or approval events cannot fabricate an executed change', () => {
  const a = diagnose(sample());
  assert.equal(a.counts.executed, 0);
  assert.equal(a.counts.effects, 0);
  const b = sample();
  b.events[0].fields = { type: 'message.assistant', calls: [{ call: 'c', tool: 'write_file', arguments: hit }] };
  b.events[1].fields = { type: 'approval.requested', call: 'c', approval: 'a' };
  b.events[2].fields = { type: 'approval.resolved', approval: 'a', decision: 'approved' };
  for (const row of b.events) row.kind = 'journal.link';
  const report = diagnose(b);
  assert.equal(report.actions[0].approval, 'approved');
  assert.equal(report.actions[0].execution, 'unknown');
  assert.equal(report.actions[0].disk, 'unknown');
  assert.ok(report.gaps.includes('ledger_inconsistent'));
});

test('an exact receipt match needs no plaintext or markers and never crosses a call ID', () => {
  const receipt = { version: ref(41), state: 'not_captured', chars: 30, bytes: 30 };
  const b = sample([miss, miss, miss, miss, miss], []);
  const [proposal, prepare, result, wrong, correct] = b.events;
  for (const event of [proposal, result]) event.kind = 'journal.link';
  proposal.fields = { type: 'message.assistant', calls: [{ call: ref(40), tool: 'read_file', arguments: miss }] };
  prepare.kind = 'tool.decision';
  prepare.fields = { stage: 'prepare', path: miss, call: ref(40) };
  result.fields = { type: 'tool.finished', role: 'tool', call: ref(40), error: false, content: receipt };
  wrong.fields.messages = [{ role: 'tool', call: ref(42), content: receipt }];
  correct.fields.messages = [{ role: 'tool', call: ref(40), content: receipt }];
  const a = diagnose(b).actions[0];
  assert.equal(a.nextReceiptQ, 2);
  assert.equal(a.nextReceiptBoundary, 'projection');
  assert.equal(a.nextMatchedMarkerQ, null);
  assert.equal(a.pathSource, 'prepared');
  assert.equal(a.disk, 'unknown');
  assert.equal(diagnose(b, wrong.traceSeq).actions[0].nextReceiptQ, null);
});
