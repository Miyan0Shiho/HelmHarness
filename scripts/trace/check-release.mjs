#!/usr/bin/env node
/** Single-export check. Never imports the responder, the lockfile, the runner or its expected answers.
 * This checks consistency with the visible receipts, not external registry truth or platform compatibility. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { readExport } from './format.mjs';
import { diagnose } from './diagnose.mjs';
import { wholeReadBody } from './local-read-receipt.mjs';
const [file, output] = process.argv.slice(2);
if (!file || !output) throw new Error('Usage: node scripts/trace/check-release.mjs EXPORT NEW_RESULT.json');
const { bundle, sourceHash } = readExport(file);
const report = diagnose(bundle);
assert.deepEqual(report.gaps, [], 'No partial evidence accepted for this check');
const detail = new Map(bundle.evidence.map(d => [d.version, d]));
const lookup = new Map(bundle.events.map(r => [r.traceSeq, r]));
function text(field) {
  assert(field?.detail);
  const link = detail.get(field.detail);
  assert.equal(link?.contentVersion, field.version);
  assert.equal(typeof link?.publicText, 'string');
  assert.equal(Buffer.byteLength(link.publicText), field.bytes);
  return link.publicText;
}
function floor(version) {
  if (!/^>=\d+(\.\d+){0,2}$/.test(version)) throw new Error('Unsupported range');
  return version.slice(2).split('.').map(Number);
}
function higher(candidate, target) {
  const a = floor(candidate), b = floor('>=' + target);
  for (let i = 0; i < 3; i++) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta) return delta > 0;
  }
  return false;
}
const pins = new Map(), revisions = [], inventories = [], readbacks = [], roots = [];
const entries = new Map();
let gate, handover, last;
for (const r of bundle.events) {
  const f = r.fields;
  if (r.kind === 'journal.link' && f.type === 'tool.finished' && f.tool === 'read_file' && f.error === false) {
    const body = text(f.content);
    const tool = report.actions.find(a => a.observedAt === r.traceSeq);
    assert(tool && tool.entered && tool.returned && tool.nextReceiptQ);
    const path = text(lookup.get(tool.entered).fields.path);
    const data = wholeReadBody(path, body, tool.read, lookup.get(tool.returned).fields.read);
    assert(tool.rawEqualsReceipt && data !== null, 'Expected an exact, complete read_file receipt');
    if (path === 'release.txt') {
      const match = /^ROOT_FLOOR (\d+\.\d+\.\d+)$/m.exec(data);
      assert(match);
      roots.push({ seq: r.traceSeq, value: match[1], offset: body.indexOf(match[0]), input: tool.nextReceiptQ });
      for (const m of data.matchAll(/^(P\d+)\.txt \| (\S+)\/package\.json \| dependencies\.(\S+) \|/gm))
        entries.set(m[1], { workspace: m[2], name: m[3] });
    } else if (path === 'inventory.csv') {
      assert.equal(data, last, 'Readback and most recent write differ');
      readbacks.push({ seq: r.traceSeq, version: inventories.at(-1).seq, input: tool.nextReceiptQ });
    } else {
      const [, id, workspace, name, version, engine] = /^PIN (\S+) (\S+) (\S+) (\S+) (\S+)$/m.exec(data) ?? [];
      assert.equal(id + '.txt', path);
      assert.deepEqual(entries.get(id), { workspace, name });
      const current = { seq: r.traceSeq, input: tool.nextReceiptQ, id, workspace, name, version, engine };
      const previous = pins.get(id);
      if (previous && previous.version !== version) revisions.push({ from: previous, to: current });
      pins.set(id, current);
    }
  }
  if (r.kind !== 'tool.effect' || f.stage !== 'changed') continue;
  const tool = report.actions.find(a => a.changes.some(c => c.seq === r.traceSeq));
  assert(tool?.originQ && tool.approval === 'approved' && tool.entered && tool.resolved < tool.entered && tool.entered < r.traceSeq);
  assert(tool.changes.some(c => c.seq === r.traceSeq && c.match === true));
  const path = text(f.path), data = text(f.observed);
  if (path === 'inventory.csv') {
    const lines = data.trimEnd().split('\n');
    assert.equal(lines.shift(), 'dependency,id,workspace,version,node');
    const ids = new Set();
    for (const line of lines) {
      const [, id] = line.split(',');
      const p = pins.get(id);
      assert(p && !ids.has(id));
      ids.add(id);
      assert.deepEqual(line.split(','), [p.name, p.id, p.workspace, p.version, p.engine]);
      assert(report.requests[p.input - 1].seq < tool.seq, 'Required evidence arrived after proposal');
    }
    assert.equal(ids.size, pins.size);
    inventories.push({ seq: r.traceSeq, approval: tool.resolved, rows: ids.size, bytes: f.bytes });
    last = data;
  }
  if (path === 'gate.json') gate = { seq: r.traceSeq, proposal: tool.seq, result: JSON.parse(data) };
  if (path === 'handover.md') handover = { seq: r.traceSeq, data };
}
assert(roots.length && entries.size && pins.size === entries.size);
assert(gate && handover && handover.seq > gate.seq);
assert.equal(readbacks.at(-1).version, inventories.at(-1).seq);
assert(readbacks.at(-1).seq < gate.proposal);
const root = roots.at(-1);
const exceptions = [...pins.values()].filter(p => p.engine !== 'unspecified' && higher(p.engine, root.value));
assert(exceptions.length > 0);
const producer = report.actions.find(a => a.seq === gate.proposal);
const request = report.requests.find(q => q.q === producer?.originQ);
assert(request && request.visible.includes('ROOT_FLOOR') && request.visible.includes('TS_SERVER'));
assert.deepEqual(gate.result, { status: 'RUNTIME_REVIEW', root: root.value, rows: pins.size,
  exceptions: exceptions.map(p => ({ id: p.id, dependency: p.name, requires: p.engine })) });
for (const value of [root.value, ...exceptions.flatMap(p => [p.name, p.engine])]) assert(handover.data.includes(value));
const proof = { sourceHash, rows: pins.size, inventories, revisions, roots, readbacks, exceptions,
  gate: { seq: gate.seq, input: request.q }, handover: handover.seq, status: gate.result.status,
  evidence: [...pins.values()], boundary: 'Direct declared Node floors and recorded artifacts only. No compatibility execution.' };
writeFileSync(output, JSON.stringify(proof, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ rows: proof.rows, changes: revisions.length, exceptions: exceptions.length, status: proof.status }));
