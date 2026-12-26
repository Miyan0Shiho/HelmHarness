import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { confirmedLocalStops, diagnose } from '../trace/diagnose.mjs';
import { portableFormat, sha } from '../trace/format.mjs';
import { localInputHistory } from '../trace/local-input-history.mjs';
import { localReadDestinations } from '../trace/local-read-destinations.mjs';
import { page } from '../trace/view.mjs';
import { offlineGate } from './review-offline.mjs';
import { reviewFrame } from './review-page.mjs';
import { corePlan } from './review-plans.mjs';
import { predict } from './review-predict.mjs';
import { reconstruct } from './review-reconstruct.mjs';
import { runStudy } from './review-session.mjs';
import { verifyPrediction } from './review-verify.mjs';

async function study(t, changes = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hh-stop-test-'));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 3 }));
  const dir = join(root, 'case'), isolated = join(root, 'blind');
  const plan = { ...corePlan(), maxRequests: 1 };
  const actual = await runStudy(plan, dir, { ...offlineGate(plan), ...changes });
  const frame = reviewFrame(dir), report = diagnose(frame.data);
  const q = report.requests.at(-1), [attempt] = q.tries;
  const rows = frame.data.events.filter(e => e.kind === 'provider.finished')
    .map(e => ({ seq: e.traceSeq, purpose: e.purpose, saved: frame.local[e.traceSeq] }));
  return { dir, isolated, actual, frame, report, q, attempt, rows };
}

// Run the exact offline HTML script with only the DOM operations needed to
// render a tab. The sandbox has no filesystem, network or browser services.
function rendered(frame, hash) {
  const html = page(frame), nodes = new Map();
  class Node {
    children = []; value = ''; dataset = {}; classList = { add() {} };
    setAttribute() {} addEventListener() {} setCustomValidity() {} querySelector() { return null; }
    get valueAsNumber() { return Number(this.value); }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    get textContent() { return this.children.map(v => v?.textContent ?? v).join(' '); }
    set textContent(value) { this.children = [value]; }
  }
  const byId = id => {
    if (!nodes.has(id)) nodes.set(id, new Node());
    return nodes.get(id);
  };
  byId('packet').textContent = html.match(/<script id="packet"[^>]*>([^<]+)<\/script>/)[1];
  runInNewContext(html.match(/<script>([\s\S]+?)<\/script>/)[1], {
    document: { getElementById: byId, createElement: () => new Node() }, Node,
    location: { hash }, TextEncoder, TextDecoder, atob, addEventListener() {},
  });
  return { head: byId('headline').textContent, content: byId('focus').textContent, stats: byId('stats').textContent };
}

test('a request cap is a local refusal, preserving the raw provider code and the sent prefix', async t => {
  const { dir, isolated, actual, frame, report, q, attempt, rows } = await study(t);
  const { localStop: stop } = attempt;
  assert.equal(actual.stopped, 'study_limit');
  assert.equal(q.q, 2);
  assert.equal(attempt.error, 'provider_network');
  assert.equal(stop.reason, 'request_limit');
  assert.equal(report.runs.at(-1).error, attempt.error);
  assert.deepEqual(report.runs.at(-1).localStop, { q: q.q, ...stop });
  assert.deepEqual(report.workload.localStops, [{ q: q.q, ...stop }]);
  assert.deepEqual(report.workload.purposes.flatMap(p => p.unresolved), []);
  assert.equal(report.totals.settled, 1);
  assert.equal(report.workload.dispatches.forwarded, 1);
  const p = reconstruct(frame), last = p.sources.at(-1);
  assert.equal(p.calls, actual.calls);
  assert.equal(p.phases[0].q, 1);
  assert.equal(p.phases[0].lastAttemptQ, 2);
  assert.deepEqual([last.source, last.valid, last.forwarded, last.error], ['blocked', false, false, attempt.error]);
  assert.ok(p.signals.some(s => s.code === 'local_block' && s.q === 2 && s.reason === stop.reason));
  assert.ok(!p.signals.some(s => s.code === 'unverified_request'));
  assert.deepEqual(verifyPrediction(dir, isolated, predict(dir, isolated).digest).differences, []);
  const history = localInputHistory(rows, report, frame.data.events);
  assert.deepEqual(history.records.map(r => r.q), [1]);
  assert.deepEqual(history.skipped, [{ q: 2, why: 'blocked', ...stop }]);
  const routes = localReadDestinations(history, { receipts: [] }, report, frame.data.events);
  assert.equal(routes.reads[0].first, 'blocked');
  assert.equal(routes.reads[0].answer, null);
  assert.equal(report.actions[0].nextReceiptQ, null);
  for (const at of [stop.request, stop.wire, stop.stop]) {
    const early = diagnose(frame.data, at);
    assert.deepEqual(early.workload.localStops, []);
    assert.ok(!reconstruct({ ...frame, through: at }).signals.some(s => s.code === 'local_block'));
  }
  assert.equal(diagnose(frame.data, stop.end).workload.localStops.length, 1);
  const spaced = frame.data.events.map(e => ({ ...e, traceSeq: e.traceSeq * 2 }));
  assert.equal(confirmedLocalStops(spaced).get(stop.end * 2).reason, 'request_limit');
  const changed = structuredClone(frame.data);
  changed.events.at(-1).modelCallId = 'another-request';
  assert.equal(diagnose(changed).runs.at(-1).localStop, undefined);
  const view = rendered(frame, '#q2');
  assert.match(view.head, /本地拦截（请求次数用尽）/);
  assert.match(view.stats, /逻辑请求 2 转交 1/);
  assert.match(view.content, /底层返回.*provider_network/);
  assert.doesNotMatch(view.content, /传输回调报错|本次输出不完整/);
  assert.doesNotMatch(rendered(frame, '#w4').content, /未核销的尝试/);
  assert.doesNotMatch(rendered(frame, '#w6').content, /缺证或不适用/);
  assert.doesNotMatch(rendered(frame, '#at' + stop.stop + '-q2').content, /无需核销/);
});

test('a transport error after the forward remains unreconciled despite the identical low-level error', async t => {
  const { frame, q, report, attempt } = await study(t, { async send() { throw Error('synthetic transport failure'); } });
  assert.equal(attempt.error, 'provider_network');
  assert.equal(q.origin, 'forwarded');
  assert.deepEqual(report.workload.localStops, []);
  assert.deepEqual(report.workload.purposes.flatMap(p => p.unresolved.map(v => v.state)), ['missing']);
  for (const code of ['provider_network', 'missing_usage']) assert.ok(report.anomalies.some(a => a.code === code));
  assert.ok(reconstruct(frame).signals.some(s => s.code === 'unverified_request'));
  assert.match(rendered(frame, '#w4').content, /未核销的尝试/);
});

test('an early reservation candidate stays private, and a state flag cannot excuse a missing boundary', async t => {
  const { dir, attempt, frame } = await study(t, { reserve: () => false });
  assert.equal(attempt.localStop.reason, 'accounting_error');
  assert.equal(frame.local[attempt.end].inputs, undefined);
  const name = join(dir, 'trace.json'), bundle = JSON.parse(readFileSync(name, 'utf8'));
  const block = bundle.events.find(e => e.kind === 'transport.blocked');
  block.dispatchId = 'not-the-dispatch';
  const body = portableFormat().bodyOf(bundle);
  bundle.manifest.size = body.byteLength;
  bundle.manifest.sha256 = sha(body);
  writeFileSync(name, JSON.stringify(bundle));
  assert.throws(() => reviewFrame(dir, { allowUnobservedTail: true }), /UNVERIFIED_LOCAL_STOP/);
});

test('a later local refusal cannot erase an earlier forward on the same logical request', async t => {
  const { frame, attempt: { localStop: stop } } = await study(t, { reserve: () => false });
  const { events } = frame.data, index = events.findIndex(e => e.traceSeq === stop.attempt);
  // Inject a preceding attempt into this synthetic trace only. Its forwarded
  // body is unavailable and the network error left its usage unknown.
  const prior = structuredClone(events.slice(index, index + 4));
  for (const [i, e] of prior.entries()) {
    e.eventId = 'prior-' + i;
    e.attemptId = 'prior';
    if (i) e.dispatchId = 'prior-send';
  }
  prior[2].kind = 'transport.forwarded';
  prior[2].fields = { ...prior[1].fields, route: 'replay' };
  Object.assign(prior[3].fields, { issue: 'network', usageState: 'missing', lastBlocked: false, blocks: 0 });
  for (const e of events.slice(index)) e.traceSeq += prior.length;
  Object.assign(events[index].fields, { attemptIndex: 1, retryOfIndex: 0 });
  events.splice(index, 0, ...prior);
  frame.data.manifest.through = frame.through += prior.length;
  frame.local[stop.end + prior.length] = frame.local[stop.end];
  delete frame.local[stop.end];
  const report = diagnose(frame.data), p = reconstruct(frame);
  assert.equal(p.calls, 1);
  assert.equal(p.sources[0].forwarded, true);
  assert.ok(p.signals.some(s => s.code === 'unverified_request'));
  assert.deepEqual(report.workload.localStops, []);
  assert.ok(report.workload.purposes.flatMap(v => v.unresolved).some(v => v.state === 'missing'));
});

test('incomplete, conflicting, reordered or multiple dispatches cannot suppress an unresolved request', async t => {
  const { frame, attempt: { localStop: stop } } = await study(t);
  const negative = data => {
    assert.equal(confirmedLocalStops(data.events).size, 0);
    const report = diagnose(data);
    assert.deepEqual(report.workload.localStops, []);
    assert.ok(report.workload.purposes.flatMap(p => p.unresolved).some(v => v.q === 2));
    const p = reconstruct({ ...frame, data, through: data.manifest.through });
    assert.ok(p.signals.some(s => s.code === 'unverified_request' && s.q === 2));
  };
  for (const mutate of [
    x => { x.block.fields.reason = null; },
    x => { x.block.runId = 'other'; },
    x => { x.block.modelCallId = 'other'; },
    x => { x.block.dispatchId = 'other'; },
    x => { x.block.attemptId = 'other'; },
    x => { x.end.fields.blocks = 0; },
    x => { x.end.fields.dispatches = 2; },
    x => { x.end.fields.status = 200; },
    x => { x.end.fields.headersMs = 1; },
    x => { x.end.fields.frames = 1; },
    x => { x.end.fields.reports = 1; },
    x => { x.end.fields.usageState = 'missing'; },
    x => { x.end.fields.lastBlocked = false; },
    x => { x.wire.fields.retryOf = 'earlier'; },
    x => { x.wire.kind = 'capture.gap'; x.wire.fields = { lostKind: 'transport.dispatched' }; },
    x => { [x.wire.kind, x.block.kind] = [x.block.kind, x.wire.kind]; },
  ]) {
    const data = structuredClone(frame.data), at = n => data.events.find(e => e.traceSeq === n);
    mutate({ wire: at(stop.wire), block: at(stop.stop), end: at(stop.end) });
    negative(data);
  }
  for (const kind of ['transport.forwarded', 'transport.headers', 'transport.failure', 'usage.observed']) {
    const data = structuredClone(frame.data);
    const wire = data.events.find(e => e.traceSeq === stop.wire);
    data.events.push({ ...wire, kind, traceSeq: ++data.manifest.through, fields: { status: 200 } });
    negative(data);
  }
});
