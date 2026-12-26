import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { verifyPrediction } from './review-verify.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const usage = { promptTokens: 8, completionTokens: 2, totalTokens: 10 };
function fixture(form = 'decision') {
  const detached = form === 'decision', memory = form === 'memory';
  const trace = { manifest: { scope: 'session' }, overview: { gaps: detached ? ['legacy'] : [] }, events: [] };
  const p = { gaps: [...trace.overview.gaps], partial: false, phases: [], approvals: [], writes: [],
    calls: detached ? 1 : 2, reads: [], summaries: [], sources: [], signals: [] };
  const actual = { stopped: null, calls: [] };
  if (detached) Object.assign(actual, { pairedWith: digest('input'), change: 'observed', toolsExecuted: 0 });
  else Object.assign(actual, { phases: [], approvals: [], ...(memory ? {} : { duplicate: null }) });
  for (let q = 1; q <= p.calls; q++) {
    const runId = detached ? null : 'run-' + q, tool = 'read_file';
    const base = { traceId: 'trace', runId, purpose: 'answer', modelCallId: 'call-' + q };
    const add = (kind, fields = {}) => trace.events.push({ ...base, kind, fields, traceSeq: trace.events.length + 1 });
    if (!detached) {
      add('journal.link', { type: 'run.status' });
      add('context.sources', { sources: [{ kind: 'memory', selection: 'included', memory: {} }] });
    }
    const seq = add('model.requested', { tools: [{ tool }] });
    base.attemptId = '00000000-0000-0000-0000-00000000000' + q;
    add('provider.attempted');
    base.dispatchId = 'dispatch-' + q;
    add('transport.dispatched');
    add('transport.forwarded', { route: 'guarded' });
    const finish = detached ? 'tool_calls' : 'stop';
    const end = add('provider.finished', { validTerminal: true, status: 200, usageState: 'settled',
      finish, usage: { ...usage }, output: { calls: [{ tool }] } });
    p.sources.push({ q, seq, end, phase: detached ? 0 : q, run: runId, purpose: 'answer', valid: true,
      source: 'guarded', forwarded: true, finish, usage: { ...usage } });
    actual.calls.push({ status: 200, finishReason: finish, usage: { ...usage } });
    if (!detached) {
      const entry = add('tool.executing', { tool });
      const completion = add('tool.returned', { tool });
      add('journal.link', { type: 'tool.finished', error: false, tool });
      p.reads.push({ entry, completion, phase: q });
      const phase = { phase: q, status: 'completed', finalText: 'PRIVATE', q };
      const files = memory ? {} : { 'PRIVATE.md': 'private content' };
      p.phases.push({ ...phase, files });
      actual.phases.push({ ...phase, ...(memory ? {} : { files: { ...files } }) });
    }
  }
  return { trace, p, actual };
}

// Exercise the public two-pass API with small synthetic sealed copies.
function verify(t, { trace, p, actual }, omit = false) {
  const root = mkdtempSync(join(tmpdir(), 'hh-verify-forms-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const isolated = join(root, 'isolated'), dir = join(root, 'study'), checksum = {};
  for (const base of [isolated, dir]) mkdirSync(join(base, 'local-only'), { recursive: true });
  const store = (path, content) => {
    checksum[path] = digest(content);
    for (const base of [isolated, dir]) writeFileSync(join(base, path), content);
  };
  p.through = trace.manifest.through = trace.overview.rows = trace.events.length;
  store('trace.json', JSON.stringify(trace));
  for (const [i,e] of trace.events.filter(e => e.kind === 'provider.finished').entries()) {
    if (!omit) store(join('local-only', e.attemptId + '.jsonl'), '{}');
    store(join('local-only', 'input-' + (i+1) + '.json'), '{}');
  }
  const bytes = JSON.stringify(p), seal = { digest: digest(bytes), checksum };
  writeFileSync(join(isolated, 'private-prediction.json'), bytes);
  writeFileSync(join(isolated, 'seal.json'), JSON.stringify(seal));
  writeFileSync(join(dir, 'local-only', 'result.json'), JSON.stringify(actual));
  const result = verifyPrediction(dir, isolated, seal.digest);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|private content/);
  return result;
}

test('snapshot sessions retain their old item totals and keep changed file names private', t => {
  const x = fixture('phases'), r = verify(t, x);
  assert.deepEqual([r.form, r.total, r.matched, r.files, r.fileMatches], ['phases', 13, 13, 2, 2]);
  x.actual.phases[0].files['PRIVATE.md'] = 'changed';
  assert.deepEqual(verify(t, x).differences, ['phase-1/file/1']);
  delete x.actual.phases[0].files;
  assert.throws(() => verify(t, x), /INCOMPLETE_REVIEW_EVIDENCE/);
});

test('two memory turns count the comparable fields and disclose both missing snapshots', t => {
  const x = fixture('memory'), r = verify(t, x);
  assert.deepEqual([r.form, r.total, r.matched, r.files, r.unavailableFileSnapshots, r.fileEvidence, r.diskVerified],
    ['memory', 11, 11, 0, 2, 'unavailable', false]);
  assert.equal(r.unavailableFiles, null);
  x.actual.phases[1].finalText = 'changed';
  assert.deepEqual(verify(t, x).differences, ['phase-2/finalText']);
});

test('a missing snapshot cannot downgrade a write or an incomplete ordinary study to read-only memory', t => {
  for (const edit of [
    x => { x.actual.duplicate = null; }, x => { delete x.actual.phases[0].finalText; },
    x => { x.p.writes.push({}); }, x => { x.p.phases[0].files.secret = 'PRIVATE'; },
    x => { x.trace.events.find(e => e.kind === 'tool.executing').fields.tool = 'write_file'; },
    x => { x.trace.events.find(e => e.kind === 'tool.returned').kind = 'tool.effect'; },
    x => { x.trace.events.find(e => e.kind === 'context.sources').fields.sources = []; },
    x => { x.trace.events.find(e => e.kind === 'model.requested').fields.tools.push({ tool: 'write_file' }); },
    x => { x.p.signals.push({ code: 'cannot_reconstruct_write' }); }, x => { x.actual.approvals.push({}); },
  ]) {
    const x = fixture('memory');
    edit(x);
    assert.throws(() => verify(t, x), /INCOMPLETE_REVIEW_EVIDENCE/, edit.toString());
  }
});

test('isolated decisions compare six facts without promoting a proposal to execution or disk evidence', t => {
  const b = fixture(), r = verify(t, b);
  assert.deepEqual([r.form, r.total, r.matched, r.fileEvidence, r.executionEvidence, r.diskVerified],
    ['decision', 6, 6, 'not_applicable', 'sealed_trace_only', false]);
  for (const [item, edit] of [
    ['forwarded', x => { x.p.calls = 0; }], ['terminal', x => { x.p.sources[0].valid = false; }],
    ['finish', x => { x.actual.calls[0].finishReason = 'length'; }],
    ['usage', x => { x.actual.calls[0].usage = { ...usage, promptTokens: 9, totalTokens: 11 }; }],
    ['no_execution', x => { x.actual.toolsExecuted = 1; }], ['no_phases', x => { x.p.phases.push({}); }],
    ['no_execution', x => { x.trace.events.push({ ...x.trace.events.at(-1), traceSeq: 6, kind: 'tool.executing' }); }],
  ]) {
    const x = fixture();
    edit(x);
    assert.deepEqual(verify(t, x).differences, [item]);
  }
});

test('missing evidence on both sides or conflicting transport IDs cannot produce a match', t => {
  assert.throws(() => verify(t, fixture(), true), /INCOMPLETE_REVIEW_EVIDENCE/);
  for (const edit of [
    x => { delete x.actual.pairedWith; }, x => { delete x.actual.toolsExecuted; },
    x => { x.actual.phases = []; }, x => { x.actual.change = 'unknown'; }, x => { x.actual.stopped = 'failed'; },
    x => { delete x.actual.calls[0].usage; delete x.p.sources[0].usage; },
    x => { delete x.actual.calls[0].finishReason; delete x.p.sources[0].finish; },
    x => { x.trace.events[2].dispatchId = 'wrong'; }, x => { x.trace.events[3].kind = 'capture.gap'; },
    x => { x.p.partial = true; }, x => { x.trace.overview.gaps.push('dropped'); },
  ]) {
    const x = fixture();
    edit(x);
    assert.throws(() => verify(t, x), /INCOMPLETE_REVIEW_EVIDENCE/, edit.toString());
  }
});

test('recognized detached controls cover summary length terminals and answer decisions separately', t => {
  for (const change of ['observed_summary', 'summary_policy', 'output_cap', 'receipt_paths']) {
    const x = fixture(), summary = change !== 'receipt_paths';
    x.actual.change = change;
    if (summary) {
      for (const event of x.trace.events) event.purpose = 'summary';
      x.p.sources[0].purpose = 'summary';
      x.p.sources[0].finish = x.trace.events.at(-1).fields.finish = x.actual.calls[0].finishReason = 'length';
      x.trace.events.at(-1).fields.output.calls = [];
    }
    assert.deepEqual(verify(t, x).differences, []);
    x.actual.change = summary ? 'observed' : 'observed_summary';
    assert.throws(() => verify(t, x), /INCOMPLETE_REVIEW_EVIDENCE/);
  }
});
