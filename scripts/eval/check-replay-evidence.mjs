#!/usr/bin/env node
/** Optional regression for the fixed v0.6 study. No workspace snapshots, keys,
 * grader or execution host. Never print private bodies, excerpts or parse errors. */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { diagnose } from '../trace/diagnose.mjs';
import { readExport } from '../trace/format.mjs';
import { frameWindow } from '../trace/view.mjs';
import { localSplits } from '../trace/local-splits.mjs';
import { localSplitTrail } from '../trace/local-split-trail.mjs';
import { localMatches } from '../trace/local-search.mjs';
import { localInputHistory, inputHistoryRange } from '../trace/local-input-history.mjs';
import { localReadDestinations, readDestinationRange } from '../trace/local-read-destinations.mjs';
import { localReadCounts } from '../trace/local-read-counts.mjs';
import { localRevisions } from '../trace/local-revisions.mjs';
import { localTables } from '../trace/local-tables.mjs';
import { localCitations } from '../trace/local-citations.mjs';
import { validateIndex } from './check-findings.mjs';
import { reviewFrame } from './review-page.mjs';

class Failure extends Error {}
function check(condition, key) {
  if (!condition) throw new Failure(key);
}

// Use a new data graph. Keep only the referenced evidence and completed
// recordings of the prefix, including when the last request is in flight.
// The source frame must come from a verified, full study export.
export function cutFrame(frame, through) {
  if (!Number.isSafeInteger(through) || through < 0 || through > frame.through
    || frame.restricted || frame.data.manifest.through !== frame.through) throw Error('INVALID_FRAME');
  const cut = frameWindow(frame.data, through);
  const local = Object.create(null);
  for (const e of cut.data.events) {
    if (e.kind === 'provider.finished' && frame.local?.[e.traceSeq]) local[e.traceSeq] = frame.local[e.traceSeq];
  }
  return structuredClone({ ...cut, local });
}

// Deliberately return neither inputs nor output records. Material results
// include local-only coordinates/fragments. Never serialize them to stdout.
export function examine(frame, through) {
  const report = diagnose(frame.data, through);
  const events = frame.data.events.filter(e => e.traceSeq <= through);
  const rows = report.requests.flatMap(q => q.tries.map(t => ({
    seq: t.end ?? t.seq, purpose: q.purpose, partial: !t.terminal || t.finish === 'length',
    saved: t.end ? frame.local?.[t.end] : undefined,
  })));
  const splits = localSplits(rows, report, events, true);
  const revisions = localRevisions(rows, report, events, true);
  const trails = splits.splits.map(c => localSplitTrail(c, rows, report, events, revisions));
  const tables = localTables(rows, report, events);
  const citations = localCitations(rows, report, events);
  const history = localInputHistory(rows, report, events);
  const destinations = localReadDestinations(history, splits, report, events);
  const lines = localReadCounts(destinations, history, rows, report, events);
  return { report, splits, revisions, trails, tables, citations, history, destinations, lines };
}

export function verifyCursor(frame, through) {
  const cut = cutFrame(frame, through);
  const expected = examine(cut, through);
  const visible = examine(frame, through);
  for (const field of Object.keys(expected)) {
    check(same(expected[field], visible[field]), 'FUTURE_DEPENDENCE_' + field);
  }
  return expected;
}

function withoutInputs(frame) {
  const local = Object.fromEntries(Object.entries(frame.local).map(([key, { inputs, ...rest }]) => [key, rest]));
  return { ...frame, local };
}

function controlAt(s, at) {
  const cut = s.splits.splits[0];
  check(s.splits.splits.length === Number(at >= 831), 'R04_CUT');
  if (!cut) return;
  check(cut.left.seq === 818 && cut.left.text === '1' && cut.right.seq === 831
    && cut.right.text === '76,PT028' && cut.right.input === 824 && cut.right.offset === 4641, 'R04_BOUNDARY');
  const [trail] = s.trails;
  check(trail.applicable && !trail.limited, 'R04_TRAIL');
  check(trail.installed?.seq === (at >= 834 ? 834 : undefined), 'R04_INSTALL');
  check(trail.firstCarry?.seq === (at >= 845 ? 839 : undefined), 'R04_CARRY');
  const hits = trail.hits;
  check(hits.length === (at < 909 ? 2 : at < 930 ? 4 : 5)
    && hits.every(v => v.form === 'suffix'), 'R04_HITS');
  check(hits.some(v => v.seq === 831 && v.field === 'reason')
    && hits.some(v => v.seq === 831 && v.field === 'content'), 'R04_OUTPUT');
  const printed = hits.filter(v => v.field === 'write');
  check(printed.length === Number(at >= 930), 'R04_WRITE');
  if (printed.length) {
    const [write] = printed;
    check(write.seq === 909 && write.carried?.seq === 900 && write.line === 19 && write.column === 7
      && write.effect === 927 && write.receipt === 930, 'R04_RECEIPT');
    check(write.readback === (at >= 980 ? 980 : null), 'R04_READ');
    check(write.input === (at >= 1000 ? 993 : null), 'R04_READ_INPUT');
  }
}

// In the repeated-read interval, count actions separately from the number
// of times their text occupied a message slot. For the missing tool-role
// messages, check the exact rendered spans on the recorded summary wires.
function afterReadback(report, frame) {
  const { events } = frame.data;
  const by = new Map(events.map(e => [e.traceSeq, e]));
  const journal = events.filter(e => e.kind === 'journal.link'
    && ['message.user', 'message.assistant', 'tool.finished'].includes(e.fields.type));
  const reads = report.actions.filter(a => a.originQ >= 18 && a.originQ <= 31 && a.tool === 'read_file');
  const direct = reads.filter(a => a.nextReceiptBoundary === 'forwarded' && a.nextReceiptQ <= 31);
  check(reads.length === 77 && reads.every(a => a.execution === 'returned' && !a.error
    && a.read?.coverage === 'whole' && a.rawEqualsReceipt) && direct.length === 25, 'R06_EXECUTIONS');
  const last = report.requests[31];
  const stopped = reads.filter(a => a.originQ === 31);
  check(last.origin === 'blocked' && last.tries[0].state === 'notDispatched' && stopped.length === 5
    && stopped.every(a => !a.nextReceiptQ && last.inputs.some(m => m.kind === 'journal_position'
      && m.role === 'tool' && m.source === a.observedAt && m.version === a.content)), 'R06_BLOCKED');

  const earlier = new Map(), rendered = new Set();
  let splits = 0;
  for (const q of report.requests.slice(0, 31)) {
    const saved = frame.local[q.tries[0].end];
    const list = JSON.parse(saved.inputs[0].body).messages;
    const wire = by.get(q.wire);
    check(wire.kind === 'transport.forwarded' && saved.inputs[0].seq === q.wire, 'R06_WIRE');
    for (const [i, m] of list.entries()) {
      if (m.role !== 'tool') continue;
      const v = wire.fields.messages[i].content.version;
      const prior = earlier.get(v);
      if (!prior) earlier.set(v, { value: m.content, q: q.q });
      else check(m.content === prior.value, 'R06_VERSION');
    }
  }
  for (const [origin, expected, numbers, next] of [
    [18, 8, [19], 20], [20, 8, [22, 23], 21], [21, 16, [22, 23], null],
    [24, 4, [26, 27], 25], [25, 20, [26, 27], null], [28, 5, [30], 29], [29, 11, [30], null],
  ]) {
    const batch = reads.filter(a => a.originQ === origin);
    check(batch.length === expected && batch.every(a => a.nextReceiptQ === next), 'R06_CUT_BATCH');
    const id = report.requests[numbers[0] - 1].compaction;
    const parts = events.filter(e => e.compactionId === id && e.kind === 'context.segment');
    const sources = parts.flatMap(e => e.fields.sources ?? []);
    const segments = numbers.map(n => {
      const q = report.requests[n - 1], [t] = q.tries;
      const input = JSON.parse(frame.local[t.end].inputs[0].body).messages;
      const rows = parts.filter(e => e.fields.stage === 'segment' && e.fields.segment === q.segment);
      check(q.purpose === 'summary' && q.compaction === id && rows.length === 1
        && t.dispatches[0].transform === 'unchanged' && rows[0].traceSeq < q.seq
        && input.length === 2 && input[1].role === 'user', 'R06_SUMMARY_REQUEST');
      return { text: input[1].content, spans: rows[0].fields.spans };
    });
    for (const a of batch) {
      const matches = sources.filter(s => s.role === 'tool' && s.call === a.call && s.content.version === a.content
        && journal[s.historyIndex]?.traceSeq === a.observedAt);
      const [s] = matches;
      check(matches.length === 1 && !s.omitted.length && !rendered.has(a.observedAt), 'R06_SOURCE');
      const slices = segments.flatMap(z => z.spans.filter(p => p.index === s.index && p.historyIndex === s.historyIndex)
        .map(p => ({ ...p, text: z.text.slice(...p.to) })));
      let text = '';
      for (const [i, part] of slices.entries()) {
        check(part.from[0] === text.length && part.from[1] === text.length + part.text.length
          && part.continues === (i + 1 < slices.length), 'R06_INTERVAL');
        text += part.text;
      }
      const first = earlier.get(a.content);
      check(first?.q < origin && text.length === s.rendered.chars && Buffer.byteLength(text) === s.rendered.bytes
        && text.slice(...s.contentRange) === first.value, 'R06_REASSEMBLED');
      rendered.add(a.observedAt);
      if (slices.length > 1) splits++;
    }
  }
  check(rendered.size === 72 && splits === 2, 'R06_RENDER_COUNT');
  const saved = n => frame.local[report.requests[n - 1].tries[0].end];
  const input = n => JSON.parse(saved(n).inputs[0].body).messages;
  const question = input(18).find(m => m.role === 'user').content;
  check(question.length === 130 && question.includes('此时没有范围补丁'), 'R06_TASK');
  for (const n of [18, 20, 21, 24, 25, 28, 29, 31]) {
    const users = input(n).filter(m => m.role === 'user');
    check(report.requests[n - 1].purpose === 'answer' && users.length === 1
      && users[0].content === question, 'R06_TASK_CARRIED');
  }
  for (const [n, destinations] of [[19, [20, 21]], [22, [23]], [23, [24, 25]],
    [26, [27]], [27, [28, 29]], [30, [31]]]) {
    const summary = saved(n).content;
    const tail = summary.match(/Open items:.+$/u)?.[0];
    check(report.requests[n - 1].purpose === 'summary'
      && tail?.includes('patch.md') && tail.includes('publish.md') && tail.includes('blank-looking final line')
      && /(?:not resolved|unresolved)/.test(tail), 'R06_OPEN_ITEMS');
    for (const k of destinations) {
      const m = input(k)[1];
      check(m.role === ([22, 26].includes(n) ? 'user' : 'system') && m.content.includes(summary), 'R06_OPEN_CARRY');
    }
  }
}

function carryAt(s, at, frame) {
  const { revisits, anomalies } = s.report;
  const count = s.lines.checks.find(c => c.source === 937);
  check(!s.lines.incomplete && !!count === (at >= 952), 'R07_RECEIPT');
  if (count) {
    check(count.printed === 28 && count.physical === 27 && count.lf && !count.blank, 'R07_LINES');
    check(same(count.near.map(h => [h.q, h.seq, h.reason, h.offset, h.number]), at < 1071 ? [] :
      [[19, 1071, false, 2399, 28], [19, 1071, true, 533, 28]]), 'R07_OUTPUT');
  }
  check(revisits.length === Number(at >= 1181), 'R06_EARLY');
  const flags = anomalies.filter(x => x.code === 'reads_after_verified_write');
  check(flags.length === revisits.length, 'R06_FLAG');
  if (revisits.length) {
    const [r] = revisits;
    check(r.checkedQ === 17 && r.trigger === 1181 && flags[0].seq === r.trigger, 'R06_TRIGGER');
    if (at === 2094 || at === 2095) {
      const z = readDestinationRange(s.destinations, inputHistoryRange(s.history, 18, 31));
      check(z?.rows.length === 77 && z.summaryOnly === 47 && z.both === 25 && z.answerOnly === 0
        && z.blocked === (at < 2095 ? 0 : 5) && z.unknown === (at < 2095 ? 5 : 0)
        && z.summariesFirst === 8 && z.answersFirst === 17 && z.projection === 0
        && same(z.rows.filter(d => d.summary?.pieces.length > 1).map(d => d.source), [1374, 1691]),
        'R06_ROUTES');
      const later = new Set(z.rows.map(d => d.source));
      const counts = s.lines.checks.filter(c => later.has(c.source));
      check(counts.length === 72 && counts.filter(c => c.near.length).length === 13
        && !counts.find(c => c.source === 1376)?.near.length, 'R07_VERIFIED');
    }
    if (at >= 2095) {
      afterReadback(s.report, frame);
      const w = inputHistoryRange(s.history, 18, 31);
      check(w?.total === 106258 && w.prompt === 83791 && w.cached === 20480 && w.messages === 79
        && w.bytes === 280799 && w.repeatedBytes === 65317 && w.tools === 29
        && w.repeatedTools === 27 && w.exactTools === 2 && w.carried === 2 && w.distinct === 25
        && w.readAgain === 25 && w.errors === 0, 'R06_MESSAGES');
    }
    if (at >= 2095) check(r.lastQ === 31 && r.summaries === 6 && r.other === 0
      && r.repeats === 77 && r.reads === 77 && r.counts.length === 1
      && r.counts[0].calls === 14 && r.counts[0].tokens === 106258, 'R06_TOTAL');
  }
}

function blockedAt(s, at) {
  const denied = s.report.blockedWrites.filter(v => v.before.q === 37 && v.after.q === 44);
  check(denied.length === Number(at >= 2837), 'R03_EARLY');
  if (denied.length) {
    const [{ before, after, direct, trigger }] = denied;
    check(trigger === 2837 && s.report.anomalies.some(x => x.code === 'same_write_blocked_twice'
      && x.seq === trigger && x.evidence.includes(after.receipt)), 'R03_TRIGGER');
    check(before.kind === 'prepare' && after.kind === 'prepare'
      && before.receipt === 2436 && after.receipt === 2836
      && [39, 40].every(q => direct.some(d => d.q === q)), 'R03_REPROPOSED');
  }
}

function riverAt(s, at, frame) {
  const hits = (seq, term) => localMatches(frame.local[seq], term);
  if (at === 1648) {
    const v = hits(1648, 'RV50');
    check(v.input.samples.some(m => m.message === 7) && v.reasoning.occurrences === 0, 'F01_RECEIVED');
    check(['RV27', 'RV55'].every(id => hits(1648, id).reasoning.occurrences > 0), 'F01_RESPONSE');
  }
  if (at === 1799) {
    check(['RV27', 'RV55'].every(id => hits(1799, id).content.occurrences > 0)
      && hits(1799, 'RV50').content.occurrences === 0, 'F01_ANSWER');
  }
  if (at === 1818) {
    const h = hits(1818, 'RV50');
    check(h.reasoning.occurrences > 0 && h.content.occurrences > 0, 'F01_SUMMARY');
  }
  if (at === 2124) {
    check(hits(2124, 'RV50').input.samples.some(m => m.message === 2)
      && ['RV27', 'RV55'].every(id => hits(2124, id).input.samples.some(m => m.message === 5)), 'F01_CONFLICT');
  }
  if (at === 2213) check(hits(2213, 'RV50').input.state === 'absent', 'F01_ABSENT');
  if (at === 3155) {
    const w = inputHistoryRange(s.history, 86, 120);
    check(w?.total === 207099 && w.prompt === 198343 && w.cached === 183552 && w.messages === 860
      && w.bytes === 692405 && w.repeatedBytes === 636152 && w.tools === 407
      && w.repeatedTools === 407 && w.exactTools === 368 && w.carried === 368 && w.distinct === 39
      && w.readAgain === 35 && w.errors === 4, 'F02_MESSAGES');
    const routes = readDestinationRange(s.destinations, w);
    check(routes?.rows.length === 36 && routes.answerOnly === 22 && routes.both === 13
      && routes.summariesFirst === 0 && routes.projection === 1 && routes.rows.at(-1).source === 3149
      && routes.rows.at(-1).first === 'projection', 'F02_ROUTES');
    const reads = s.report.actions.filter(a => a.tool === 'read_file' && a.originQ >= 86 && a.originQ <= 120);
    const last = reads.find(a => a.observedAt === 3149);
    check(reads.length === 40 && reads.filter(a => a.error === false && a.entered).length === 36
      && reads.filter(a => a.nextReceiptBoundary === 'forwarded').length === 39
      && last?.nextReceiptQ === 121 && last.nextReceiptBoundary === 'projection' && last.error === false,
      'F02_PROJECTION_ONLY');
    const batch = s.report.requests.slice(85, 120).flatMap(q => q.tries);
    check(batch.length === 35 && batch.every(t => t.terminal && t.state === 'settled')
      && batch.reduce((n, t) => n + t.tokens, 0) === 207099, 'F02_TOTAL');
    check(s.report.requests[120]?.tries[0]?.state === 'missing'
      && !frame.local[3155], 'F02_UNKNOWN_TAIL');
  }
}

function emptyAt(s, at, frame) {
  if (at < 13) {
    check(!frame.local[13], 'S01_EARLY');
    return;
  }
  const end = frame.data.events.find(e => e.traceSeq === 13);
  const v = frame.local[13];
  check(end.fields.finish === 'length' && end.fields.validTerminal && end.purpose === 'summary'
    && v.reasoning_content.length > 0 && !v.content && !v.tools.length, 'S01_EMPTY');
  const u = end.fields.usage;
  check(u.completionTokens === 2048 && u.reasoningTokens === 2048, 'S01_ACCOUNTING');
}

// Freeze the observation points. These are regression assertions based on
// previous findings, not an independent re-discovery of their causes.
const cases = new Map([
  ['short/contrast-17', [[12, 13], emptyAt]],
  ['river', [[1648, 1799, 1818, 2124, 2213, 3155], riverAt]],
  ['ruff-control', [[818, 824, 830, 831, 833, 834, 839, 844, 845, 900, 909, 927, 929, 930, 979,
    980, 993, 999, 1000], controlAt]],
  ['ruff-heal', [[2435, 2436, 2829, 2835, 2836, 2837], blockedAt]],
  ['ruff-carry', [[939, 946, 951, 952, 1070, 1071, 1180, 1181, 2094, 2095], carryAt]],
]);

function withdraw(frame) {
  const none = examine({ ...frame, local: {} }, frame.through);
  const outputs = examine(withoutInputs(frame), frame.through);
  const all = examine(frame, frame.through);
  for (const candidate of [none, outputs]) {
    check(same(all.report, candidate.report), 'PUBLIC_DEPENDS_ON_LOCAL_BODY');
    check(!candidate.history.records.length && !candidate.destinations.reads.length && !candidate.lines.checks.length
      && !candidate.splits.splits.length && !candidate.trails.length
      && !candidate.revisions.covered && !candidate.citations.mismatches.length
      && !candidate.tables.covered, 'INVENTED_MATERIAL');
  }
  return all;
}

// Revisit the lead at the location printed by the full report. Later
// corroboration can be added on that report, but the lead and its past
// evidence have to exist already. Count duplicate links independently.
export function checkAttribution(full, at) {
  const atPoint = at.anomalies.filter(x => x.seq === at.through);
  const earlier = x => ({ code: x.code, evidence: x.evidence.filter(n => n <= at.through) });
  const sorted = list => list.map(x => JSON.stringify(earlier(x))).sort();
  const expected = full.anomalies.filter(x => x.seq === at.through);
  const active = atPoint.filter(x => expected.some(y => y.code === x.code));
  check(same(sorted(expected), sorted(active)), 'UNSUPPORTED_ALERT_ANCHOR');
}

// Accept a directory of complete application exports, never companion
// files. This mode can be used with the default offline audit corpus.
export function replayPublic(directory) {
  const names = readdirSync(directory).filter(name => /\.jsonl?$/i.test(name));
  check(names.length > 0, 'EMPTY_DIRECTORY');
  let alerts = 0, cursors = 0;
  for (const name of names) {
    const { bundle } = readExport(join(directory, name));
    const report = diagnose(bundle);
    alerts += report.anomalies.length;
    for (const at of new Set(report.anomalies.map(x => x.seq))) {
      const cut = frameWindow(bundle, at);
      const partial = diagnose(cut.data, at);
      check(same(partial, diagnose(bundle, at)), 'INCONSISTENT_PUBLIC_PREFIX');
      checkAttribution(report, partial);
      cursors++;
    }
  }
  return { archives: names.length, alerts, cursors };
}

export function replayEvidence(index, roots) {
  validateIndex(index, roots);
  let cursors = 0, terminals = 0, controls = 0, alerts = 0;
  const covered = new Set();
  const reuse = { records: 0, replay: 0, skipped: 0, messages: 0, tools: 0 };
  for (const [name, a] of Object.entries(index.archives)) {
    let progress = 'open';
    try {
      const dir = name.startsWith('short/') ? join(roots.short, name.slice(6)) : join(roots.field, name);
      const frame = reviewFrame(dir, { allowUnobservedTail: name === 'river' });
      progress = 'complete';
      const s = withdraw(frame);
      const w = inputHistoryRange(s.history, 1, s.report.requests.length);
      check(w && !s.history.incomplete, 'HISTORY_GAPS');
      reuse.records += w.data.length;
      reuse.replay += w.replay;
      reuse.skipped += w.skipped.length;
      reuse.messages += w.messages;
      reuse.tools += w.tools;
      const qs = s.report.requests.slice(a.firstQ - 1, a.firstQ - 1 + a.sent);
      check(qs.length === a.sent && qs.every(q => q.tries.length === 1 && frame.local[q.tries[0].end]), 'MISSING_CALL');
      terminals += qs.length;
      controls += 2;
      const [cuts, verify] = cases.get(name) ?? [[]];
      const fixed = new Set(cuts);
      for (const lead of s.report.anomalies) fixed.add(lead.seq);
      alerts += s.report.anomalies.length;
      for (const [key, point] of Object.entries(index.endpoints)) {
        if (key.startsWith(name + ':')) { fixed.add(point.seq); covered.add(key); }
      }
      for (const q of qs) {
        const end = q.tries[0].end;
        fixed.add(end - 1);
        fixed.add(end);
      }
      for (const at of fixed) {
        progress = '#' + at;
        const observations = verifyCursor(frame, at);
        checkAttribution(s.report, observations.report);
        if (cuts.includes(at)) verify(observations, at, cutFrame(frame, at));
        cursors++;
      }
    } catch (e) {
      const reason = e instanceof Failure ? e.message : 'REPLAY_ERROR';
      throw new Failure(name + ' ' + progress + ' ' + reason);
    }
  }
  check(same(reuse, { records: 470, replay: 197, skipped: 4, messages: 8730, tools: 4079 }), 'HISTORY_TOTALS');
  return { archives: Object.keys(index.archives).length, terminals, anchors: covered.size, reuse,
    cursors, alerts, controls, fixedCases: cases.size };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, short, field, extra] = process.argv.slice(2);
  const exportsOnly = flag === '--diagnostics' && short && field === undefined;
  if (!exportsOnly && (flag !== '--archives' || !short || !field || extra !== undefined)) {
    throw Error('Usage: node scripts/eval/check-replay-evidence.mjs (--archives SHORT_ROOT FIELD_ROOT | --diagnostics DIRECTORY)');
  }
  try {
    if (exportsOnly) console.log(JSON.stringify(replayPublic(short)));
    else {
      const index = JSON.parse(readFileSync(new URL('../../docs/work/v0.6.0-findings.json', import.meta.url), 'utf8'));
      console.log(JSON.stringify(replayEvidence(index, { short, field })));
    }
  } catch (e) {
    console.error(e instanceof Failure ?
      e.message : 'Index or local study export unavailable');
    process.exitCode = 1;
  }
}
