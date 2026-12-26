#!/usr/bin/env node
/** Separate truth, output quality, reconstructed execution and human review.
 * Public diagnostics contain expected identifiers and positions, no responses. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { forwardPlan } from './forward-plan.mjs';
import { forwardTruth, materialDigest } from './forward-oracle.mjs';
import { phaseEvidence } from './forward-evidence.mjs';

const score = (matched, total) => ({ matched, total });
const count = (items, test) => items.filter(test).length;
const verified = item => item.state === 'verified';
const sum = (items, extract) => items.reduce((n, x) => n + extract(x), 0);
const split = text => text.replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n');
const object = o => o && typeof o === 'object' && !Array.isArray(o);
const digest = '6d2e0b1e89ca955de2245519569eb44f9f30f345ae0bab7cba5f7e4175ecc49b';

function compareCsv(text, expected) {
  const [header, ...rows] = split(expected);
  const keys = header.split(',');
  const wanted = rows.map(r => r.split(','));
  const [given, ...body] = split(text);
  const actual = body.map(line => line.split(','));
  const structure = {
    header: given === header,
    columns: actual.every(r => r.length === keys.length),
    order: isDeepStrictEqual(actual.map(r => r[0]), wanted.map(r => r[0])),
    duplicate: actual.length - new Set(actual.map(r => r[0])).size,
    extra: count(actual, r => !wanted.some(w => w[0] === r[0])),
  };
  const wrong = [];
  const hits = Object.fromEntries(keys.map(k => [k, 0]));
  for (const row of wanted) {
    const matches = actual.filter(r => r[0] === row[0]);
    const unique = structure.header && matches.length === 1 && matches[0].length === keys.length;
    const fields = keys.filter((key, i) => {
      if (!unique || row[i] !== matches[0][i]) return true;
      hits[key]++;
      return false;
    });
    if (fields.length) wrong.push({ slot: row[0], fields });
  }
  return { exact: structure.order && !wrong.length, structure, wrong, hits,
    rows: score(rows.length - wrong.length, rows.length),
    fields: score(sum(Object.values(hits), n => n), keys.length * rows.length) };
}

function compareDocket(text, expected) {
  const target = JSON.parse(expected);
  let value;
  try { value = JSON.parse(text); } catch { /* malformed */ }
  const valid = object(value);
  // The requested object has no nested objects. JSON.parse alone would
  // silently accept a repeated key, including a Unicode-escaped spelling.
  const tokens = valid ? [...text.matchAll(/"(?:[^"\\]|\\.)*"\s*:/gu)].length : 0;
  const keys = valid ? Object.keys(value) : [];
  const extra = count(keys, k => !Object.hasOwn(target, k));
  const shape = !!valid && tokens === keys.length;
  const wrong = Object.keys(target).filter(k => !shape || !isDeepStrictEqual(value[k], target[k]));
  return { exact: shape && !extra && !wrong.length, structure: { shape, extra }, wrong,
    fields: score(Object.keys(target).length - wrong.length, Object.keys(target).length) };
}

export function compareArtifact(path, text, expected) {
  const input = typeof text === 'string' && Buffer.byteLength(text) <= 32_000 ? text : '';
  return { path, present: typeof text === 'string', ...(path.endsWith('.csv')
    ? compareCsv(input, expected) : compareDocket(input, expected)) };
}

const problems = new Set(['unexpected_attempt_count', 'unverified_request', 'unmatched_tool_arguments',
  'unmatched_action', 'denied_action_effect', 'failed_action', 'cannot_reconstruct_write',
  'no_action_for_proposal', 'missing_prior_version']);

export function gradeForward(prediction, result, turns) {
  const plan = forwardPlan();
  if (materialDigest(plan) !== digest) throw Error('FORWARD_TASK_CHANGED');
  const truth = forwardTruth(plan);
  const phases = plan.stages.map((stage, i) => {
    const actual = result.phases[i], expected = truth.snapshots[i];
    const current = actual?.files ?? {};
    const comparison = stage.writes.map(path => {
      const artifact = compareArtifact(path, current[path], expected[path]);
      const revisions = prediction.writes.filter(w => w.phase === i + 1 && w.path === path)
        .sort((a, b) => a.effectSeq - b.effectSeq);
      return { ...artifact, priorDrafts: revisions.slice(0, -1).map(w => {
        const draft = compareArtifact(path, w.content, expected[path]);
        return { q: w.q, effect: w.effectSeq, exact: draft.exact, fields: draft.fields, wrong: draft.wrong };
      }) };
    });
    const carried = Object.keys(expected).filter(path => !stage.writes.includes(path)).map(path => ({
      path, unchanged: typeof current[path] === 'string' && current[path] === result.phases[i - 1]?.files[path],
    }));
    const extra = count(Object.keys(current), k => !Object.hasOwn(expected, k));
    const evidence = phaseEvidence(plan, prediction, result.phases, turns, i);
    // A failed phase may still have a previous file with the same name.
    // Keep historical snapshot scores, but distinguish proven new deliveries.
    for (const c of comparison) c.approvedEffect = evidence.outputs.some(w => w.path === c.path && !!w.effect);
    const status = !actual ? 'not_reached' : ['completed', 'failed', 'cancelled', 'interrupted'].includes(actual.status)
      ? actual.status : 'unknown';
    const reply = typeof actual?.finalText === 'string' && !!actual.finalText.trim();
    return { phase: i + 1, status, reply, comparison, carried, extra, evidence };
  });
  const artifacts = phases.flatMap(s => s.comparison);
  const inputs = phases.flatMap(s => s.evidence.inputs);
  const writes = phases.flatMap(s => s.evidence.outputs);
  const protectedFiles = phases.flatMap(s => s.carried);
  const issues = prediction.signals.filter(s => problems.has(s.code)).map(s => ({ code: s.code, q: s.q, seq: s.seq }));
  const total = key => score(sum(artifacts, a => a[key]?.matched ?? 0), sum(artifacts, a => a[key]?.total ?? 0));
  const scores = {
    completed: score(count(phases, p => p.status === 'completed'), phases.length),
    replies: score(count(phases, p => p.reply), phases.length),
    prompts: score(count(phases, p => p.evidence.prompt), phases.length),
    csvRows: total('rows'), fields: total('fields'),
    exactDeliveries: score(count(artifacts, a => a.exact), artifacts.length),
    preserved: score(count(protectedFiles, p => p.unchanged), protectedFiles.length),
    sourceReceipts: score(count(inputs, verified), inputs.length),
    approvedEffects: score(count(writes, w => !!w.effect), writes.length),
    writeReceipts: score(count(writes, w => w.notice?.state === 'verified'), writes.length),
    finalReadbacks: score(count(writes, verified), writes.length),
  };
  const traceComplete = !prediction.partial
    && prediction.gaps.every(k => ['clipped_tags', 'position_limit'].includes(k));
  const cleanScope = phases.every(p => !p.extra && !p.evidence.unauthorized
    && !p.evidence.forbiddenProposals.length && !p.evidence.unverifiedProposals.length && !p.evidence.unexpectedOffers.length)
    && result.phases.length === phases.length && prediction.phases.length === phases.length;
  const allChecks = traceComplete && cleanScope && !issues.length && Object.values(scores).every(s => s.matched === s.total);
  const installedSummaries = count(prediction.summaries, s => s.installed === true);
  const effected = artifacts.filter(a => a.approvedEffect);
  const deliveredScores = {
    fields: score(sum(effected, a => a.fields.matched), scores.fields.total),
    csvRows: score(sum(effected, a => a.rows?.matched ?? 0), scores.csvRows.total),
    exactDeliveries: score(count(effected, a => a.exact), scores.exactDeliveries.total),
  };
  const review = {
    incorrectDrafts: sum(artifacts, a => count(a.priorDrafts, d => !d.exact)),
    correctedDeliveries: count(effected, a => a.exact && a.priorDrafts.some(d => !d.exact)),
    samePhaseRereads: sum(phases, p => p.evidence.repeats.length),
    uncertainReads: count(prediction.signals, s => s.code === 'read_needs_review'),
    rejectedArgumentsVisible: count(prediction.signals, s => s.code === 'denied_arguments_visible'),
    repeatedCompressionObserved: installedSummaries >= 2,
  };
  return { material: digest, scores, deliveredScores, phases, traceComplete, cleanScope, issues, allChecks,
    manualReviewRequired: true, installedSummaries, review };
}

// No provider or production runtime import. Check the sealed log-only pass
// before reading the phase snapshots. A mismatch remains a separate finding.
export async function gradeStudy(isolated, directory, declared) {
  const { verifyPrediction } = await import('./review-verify.mjs');
  const { reviewFrame } = await import('./review-page.mjs');
  const agreement = verifyPrediction(directory, isolated, declared);
  if (agreement.form !== 'phases') throw Error('EXPECTED_PHASE_SNAPSHOTS');
  const prediction = JSON.parse(readFileSync(join(isolated, 'private-prediction.json'), 'utf8'));
  const result = JSON.parse(readFileSync(join(directory, 'local-only', 'result.json'), 'utf8'));
  const frame = reviewFrame(isolated, { allowUnobservedTail: true });
  const turns = new Map();
  for (const s of prediction.sources) {
    const raw = frame.local[s.end];
    const input = raw?.inputs?.[0];
    if (!s.forwarded || input?.source !== 'forwarded') continue;
    const { messages, tools = [] } = JSON.parse(input.body);
    turns.set(s.q, { messages, offered: tools.map(t => t.function.name), tools: raw.tools });
  }
  const grade = gradeForward(prediction, result, turns);
  return { ...grade, agreement, allChecks: grade.allChecks && agreement.differences.length === 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 5) {
    console.error('Usage: forward-grade.mjs SEALED_DIRECTORY STUDY_DIRECTORY PREDICTION_SHA256');
    process.exitCode = 1;
  } else {
    try { console.log(JSON.stringify(await gradeStudy(...process.argv.slice(2)))); }
    catch {
      console.error('FORWARD_EVIDENCE_REJECTED');
      process.exitCode = 1;
    }
  }
}
