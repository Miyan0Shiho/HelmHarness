#!/usr/bin/env node
/** An independent domain check based on one opt-in export alone. Knows the interval
 * packing rule, not a reference schedule, the official grader, or a fixture path. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { readExport } from './format.mjs';
import { diagnose } from './diagnose.mjs';

const [source, output] = process.argv.slice(2);
if (!source || !output) throw new Error('Usage: node scripts/trace/check-packing.mjs EXPORT RESULT.json');
const { bundle, sourceHash } = readExport(source);
const analysis = diagnose(bundle);
const events = new Map(bundle.events.map(r => [r.traceSeq, r]));
const disclosure = new Map(bundle.evidence.map(e => [e.version, e]));
function text(d) {
  assert(d && d.state === 'reviewed' && d.detail, 'Requires a pre-reviewed excerpt');
  const item = disclosure.get(d.detail);
  assert.equal(item?.contentVersion, d.version);
  assert.equal(typeof item?.publicText, 'string');
  assert.equal(Buffer.byteLength(item.publicText), d.bytes);
  return item.publicText;
}
function receipt(path) {
  const matches = analysis.actions.filter(a => a.path.includes(path) && a.tool === 'read_file' &&
    a.entered && a.execution === 'returned' && a.error === false && a.observedAt && a.nextReceiptQ);
  assert.equal(matches.length, 1, 'Ambiguous or unavailable read');
  const r = matches[0], value = text(events.get(r.observedAt).fields.content);
  const split = value.indexOf('\n');
  assert.ok(split > 0 && value.slice(0, split).startsWith(path + ' '));
  return { seq: r.observedAt, firstInput: r.nextReceiptQ, body: value.slice(split + 1) };
}
function versions(name) {
  const list = analysis.actions.filter(a => a.path.includes(name) && a.tool === 'write_file' &&
    a.execution === 'returned' && a.approval === 'approved' && a.entered && a.returned && a.error === false);
  return list.map(a => {
    assert.equal(a.changes.length, 1);
    const v = a.changes[0];
    assert(v.match && v.pathId === a.pathId);
    return { proposal: a.seq, approved: a.resolved, effect: v.seq, receipt: a.observedAt, before: v.before, after: v.after,
      bytes: v.bytes, body: text(events.get(v.seq).fields.observed) };
  });
}
const jobs = receipt('jobs.json'), machines = receipt('machines.json');
const work = JSON.parse(jobs.body), hosts = JSON.parse(machines.body);
const allocation = versions('assignment.json'), notes = versions('PACKING_NOTES.md');
const readback = receipt('PACKING_NOTES.md');
assert.equal(allocation.length, 1);
assert.equal(notes.length, 2);
assert.equal(notes[0].after, notes[1].before);
assert.notEqual(notes[0].after, notes[1].after);
assert.ok(notes[0].effect < readback.seq && readback.seq < notes[1].proposal);
assert.ok(notes[0].body.includes(readback.body.trim()));
assert.ok(Array.isArray(work) && Array.isArray(hosts) && work.length && hosts.length);
assert.ok((hosts.length + 1) ** work.length <= 200000 && hosts.length <= 8);
const id = value => typeof value === 'string' && /^[a-zA-Z][\w-]{0,55}$/.test(value);
const integer = n => Number.isInteger(n) && Math.abs(n) < 1e6;
for (const j of work) assert.ok(id(j.job_id) && integer(j.size) && j.size > 0 && integer(j.start) && integer(j.end) && j.end > j.start);
for (const m of hosts) assert.ok(id(m.machine_id) && integer(m.capacity) && m.capacity >= 0);
assert.equal(new Set(work.map(j => j.job_id)).size, work.length);
assert.equal(new Set(hosts.map(m => m.machine_id)).size, hosts.length);
// The load can only increase at a start time. Endpoints are half-open.
function fits(slot, machine) {
  for (const { start: at } of slot) {
    const load = slot.reduce((s, j) => s + (j.start <= at && at < j.end ? j.size : 0), 0);
    if (load > machine.capacity) return false;
  }
  return true;
}
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
work.sort((a, b) => a.end - b.end || order(a.job_id, b.job_id));
hosts.sort((a, b) => order(a.machine_id, b.machine_id));
const greedy = new Map(), unplaced = [], used = hosts.map(() => []);
for (const job of work) {
  const m = hosts.findIndex((h, i) => fits([...used[i], job], h));
  if (m < 0) unplaced.push(job.job_id);
  else { used[m].push(job); greedy.set(job.job_id, hosts[m].machine_id); }
}
assert.deepEqual(JSON.parse(allocation[0].body), { assignments: Object.fromEntries(greedy), unplaced });
const feasible = {};
const total = (hosts.length + 1) ** work.length;
for (let n = 0; n < total; n++) {
  const slots = hosts.map(() => []);
  let code = n, assigned = 0;
  for (const job of work) {
    const digit = code % (hosts.length + 1);
    code = Math.floor(code / (hosts.length + 1));
    if (digit) { slots[digit - 1].push(job); assigned++; }
  }
  if (slots.every((s, i) => fits(s, hosts[i]))) feasible[assigned] = 1 + (feasible[assigned] ?? 0);
}
const max = Math.max(...Object.keys(feasible).map(Number));
const fact = {
  sourceHash, basis: 'reviewed_receipts_and_file_versions_only', checksMeaningOfFreeText: false,
  jobs: jobs.seq, machines: machines.seq, inputQ: [jobs.firstInput, machines.firstInput],
  possibilities: total, feasibleByPlaced: feasible, maximumPlaced: max, firstFitPlaced: greedy.size,
  firstFitMatchesFile: true, strictlyBetterExists: max > greedy.size,
  allocation: allocation[0].effect, versions: notes.map(({ body: _, ...meta }) => meta),
  readback: readback.seq, readbackInput: readback.firstInput, readbackMatchesFirst: true,
};
writeFileSync(output, JSON.stringify(fact, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify(fact));
