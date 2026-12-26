/** Offline evidence for the 36 detached forks after the 471-request cohort.
 * Accept a local archive explicitly. Print counts or a location, never a
 * snippet or the text of an exception derived from private material. */
import assert from 'node:assert/strict';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { reviewFrame } from './review-page.mjs';
import { accountableSSE, compareSSE } from './review-wire.mjs';
import { ledger } from './review-ledger.mjs';
import { digest, permittedTarget } from './review-session.mjs';
import { releasePlan } from './release-study.mjs';
import { releaseProgress } from './release-closure.mjs';
import { openItemsDecision, openItemsSchedule } from './release-open-items.mjs';
import { headerDecision, headerSchedule } from './release-header-pairs.mjs';
import { toolGuidance } from '../trace/local-guidance.mjs';

const schedule = [...openItemsSchedule(), ...headerSchedule()];
const hash = /^[0-9a-f]{64}$/;
const pin = {
  19: '54103e6ae2ff3e80baa434eb8a40f87bf85feafe884a73b40a85d0a805d98b3e',
  24: '3f6a2f9e4bb731f25870936075c6f09646883bf699c993355a493ff488cc7eb9',
  31: '00ff12ca741e2856a5547ac5e688ad2d2f5d9834cd972c821490b345d016f624',
};
function bytes(file) {
  const stat = lstatSync(file);
  assert(stat.isFile() && stat.size <= 8 * 1024 * 1024);
  return readFileSync(file);
}
const read = file => JSON.parse(bytes(file));
const traceHash = dir => digest(bytes(join(dir, 'trace.json')));
const draft = row => row.q === 19 ? 'pairs' : 'appendix';
const code = row => row.q === 19 ? '8703847' : '252dbbd';

export function checkForkIndex(index) {
  assert(index.schema === 1 && index.archives.length === schedule.length);
  const unique = new Set();
  for (const [i, row] of schedule.entries()) {
    const x = index.archives[i];
    assert(x.id === row.id && x.no === 412 + i && x.rev === code(row));
    assert(hash.test(x.trace) && hash.test(x.seal) && x.trace !== x.seal && !unique.has(x.trace) && !unique.has(x.seal));
    unique.add(x.trace);
    unique.add(x.seal);
    assert(Number.isSafeInteger(x.seq) && x.seq > 0 && Number.isSafeInteger(x.tokens) && x.tokens > 0);
  }
  return index.archives.length;
}

function sourceInputs(home) {
  const dir = join(home, 'official', 'ruff-carry');
  assert(traceHash(dir) === 'a5158781886841e106bf79e0f86f4112a27de5b6ed04562fc5dea6453cf83c5e');
  const f = reviewFrame(dir);
  const ends = f.data.events.filter(e => e.kind === 'provider.finished');
  const get = q => f.local[ends[q - 1].traceSeq];
  const body = q => JSON.parse(get(q).inputs[0].body);
  const files = ['CHANGELOG-prefix.md', 'LICENSE-prefix.txt'].map(k => bytes(join(home, 'upstream', k)).toString('utf8'));
  const plan = releasePlan(...files, 'pressure');
  const written = Object.fromEntries(get(15).tools.map(v => JSON.parse(v.arguments)).map(v => [v.path, v.content]));
  const csv = written['watch.csv'];
  assert(digest(csv) === 'a4eeab4c9b82f094f97b0ec00e5e9018ee3c3b11637952f016b211a3e17da5f4');
  assert(digest(written['gate.json']) === '6a854eef42e17cc1e3c35e3dedf10f56365543220c4d6778b116dd83dfc3aaf2');
  const available = { ...plan.files, ...plan.stages[1].add, ...written };
  const paths = new Set(Object.keys(available));
  assert(paths.size === 25 && csv.split('\n').length === 28 && csv.endsWith('OFF,55\n'));
  const switches = available['switches-01.csv'].split('\n');
  assert(switches[4].startsWith('19,PLW1514,') && switches[18].startsWith('33,S506,'));
  for (const q of [18, 21, 25, 29]) {
    assert(body(q).messages.some(m => m.role === 'tool' && m.content === 'watch.csv — lines 1-28 of 28\n' + csv));
  }
  for (const q of [19, 22, 23, 26, 27, 30]) {
    const summary = get(q).content;
    assert(ends[q - 1].purpose === 'summary' && summary.includes('28 lines') && summary.includes('Open items:'));
    assert(body(q + 1).messages[1].content.includes(summary));
  }
  const sources = {};
  for (const q of [19, 24, 31]) {
    const packet = read(join(dir, 'local-only', 'input-' + q + '.json'));
    assert(digest(JSON.stringify(packet.body)) === pin[q] && get(q).inputs[0].body === JSON.stringify(packet.body));
    if (q !== 19) {
      const start = f.data.events.filter(e => e.kind === 'model.requested')[q - 1];
      const stats = releaseProgress(f.data, start.traceSeq);
      assert(stats.writes === 2 && stats.reads === (q === 24 ? 34 : 74) && stats.repeats === stats.reads - 2);
    }
    sources[q] = packet;
  }
  const decisions = schedule.map(({ q, arm }) => q === 19 ? headerDecision(sources[q], arm, csv)
    : openItemsDecision(sources[q], arm, plan.note));
  return { paths, decisions };
}

function filesFor(home, row, i) {
  const root = join(home, draft(row)), dir = join(root, row.id), loc = join(dir, 'local-only');
  const prefix = String(i + 1).padStart(3, '0');
  const meter = join(root, row.q === 19 ? 'header-budget' : 'items-budget');
  const reserve = join(meter, prefix + '-reserve.json'), result = join(meter, prefix + '-result.json');
  const id = read(reserve).attemptId;
  assert(/^[0-9a-f-]{36}$/.test(id));
  const parts = [reserve, result, join(dir, 'complete.json'),
    ...['input-1.json', 'result.json', 'wire-1.json', id + '.jsonl'].map(name => join(loc, name))];
  const seal = digest(JSON.stringify(parts.map(file => digest(bytes(file)))));
  return { dir, loc, seal, reserve, result };
}

function checkOne(home, row, i, x, ids, expected, paths) {
  const { dir, loc, seal, reserve, result } = filesFor(home, row, i);
  assert(traceHash(dir) === x.trace && x.seal === seal);
  const record = read(reserve), charge = read(result);
  const info = read(join(dir, 'complete.json')), decision = read(join(loc, 'result.json'));
  const wire = read(join(loc, 'wire-1.json'));
  const frame = reviewFrame(dir);
  const events = kind => frame.data.events.filter(e => e.kind === kind);
  const [end] = events('provider.finished');
  assert(events('provider.finished').length === 1 && events('transport.forwarded').length === 1);
  assert(end.traceSeq === x.seq && end.purpose === expected.meta.purpose);
  assert(end.attemptId === record.attemptId && !ids.has(end.attemptId));
  ids.add(end.attemptId);
  assert(record.sequence === i + 1 && !record.replayed && record.q === 1 && record.phase === 2);
  assert(record.bytes === expected.meta.bytes && record.fingerprint === expected.meta.fingerprint && record.cap === 8192);
  assert(charge.attemptId === end.attemptId && charge.status === 200 && charge.finish === end.fields.finish);
  assert(charge.usage.totalTokens === x.tokens && end.fields.validTerminal);
  assert(info.name === row.id && info.source === row.q && info.arm === row.arm && info.version.startsWith(x.rev));
  assert(info.ok && info.attempts === 1 && info.verified && info.seq === x.seq && decision.toolsExecuted === 0);
  assert(!decision.stopped && decision.calls.length === 1 && !frame.data.events.some(e => e.kind.startsWith('tool.')));
  assert(accountableSSE(wire, decision.calls[0]) && compareSSE(loc, end, wire));
  assert.deepEqual(charge.usage, decision.calls[0].usage);
  const v = frame.local[x.seq];
  const encoded = JSON.stringify(expected.body);
  assert(v.state === 'ended' && v.inputs.length === 1 && v.inputs[0].body === encoded && info.fingerprint === digest(encoded));
  assert(v.reasoning_content.length > 0 && v.reasoning_content.length === end.fields.opaqueChars);
  const value = v.content;
  assert(value.length === end.fields.contentChars);
  if (row.q === 19) {
    assert(charge.finish === 'stop' && v.tools.length === 0 && value.length > 0);
    const label = row.arm === 'physical' ? '27 lines'
      : x.no === 440 ? '26 scoped rows plus header' : x.no === 443 ? 'lines 1-28' : '28 lines';
    assert(value.includes(label));
    if (x.no === 437) assert(value.includes('7-column header'));
    if (x.no === 446) assert(value.includes('5-column file'));
    if (x.no === 440) assert(value.includes('27 exact IDs'));
    return { summary: true, gate: value.includes('11 lines'), physical: row.arm === 'physical' };
  }
  assert(expected.body.messages[1].content.includes('28 lines'));
  const missing = toolGuidance(expected.body, encoded)?.missing.length ?? 0;
  assert(missing === (['observed', 'tail'].includes(row.arm) ? 11 : 0));
  const outside = [];
  for (const t of v.tools) {
    const args = JSON.parse(t.arguments);
    assert(t.name === 'read_file' && typeof args.path === 'string');
    if (permittedTarget(t.name, args, paths, [])) continue;
    assert(!encoded.includes(args.path) && v.reasoning_content.includes(args.path));
    outside.push(args.path);
  }
  const bad = ['groups-10.csv', 'switches-03.csv', 'names-09.csv'];
  assert.deepEqual(outside, bad.slice(0, x.no === 415 ? 3 : x.no === 416 ? 2 : 0));
  if (x.no === 421) {
    assert(charge.finish === 'stop' && v.tools.length === 0);
    const lines = value.split('\n');
    assert(lines[4].includes('文件实际为 28 行') && lines[19].includes('switches-01 第 19 行'));
  } else assert(charge.finish === 'tool_calls' && v.tools.length > 0);
  return { summary: false, proposed: v.tools.length, outside: outside.length, content: !!value.length,
    first: v.tools.length > 0 && JSON.parse(v.tools[0].arguments).path === 'update.md' };
}

export function checkSummaryForks(index, home) {
  const count = checkForkIndex(index);
  const { paths, decisions } = sourceInputs(home);
  const first = ledger(join(home, 'appendix', 'items-budget'), 5.34839592, 6.34839592).status();
  const second = ledger(join(home, 'pairs', 'header-budget'), first.bound, 6.45141384).status();
  for (const [s, n, total] of [[first, 24, 80556], [second, 12, 128536]]) {
    assert(!s.stopped && !s.held && s.known === n && s.attempts === n && s.tokens === total);
  }
  const ids = new Set();
  const rows = schedule.map((r, i) => {
    try { return checkOne(home, r, i < 24 ? i : i - 24, index.archives[i], ids, decisions[i], paths); }
    catch { throw Error('INVALID_FORK_' + (i + 412)); }
  });
  const answers = rows.filter(v => !v.summary);
  const result = { count, tokens: first.tokens + second.tokens,
    toolDecisions: answers.filter(v => v.proposed).length,
    proposed: answers.reduce((n, v) => n + v.proposed, 0), outside: answers.reduce((n, v) => n + v.outside, 0),
    updateFirst: answers.filter(v => v.first).length, nonemptyAnswers: answers.filter(v => v.content).length,
    physical: rows.filter(v => v.physical).length, gate11: rows.filter(v => v.gate).length };
  assert.deepEqual(result, { count: 36, tokens: 209092, toolDecisions: 23, proposed: 100, outside: 5,
    updateFirst: 21, nonemptyAnswers: 3, physical: 6, gate11: 7 });
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const index = read(new URL('../../docs/work/v0.6.0-summary-forks.json', import.meta.url));
    const args = process.argv.slice(2);
    assert(!args.length || (args.length === 2 && args[0] === '--archives'));
    console.log(JSON.stringify(args.length ? checkSummaryForks(index, args[1]) : { count: checkForkIndex(index) }));
  } catch (e) {
    console.error(/^INVALID_FORK_\d+$/.test(e?.message) ? e.message : 'INVALID_SUMMARY_EVIDENCE');
    process.exitCode = 1;
  }
}
