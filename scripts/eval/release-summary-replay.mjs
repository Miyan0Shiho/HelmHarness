#!/usr/bin/env node
/** Reattach a recorded summary to a byte-checked, offline Q1–10 prefix.
 * The original SSE is checked independently. Rebuilt streams preserve output
 * channels and usage, not frame boundaries or latency. Q12 is never sent. */
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { diagnose } from '../trace/diagnose.mjs';
import { wholeReadBody } from '../trace/local-read-receipt.mjs';
import { archivePrefix } from './field-replay.mjs';
import { releasePlan } from './release-study.mjs';
import { boundaryDecision, boundarySchedule, summaryDirective } from './release-summary-boundary.mjs';
import { reviewFrame } from './review-page.mjs';
import { replayResponse } from './review-replay.mjs';
import { digest, runStudy, save } from './review-session.mjs';
import { accountableSSE, compareSSE, observeSSE } from './review-wire.mjs';

class CheckFailed extends Error {}
function check(value, code) { if (!value) throw new CheckFailed(code); }
const local = dir => join(dir, 'local-only');
function read(dir, name) {
  const path = join(local(dir), name + '.json');
  const stat = lstatSync(path);
  check(stat.isFile() && stat.size < 8 * 1024 * 1024, 'recording_file');
  return JSON.parse(readFileSync(path, 'utf8'));
}
function verifyStream(dir, end, wire) {
  const f = end.fields;
  check(end.purpose === 'summary' && f.validTerminal && ['length', 'stop'].includes(f.finish)
    && accountableSSE(wire, { status: f.status, finishReason: f.finish, usage: f.usage })
    && compareSSE(local(dir), end, wire), 'summary_stream');
}

export function replaySchedule(mode) {
  const rows = boundarySchedule();
  if (mode === 'legacy') return [{ id: 'original', arm: 'observed' }, ...rows];
  check(mode === 'guided' || mode === 'guided-both', 'mode');
  return rows.filter(row => row.arm === (mode === 'guided' ? 'footer' : 'both'));
}

// Match both the projected request and the provider input. Even for a
// response-only replay a changed archived input is not acceptable.
function recording(home, source, before, row, mode) {
  const original = row.id === 'original';
  const dir = original ? source : join(home, 'boundary', row.id);
  const q = original ? 11 : 1;
  const expected = boundaryDecision(before, row.arm);
  const sample = read(dir, 'input-' + q);
  const frame = reviewFrame(dir);
  const ends = frame.data.events.filter(e => e.kind === 'provider.finished');
  check(ends.length === q, 'recording_length');
  const end = ends.at(-1), raw = frame.local[end.traceSeq];
  const wire = JSON.stringify(expected.body);
  check(raw.tools.length === 0 && raw.inputs.length === 1 && raw.inputs[0].body === wire
    && JSON.stringify(sample.body) === wire && JSON.stringify(sample.request) === JSON.stringify(expected.request),
    'recording_input');
  verifyStream(dir, end, read(dir, 'wire-' + q));
  const system = row.arm === 'system' || row.arm === 'both';
  // The old runtime has no footer option. Prove the unmodified input at
  // dispatch and verify the archived footer separately via boundaryDecision.
  const responseOnly = mode === 'legacy' && (row.arm === 'footer' || row.arm === 'both');
  const projected = responseOnly ? boundaryDecision(before, system ? 'system' : 'observed') : expected;
  return { dir, end, raw, system, responseOnly, recorded: wire,
    request: JSON.stringify(projected.request), runtime: JSON.stringify(projected.body) };
}

// A version in a summary is not a read receipt. Join the Q10 tool id, path,
// complete bytes and observed return to a specific tool message at Q12.
export function inspectNext(body, update, toolId, action, mark) {
  const tools = body.messages.filter(m => m.role === 'tool' && m.tool_call_id === toolId);
  const exact = !!toolId && tools.length === 1 && wholeReadBody('update.md', tools[0].content, action.read, mark) === update;
  return { update0178: exact && update.includes('0.17.8'),
    contains0180: JSON.stringify(body).includes('0.18.0') };
}

async function replayOne(plan, source, dest, row, sample, mode) {
  const replay = archivePrefix(source, 10);
  let candidate, stream, sent = 0;
  const run = await runStudy({
    ...plan, captureToolIds: true, stages: plan.stages.slice(0, 2), maxRequests: 12,
    // A second host opens after Q9. Changing instructions on the first
    // host would invalidate the shared Q6 summary and the entire prefix.
    get compaction() {
      return { ...(mode === 'legacy' ? { summaryBoundary: 'legacy' } : {}),
        ...(sample.system && replay.copied === 9 ? { summaryInstructions: summaryDirective } : {}) };
    },
  }, dest, {
    live: false, replay,
    preflight(meta, encoded) {
      if (meta.q === 12 && !candidate) candidate = encoded;
      return meta.q === 11 && meta.phase === 2 && meta.purpose === 'summary' && encoded === sample.runtime;
    },
    async send(_url, init, meta) {
      check(++sent === 1 && meta.q === 11 && init.body === sample.runtime, 'unexpected_send');
      stream = observeSSE(replayResponse(local(sample.dir), sample.end));
      return stream.response;
    },
  });
  check(replay.copied === 10, 'changed_prefix_Q' + (replay.copied + 1));
  check(sent === 1 && run.calls === 11 && run.phases.length === 2, 'runtime_Q11');
  const frame = reviewFrame(dest), report = diagnose(frame.data), events = frame.data.events;
  const q = report.requests[10], next = report.requests[11];
  const end = events.find(e => e.traceSeq === q.tries[0].end);
  const output = frame.local[end.traceSeq];
  verifyStream(dest, end, stream.result());
  check(isDeepStrictEqual(end.fields.usage, sample.end.fields.usage)
    && output.content === sample.raw.content && output.reasoning_content === sample.raw.reasoning_content
    && output.tools.length === 0 && end.fields.finish === sample.end.fields.finish, 'changed_response');
  check(output.inputs.length === 1 && output.inputs[0].body === sample.runtime
    && JSON.stringify(read(dest, 'input-11').request) === sample.request
    && (sample.runtime !== sample.recorded) === sample.responseOnly, 'runtime_input');
  check(events.filter(e => e.kind === 'transport.forwarded').length === 11
    && !events.some(e => e.traceSeq > q.seq && ['tool.executing', 'tool.returned', 'tool.effect'].includes(e.kind)),
    'unexpected_effect');
  const [prior, summary] = report.summaries;
  check(report.summaries.length === 2 && prior.replaced && prior.checkpoint && prior.requests.join() === '6'
    && summary.previous === prior.checkpoint && summary.requests.join() === '11' && summary.terminal > end.traceSeq
    && ['completed', 'failed', 'skipped'].includes(summary.result), 'checkpoint_chain');
  const size = summary.size, installed = summary.replaced;
  check((!size || size.checks) && installed === (summary.result === 'completed')
    && (installed ? size?.shrinks && summary.outputs.some(x => x.installed) && summary.checkpoint && summary.checkpoint !== prior.checkpoint
      : !summary.checkpoint && !summary.outputs.some(x => x.installed)), 'installation');
  check(report.requests.length === (candidate ? 12 : 11) && run.stopped === (candidate ? 'study_policy' : null),
    'request_count');
  let blocked = null;
  if (candidate) {
    const dispatch = next.tries[0].dispatches[0];
    check(installed && next.purpose === 'answer' && next.origin === 'blocked' && next.tries[0].state === 'notDispatched'
      && dispatch.reason === 'study_policy' && !dispatch.forwarded
      && dispatch.checkedBytes === Buffer.byteLength(candidate), 'Q12_not_blocked');
    const actions = report.actions.filter(a => a.originQ === 10 && a.tool === 'read_file' && a.path.includes('update.md'));
    const action = actions[0];
    const raw = frame.local[report.requests[9].tries[0].end];
    const tools = raw.tools.filter(t => t.name === 'read_file' && JSON.parse(t.arguments).path === 'update.md');
    check(actions.length === 1 && action.originState === 'answer_matched' && action.rawEqualsReceipt
      && action.observedAt != null && action.observedAt < q.seq
      && !action.error && tools.length === 1 && tools[0].id, 'Q10_receipt');
    const mark = events.find(e => e.traceSeq === action.returned).fields.read;
    blocked = inspectNext(JSON.parse(candidate), plan.stages[1].add['update.md'], tools[0].id, action, mark);
  }
  return { id: row.id, exactWire: !sample.responseOnly, responseOnly: sample.responseOnly,
    archivedWire: digest(sample.recorded), runtimeWire: digest(sample.runtime),
    finish: end.fields.finish, result: summary.result, installed,
    shrink: size ? { before: size.before, after: size.after, shrinks: size.shrinks } : null,
    summary0180: output.content.includes('0.18.0'), blocked };
}

export async function checkSummaryReplays(home, dest, mode = 'legacy') {
  const source = join(home, 'combined', 'ruff-current');
  const before = read(source, 'input-11');
  const upstream = name => readFileSync(join(home, 'upstream', name), 'utf8');
  const plan = releasePlan(upstream('CHANGELOG-prefix.md'), upstream('LICENSE-prefix.txt'), 'pressure');
  check(plan.stages[0].reopen, 'missing_reopen');
  const schedule = replaySchedule(mode);
  mkdirSync(dest, { mode: 0o700 });
  const results = [], attempts = new Set();
  for (const row of schedule) {
    try {
      const sample = recording(home, source, before, row, mode);
      check(sample.end.attemptId && !attempts.has(sample.end.attemptId), 'duplicate_recording');
      attempts.add(sample.end.attemptId);
      results.push(await replayOne(plan, source, join(dest, row.id), row, sample, mode));
    } catch (error) {
      // No assertion excerpts, paths, user data or model text in the CLI.
      throw new CheckFailed(row.id + '/' + (error instanceof CheckFailed ? error.message : 'invalid_evidence'));
    }
  }
  const report = { mode, live: 0, prefix: 10, results };
  save(join(dest, 'summary.json'), report);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  globalThis.fetch = async () => { throw Error('OFFLINE_ONLY'); };
  const [, , home, dest, flag] = process.argv;
  try {
    check(process.argv.length === 4 || process.argv.length === 5 && ['--guided', '--guided-both'].includes(flag),
      'Usage: release-summary-replay.mjs FIELD_ROOT NEW_DIRECTORY [--guided|--guided-both]');
    console.log(JSON.stringify(await checkSummaryReplays(home, dest, flag?.slice(2))));
  } catch (error) {
    console.error(error instanceof CheckFailed ? error.message : 'SUMMARY_REPLAY_FAILED');
    process.exitCode = 1;
  }
}
