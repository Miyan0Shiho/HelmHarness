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
  const splits = localSplits(rows, report, events);
  const revisions = localRevisions(rows, report, events, true);
  const trails = splits.splits.map(c => localSplitTrail(c, rows, report, events, revisions));
  const tables = localTables(rows, report, events);
  const citations = localCitations(rows, report, events);
  return { report, splits, revisions, trails, tables, citations };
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

function carryAt(s, at) {
  const { revisits, anomalies } = s.report;
  check(revisits.length === Number(at >= 1181), 'R06_EARLY');
  const flags = anomalies.filter(x => x.code === 'reads_after_verified_write');
  check(flags.length === revisits.length, 'R06_FLAG');
  if (revisits.length) {
    const [r] = revisits;
    check(r.checkedQ === 17 && r.trigger === 1181 && flags[0].seq === r.trigger, 'R06_TRIGGER');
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
  ['ruff-carry', [[939, 946, 1180, 1181, 2094, 2095], carryAt]],
]);

function withdraw(frame) {
  const none = examine({ ...frame, local: {} }, frame.through);
  const outputs = examine(withoutInputs(frame), frame.through);
  const all = examine(frame, frame.through);
  for (const candidate of [none, outputs]) {
    check(same(all.report, candidate.report), 'PUBLIC_DEPENDS_ON_LOCAL_BODY');
    check(!candidate.splits.splits.length && !candidate.trails.length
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
  for (const [name, a] of Object.entries(index.archives)) {
    let progress = 'open';
    try {
      const dir = name.startsWith('short/') ? join(roots.short, name.slice(6)) : join(roots.field, name);
      const frame = reviewFrame(dir, { allowUnobservedTail: name === 'river' });
      progress = 'complete';
      const s = withdraw(frame);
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
  return { archives: Object.keys(index.archives).length, terminals, anchors: covered.size,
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
