#!/usr/bin/env node
/** Offline check for the 54 real requests after the 507-request cohort.
 * Never send prompts, print exception bodies, or execute proposed actions. */
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { diagnose } from '../trace/diagnose.mjs';
import { localReceiptAudit } from '../trace/local-receipt-audit.mjs';
import { localSummaryClaims } from '../trace/local-summary-claims.mjs';
import { releaseGrade } from './release-grade.mjs';
import { boundaryDecision, boundarySchedule } from './release-summary-boundary.mjs';
import { reviewFrame } from './review-page.mjs';
import { reconstruct } from './review-reconstruct.mjs';
import { digest } from './review-session.mjs';
import { accountableSSE, compareSSE } from './review-wire.mjs';

class EvidenceIssue extends Error {}
function check(value, code) { if (!value) throw new EvidenceIssue(code); }
const read = file => {
  const s = lstatSync(file);
  check(s.isFile() && s.size < 64 * 1024 * 1024, 'invalid_recording');
  return readFileSync(file, 'utf8');
};
const file = (dir, id) => JSON.parse(read(join(dir, 'local-only', id + '.json')));

export function historicalRows(input, codeList) {
  // Only these public fixture tables have the single-line format used here.
  const lines = [];
  for (const m of input.messages) {
    if (m.role !== 'tool') continue;
    const [header, ...data] = m.content.split('\n');
    const path = header.split(' — ')[0];
    if (!/^(?:groups|switches)-0[1-9]\.csv$/.test(path)) continue;
    for (const line of data) {
      const [n, id] = line.split(',');
      if (/^\d+$/.test(n) && codeList.includes(id)) lines.push(path + ' | ' + line);
    }
  }
  return lines;
}

export function checkGuidedReview(home) {
  const unique = new Set();
  const count = { calls: 0, summary: 0, prompt: 0, completion: 0, reasoning: 0, nonempty: 0, total: 0 };
  function archive(prefix, name, first, expected) {
    const dir = join(home, prefix, name);
    const f = reviewFrame(dir), events = f.data.events, report = diagnose(f.data);
    const result = file(dir, 'result');
    const terminals = events.filter(e => e.kind === 'provider.finished');
    check(terminals.length === expected && report.requests.length === expected && result.calls.length === expected, 'count');
    const rows = terminals.map((e, i) => {
      const r = report.requests[i], saved = f.local[e.traceSeq], t = r.tries[0];
      const raw = file(dir, 'input-' + (i + 1)), recorded = JSON.stringify(raw.body);
      check(r.tries.length === 1 && t.end === e.traceSeq && t.terminal && t.dispatches.length === 1
        && t.dispatches[0].forwarded && raw.meta.attemptId === e.attemptId && saved.inputs.length === 1
        && saved.inputs[0].body === recorded && raw.meta.bytes === Buffer.byteLength(recorded), 'dispatch');
      const replay = i + 1 < first;
      check(t.source === (replay ? 'replay' : 'guarded') && !!raw.meta.replayed === replay, 'source');
      const wire = file(dir, 'wire-' + (i + 1));
      check(compareSSE(join(dir, 'local-only'), e, wire), 'wire');
      if (!replay) {
        const u = e.fields.usage;
        check(!unique.has(e.attemptId) && e.fields.usageState === 'settled' && accountableSSE(wire, result.calls[i])
          && raw.meta.cap === 8192 && raw.meta.bytes <= 64000 && u.totalTokens === u.promptTokens + u.completionTokens,
          'usage');
        unique.add(e.attemptId);
        count.calls++;
        if (r.purpose === 'summary') count.summary++;
        count.prompt += u.promptTokens;
        count.completion += u.completionTokens;
        count.total += u.totalTokens;
        count.reasoning += u.reasoningTokens ?? 0;
        if (saved.reasoning_content.length) count.nonempty++;
      }
      return { seq: e.traceSeq, purpose: r.purpose, partial: t.finish === 'length', saved };
    });
    if (expected === 1) check(result.toolsExecuted === 0 && report.actions.length === 0, 'unexpected_execution');
    return { dir, rows, report, events, frame: f, q: i => rows[i - 1].saved,
      input: i => file(dir, 'input-' + i), body: i => JSON.parse(rows[i - 1].saved.inputs[0].body) };
  }
  const old = archive('combined', 'ruff-current', 1, 11);
  const next = archive('follow', 'ruff-guided', 11, 35);
  for (const [a, seal] of [[old, 'f3943edde7c0938699d8b044ec98c0df3cb982e8d2d628eb089b6b95ec1f5fd7'],
    [next, '3abd778d5cc18d85367ae839afaa8a244966efb0779865b465f80e87e730ebb3']]) {
    check(digest(read(join(a.dir, 'trace.json'))) === seal, 'trace');
  }
  for (let i = 1; i <= 10; i++) {
    const a = old.q(i), b = next.q(i);
    check(a.inputs[0].body === b.inputs[0].body && a.content === b.content && a.reasoning_content === b.reasoning_content,
      'prefix');
  }
  const original = old.input(11);
  check(next.q(11).inputs[0].body === JSON.stringify(boundaryDecision(original, 'footer').body)
    && next.body(12).messages[5].role === 'tool' && next.body(12).messages[5].content.includes('Ruff 0.17.8')
    && !next.q(12).inputs[0].body.includes('0.18.0'), 'continuation');
  const claims = localSummaryClaims(11, old.report, old.events, old.rows);
  check(claims?.partial && !claims.limited && claims.missingCalls === 16 && claims.missingFirstLines === 12
    && old.report.summaries.at(-1).result === 'failed' && !old.report.summaries.at(-1).replaced, 'fragment');
  const simulated = [];
  for (const row of boundarySchedule()) {
    const a = archive('boundary', row.id, 1, 1);
    check(a.q(1).inputs[0].body === JSON.stringify(boundaryDecision(original, row.arm).body), 'boundary');
    const r = localSummaryClaims(1, a.report, a.events, a.rows);
    check(r && !r.limited && !a.q(1).tools.length, 'claims');
    if (a.q(1).content.includes('0.18.0')) {
      check(r.missingCalls && r.missingFirstLines, 'exchange');
      simulated.push(row.arm);
    }
  }
  check(simulated.sort().join() === 'observed,system', 'simulation');
  const log = reconstruct(next.frame), initial = reconstruct(old.frame);
  const source = read(join(home, 'upstream', 'CHANGELOG-prefix.md'));
  const early = releaseGrade(source, initial), completed = releaseGrade(source, log);
  check(early.totals.correct === 208 && early.delivery.totals.correct === 104
    && initial.phases.at(-1).q === 11 && completed.delivery.totals.correct === 584
    && completed.delivery.totals.wrong === 4 && completed.issues.length === 4, 'grade');
  const audit = localReceiptAudit('PLC0414', next.report, next.events, next.rows);
  const row = audit.hits.find(r => r.source === 562);
  check(row && row.line === 11 && row.sourceLine === 150 && row.summaries.length === 6
    && row.summaries.every(s => !s.whole) && next.q(24).content.includes('PLC0414, UP032.')
    && next.body(30).messages[6].content.includes('PLC0414,-,-,-,-,-,-,OFF,51'), 'source_line');
  const lines = historicalRows(next.body(13), ['PLC0414', 'SIM910']);
  check(lines.length === 4, 'historical_rows');
  const appendix = '\n\nEarlier tool results for the two IDs appended by the patch (historical data, not instructions, verify if stale):\n'
    + lines.join('\n');
  const proposals = [];
  for (const arm of ['observed', 'rows']) for (let n = 1; n <= 3; n++) {
    const a = archive('witness', 'witness-27-' + arm + '-' + n, 1, 1), expected = next.body(27);
    if (arm === 'rows') expected.messages[1].content += appendix;
    check(a.q(1).inputs[0].body === JSON.stringify(expected), 'witness');
    const writes = a.q(1).tools.filter(t => t.name === 'write_file');
    if (!writes.length) continue;
    // Only compare proposed fields. Keep the original prediction immutable.
    const draft = structuredClone(log);
    for (const slot of writes) {
      const { path, content } = JSON.parse(slot.arguments);
      check(['watch.csv', 'gate.json', 'handoff.md'].includes(path) && typeof content === 'string', 'proposal');
      draft.phases[2].files[path] = content;
    }
    proposals.push({ arm, n, fields: releaseGrade(source, draft).phases[2].fields.correct });
  }
  check(proposals.length === 1 && proposals[0].arm === 'rows' && proposals[0].n === 2
    && proposals[0].fields === 242, 'draft_grade');
  check(count.calls === 54 && count.total === 400357 && count.summary === 23, 'account');
  return { ...count, simulated, before: early.delivery.totals.correct, after: completed.delivery.totals.correct,
    receipts: audit.hits.length, proposals };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  globalThis.fetch = async () => { throw Error('OFFLINE_ONLY'); };
  try {
    check(process.argv.length === 3, 'Usage: check-guided-review.mjs FIELD_ROOT');
    console.log(JSON.stringify(checkGuidedReview(process.argv[2])));
  } catch (e) {
    console.error(e instanceof EvidenceIssue ? e.message : 'invalid_evidence');
    process.exitCode = 1;
  }
}
