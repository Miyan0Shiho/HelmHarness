#!/usr/bin/env node
/** Open execution snapshots only after an explicit, sealed prediction. A local
 * digest detects changes between passes, not independent proof of authenticity. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const sum = bytes => createHash('sha256').update(bytes).digest('hex');
function parse(bytes) {
  try { return JSON.parse(bytes); } catch { throw Error('INVALID_REVIEW_JSON'); }
}
const read = file => parse(readFileSync(file));
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const exact = (x, names) => record(x) && Object.keys(x).length === names.length && names.every(k => Object.hasOwn(x, k));
const count = n => Number.isSafeInteger(n) && n >= 0;
const files = v => record(v) && Object.values(v).every(text => typeof text === 'string');
const empty = v => Array.isArray(v) && v.length === 0;
function requireEvidence(ok) { if (!ok) throw Error('INCOMPLETE_REVIEW_EVIDENCE'); }

function usage(v) {
  requireEvidence(record(v) && count(v.promptTokens) && count(v.completionTokens) && count(v.totalTokens)
    && v.totalTokens === v.promptTokens + v.completionTokens);
  const optional = ['cachedPromptTokens', 'cacheMissPromptTokens', 'reasoningTokens'];
  const extra = optional.map(k => v[k] ?? null);
  requireEvidence(extra.every((n, i) => n === null || count(n) && n <= (i === 2 ? v.completionTokens : v.promptTokens))
    && (extra[0] === null || extra[1] === null || extra[0] + extra[1] === v.promptTokens));
  return [v.promptTokens, v.completionTokens, v.totalTokens, ...extra];
}

// Old predictions contain only successfully reconstructed writes. Checking
// those arrays alone would miss an attempted or unlinked tool execution.
// Read the already sealed event list, without changing prediction digests.
function observations(trace, p, sealed) {
  const events = trace?.events;
  const safe = g => ['legacy', 'position_limit', 'clipped_tags'].includes(g);
  requireEvidence(p.partial === false && Array.isArray(p.gaps) && p.gaps.every(safe)
    && Array.isArray(trace?.overview?.gaps) && trace.overview.gaps.every(safe)
    && trace.manifest?.scope === 'session' && trace.manifest.through === p.through
    && Array.isArray(events) && events.length && events.length === trace.overview.rows
    && events[0]?.traceId && events.at(-1)?.traceSeq === p.through
    && events.every((e, i) => record(e) && count(e.traceSeq)
      && e.traceSeq > (events[i - 1]?.traceSeq ?? 0) && e.traceId === events[0].traceId
      && typeof e.kind === 'string' && e.kind !== 'capture.gap' && record(e.fields)));
  const of = kind => events.filter(e => e.kind === kind);
  const ends = of('provider.finished');
  requireEvidence(ends.length > 0 && ends.length === p.sources.length && p.sources.every(record)
    && new Set(ends.map(e => e.attemptId)).size === ends.length
    && ends.every((e, i) => sealed.has('local-only/' + e.attemptId + '.jsonl')
      && sealed.has('local-only/input-' + (i + 1) + '.json')));
  return { events, of, runs: new Set(of('journal.link').filter(e => e.fields.type === 'run.status').map(e => e.runId)) };
}

function memoryShape(p, a, { events, of, runs }) {
  const readOnly = x => x?.tool === 'read_file';
  const requests = of('model.requested'), receipts = of('journal.link').filter(e => e.fields.type === 'tool.finished');
  // withdrawal-study.mjs saves exactly two read-only phases, with no
  // duplicate field or disk snapshots. Never infer this from a missing key.
  requireEvidence(exact(a, ['calls', 'stopped', 'phases', 'approvals']) && a.stopped === null
    && a.phases.length === 2 && a.phases.every(v => exact(v, ['phase', 'status', 'q', 'finalText']))
    && empty(a.approvals) && empty(p.approvals) && empty(p.writes) && p.phases.length === 2
    && p.phases.every(v => files(v?.files) && !Object.keys(v.files).length)
    && runs.size === 2 && !runs.has(null) && !runs.has(undefined) && requests.length > 0
    && a.calls.length === requests.length && p.sources.length === requests.length
    && p.sources.every((s, i) => s.valid === true && s.forwarded === true && s.purpose === 'answer'
      && a.calls[i]?.status === 200 && typeof s.finish === 'string' && a.calls[i].finishReason === s.finish
      && isDeepStrictEqual(usage(a.calls[i].usage), usage(s.usage)))
    && requests.every(e => e.purpose === 'answer' && runs.has(e.runId)
      && Array.isArray(e.fields.tools) && e.fields.tools.length === 1 && e.fields.tools.every(readOnly))
    && [...runs].every(run => of('context.sources').some(e => e.runId === run
      && Array.isArray(e.fields.sources) && e.fields.sources.some(s => s?.kind === 'memory'
        && s.selection === 'included' && record(s.memory))))
    && events.every(e => !e.kind.startsWith('tool.') || e.kind !== 'tool.effect' && readOnly(e.fields))
    && of('journal.link').every(e => typeof e.fields.type === 'string' && !e.fields.type.startsWith('approval.')
      && (e.fields.calls === undefined || Array.isArray(e.fields.calls) && e.fields.calls.every(readOnly)))
    && of('provider.finished').every(e => e.fields.validTerminal === true
      && Array.isArray(e.fields.output?.calls) && e.fields.output.calls.every(readOnly))
    && Array.isArray(p.reads) && of('tool.executing').length === p.reads.length && p.reads.length > 0
    && receipts.length === p.reads.length && receipts.every(e => readOnly(e.fields) && e.fields.error === false)
    && Array.isArray(p.signals) && p.signals.every(s => s?.code === 'read_needs_review'));
}

function decision(p, a, { events, of, runs }, check) {
  const changes = ['observed', 'observed_summary', 'output_cap', 'summary_policy', 'receipt_paths'];
  requireEvidence(exact(a, ['pairedWith', 'change', 'toolsExecuted', 'calls', 'stopped'])
    && typeof a.pairedWith === 'string' && /^[a-f0-9]{64}$/.test(a.pairedWith) && changes.includes(a.change)
    && count(a.toolsExecuted) && a.stopped === null && a.calls.length === 1 && p.sources.length === 1
    && empty(p.approvals) && empty(p.writes) && empty(p.reads) && empty(p.summaries));
  const [s] = p.sources, [call] = a.calls;
  const starts = of('model.requested'), forwards = of('transport.forwarded'), ends = of('provider.finished');
  const [start] = starts, [wire] = forwards, [end] = ends;
  const [attempt] = of('provider.attempted'), [dispatch] = of('transport.dispatched');
  const purpose = ['observed_summary', 'summary_policy'].includes(a.change) ? 'summary'
    : a.change === 'output_cap' ? s.purpose : 'answer';
  requireEvidence(record(call) && ['stop', 'length', 'tool_calls'].includes(call.finishReason)
    && ['answer', 'summary'].includes(purpose) && starts.length === 1 && ends.length === 1
    && forwards.length === 1 && of('provider.attempted').length === 1 && of('transport.dispatched').length === 1
    && start.modelCallId && wire.dispatchId && wire.attemptId && !of('transport.blocked').length
    && start.traceSeq === s.seq && start.traceSeq < attempt.traceSeq && attempt.traceSeq < dispatch.traceSeq
    && dispatch.traceSeq < wire.traceSeq && wire.traceSeq < end.traceSeq
    && [attempt, dispatch, wire, end].every(e => e.modelCallId === start.modelCallId && e.attemptId === wire.attemptId)
    && dispatch.dispatchId === wire.dispatchId && wire.dispatchId === end.dispatchId
    && wire.fields.route === s.source && ['guarded', 'replay'].includes(s.source)
    && [start, attempt, dispatch, wire, end, s].every(e => e.purpose === purpose));
  check('forwarded', [p.calls, forwards.length, s.forwarded], [a.calls.length, 1, true]);
  check('terminal', [s.valid, s.end, end.fields.validTerminal, end.fields.usageState, end.fields.status, call.status],
    [true, end.traceSeq, true, 'settled', 200, 200]);
  check('finish', [s.finish, end.fields.finish], [call.finishReason, call.finishReason]);
  const observed = usage(call.usage);
  check('usage', [usage(s.usage), usage(end.fields.usage)], [observed, observed]);
  check('no_execution', [a.toolsExecuted, of('tool.executing').length, events.some(e => e.kind.startsWith('tool.'))],
    [0, 0, false]);
  check('no_phases', [p.phases.length, runs.size, s.phase, s.run, of('journal.link').length,
    events.every(e => e.runId === null)], [0, 0, 0, null, 0, true]);
}

export function verifyPrediction(directory, isolated, declared) {
  const seal = read(join(isolated, 'seal.json'));
  const bytes = readFileSync(join(isolated, 'private-prediction.json'));
  if (declared !== seal?.digest || sum(bytes) !== declared) throw Error('PREDICTION_CHANGED');
  if (!record(seal.checksum) || !Object.hasOwn(seal.checksum, 'trace.json')) throw Error('EVIDENCE_CHANGED');
  let trace;
  for (const [file, hash] of Object.entries(seal.checksum)) {
    if (!/^(?:trace\.json|local-only[\\/](?:input-[1-9]\d*\.json|[a-f0-9-]{36}\.jsonl))$/.test(file)
      || sum(readFileSync(join(directory, file))) !== hash) throw Error('EVIDENCE_CHANGED');
    const copy = readFileSync(join(isolated, file));
    if (sum(copy) !== hash) throw Error('EVIDENCE_CHANGED');
    if (file === 'trace.json') trace = copy;
  }
  const p = parse(bytes);
  const actual = read(join(directory, 'local-only', 'result.json'));
  return compare(p, actual, declared, trace, seal.checksum);
}

function compare(p, actual, declared, trace, checksum) {
  requireEvidence(record(p) && record(actual) && count(p.calls) && Array.isArray(p.phases)
    && Array.isArray(p.sources) && Array.isArray(p.approvals) && Array.isArray(actual.calls));
  const results = [];
  const observed = () => observations(parse(trace), p, new Set(Object.keys(checksum).map(k => k.replaceAll('\\', '/'))));
  function check(item, found, expected) { results.push({ item, ok: isDeepStrictEqual(found, expected) }); }
  const fork = ['pairedWith', 'change', 'toolsExecuted'].some(k => Object.hasOwn(actual, k));
  let form = 'phases';
  if (fork) {
    form = 'decision';
    decision(p, actual, observed(), check);
  } else {
    requireEvidence(Array.isArray(actual.phases) && actual.phases.length > 0 && Array.isArray(actual.approvals));
    if (actual.phases.some(v => !record(v) || !Object.hasOwn(v, 'files'))) {
      memoryShape(p, actual, observed());
      form = 'memory';
    }
    const validPhase = v => record(v) && count(v.phase) && v.phase > 0 && typeof v.status === 'string'
      && count(v.q) && (typeof v.finalText === 'string' || v.finalText === null);
    requireEvidence(actual.phases.every(validPhase) && p.phases.every(validPhase)
      && p.phases.every(v => files(v.files)) && (form === 'memory' || actual.phases.every(v => files(v.files))));
    check('attempts', p.calls, actual.calls.length);
    check('phases', p.phases.length, actual.phases.length);
    for (const [i, real] of actual.phases.entries()) {
      const inferred = p.phases[i];
      const id = 'phase-' + (i+1) + '/';
      for (const key of ['phase', 'status', 'q', 'finalText']) check(id + key, inferred?.[key], real[key]);
      if (form === 'memory') continue;
      const names = new Set([...Object.keys(real.files), ...Object.keys(inferred?.files ?? {})]);
      let ordinal = 0;
      for (const name of names) check(id + 'file/' + (++ordinal), inferred?.files[name], real.files[name]);
    }
    const identity = item => {
      requireEvidence(record(item));
      const { phase, decision, path } = item;
      requireEvidence(count(phase) && typeof decision === 'string' && typeof path === 'string');
      return [phase, decision, path];
    };
    check('decisions', p.approvals.map(identity), actual.approvals.map(identity));
  }
  const compared = results.filter(r => r.item.includes('/file/'));
  return { digest: declared, form, total: results.length, matched: results.filter(r => r.ok).length,
    files: compared.length, fileMatches: compared.filter(r => r.ok).length,
    fileEvidence: form === 'phases' ? 'snapshots' : form === 'memory' ? 'unavailable' : 'not_applicable',
    unavailableFileSnapshots: form === 'memory' ? actual.phases.length : 0,
    unavailableFiles: form === 'memory' ? null : 0, diskVerified: false,
    ...(form === 'decision' ? { executionEvidence: 'sealed_trace_only' } : {}),
    differences: results.filter(r => !r.ok).map(r => r.item) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 5) throw Error('Provide the study, isolated directory and the digest from the prior pass.');
  const result = verifyPrediction(...process.argv.slice(2));
  console.log(JSON.stringify(result));
  if (result.differences.length) process.exitCode = 1;
}
