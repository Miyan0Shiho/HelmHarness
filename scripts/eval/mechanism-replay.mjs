#!/usr/bin/env node
/** Fixed-response counterfactual. Hold prior actions fixed, measure changed inputs,
 * never score or count these replays as new model decisions. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { diagnose } from '../trace/diagnose.mjs';
import { archivePrefix } from './field-replay.mjs';
import { releasePlan } from './release-study.mjs';
import { fieldPlan } from './field-plan.mjs';
import { offlineGate } from './review-offline.mjs';
import { runStudy, save } from './review-session.mjs';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const body = (dir, n) => read(join(dir, 'local-only', 'input-' + n + '.json')).body;

export function upstreamPlan(home) {
  const raw = name => readFileSync(join(home,'upstream',name),'utf8');
  return { ...releasePlan(raw('CHANGELOG-prefix.md'), raw('LICENSE-prefix.txt'), 'pressure'), captureToolIds: true };
}

export function archiveCase(home, name) {
  const prior = id => join(home, 'official', id);
  const legacy = { legacyToolHints: true, legacyReadHeader: true, compaction: { summarySplit: 'legacy' } };
  if (name === 'tour') return { dir: prior('river'), through: 120,
    plan: { ...fieldPlan(), ...legacy, preserveActiveRequest: false, readLoopPolicy: 'guard' } };
  const base = upstreamPlan(home);
  if (name === 'loop') return { dir: prior('ruff-carry'), through: 31,
    plan: { ...base, ...legacy, preserveRecentReads: true, readLoopPolicy: 'guard',
      stages: base.stages.slice(0,2) } };
  if (name === 'scope') return { dir: join(home, 'follow', 'ruff-guided'), through: 35,
    plan: { ...base, evidenceFromPhase: 3 } };
  throw Error('Unknown case.');
}

export async function probeMechanism(home, name, out) {
  const { dir, plan, through } = archiveCase(home, name);
  const replay = archivePrefix(dir, through);
  const changes = [];
  let divergence = null;
  // Only the *archived* request and purpose may retrieve each frozen response.
  // Compare that input separately with the current session. Stop on a changed
  // purpose, stage or tool set. No substitute responses for the comparison.
  const fallback = offlineGate(plan, plan.stages.map(() => ['INERT_SUFFIX']));
  const compare = {
    live: false, through,
    preflight(meta, encoded) {
      const old = read(join(dir, 'local-only', 'input-' + meta.q + '.json'));
      const newTools = (JSON.parse(encoded).tools ?? []).map(v => v.function.name);
      const oldTools = (old.body.tools ?? []).map(v => v.function.name);
      if (meta.phase !== old.meta.phase || meta.purpose !== old.meta.purpose ||
          JSON.stringify(newTools) !== JSON.stringify(oldTools)) {
        divergence = { q: meta.q, prior: old.meta.purpose, current: meta.purpose,
          stageChange: meta.phase !== old.meta.phase, toolChange: JSON.stringify(newTools) !== JSON.stringify(oldTools) };
        return false;
      }
      return true;
    },
    async send(url, init, meta) {
      const target = JSON.stringify(body(dir, meta.q));
      if (init.body !== target) changes.push(meta.q);
      return replay.send(url, { ...init, body: target }, meta);
    },
  };
  const run = await runStudy(plan, out, { live: false, replay: compare, send: fallback.send });
  const report = diagnose(read(join(out, 'trace.json')));
  const interventions = report.budgets.filter(b => b.readEvidence || b.readProgress?.matching >= 1).map(b => {
    const v = b.readEvidence, progress = b.readProgress;
    const q = report.requests[b.q - 1];
    const items = v?.items ?? [];
    const mapped = q?.inputs.find(m => ['supplemented_read', 'source_guide'].includes(m.kind));
    return { q: b.q, matched: progress?.matching, stopping: progress?.consecutive, hidden: progress?.hidden,
      action: progress?.action, evidence: v?.state, mapped: mapped?.kind, locations: items.map(i => [i.receipt, i.line]),
      room: v?.room, tokens: v?.tokens, omitted: v?.omitted };
  });
  const samePrefix = changes.length ? changes[0] - 1 : replay.copied;
  const result = { name, sourceResponses: replay.copied, samePrefix, changedInputs: changes,
    insertedResponses: fallback.seen.length, live: 0, interventions, divergence };
  assert.equal(replay.copied, divergence ? divergence.q - 1 : through);
  if (divergence) assert.equal(run.stopped, 'replay_failed');
  else if (name === 'tour') assert.equal(run.stopped, 'study_limit');
  else assert.equal(run.stopped, null);
  if (name === 'scope') {
    const row = plan.stages[1].add['groups-04.csv'].split('\n')[10];
    assert.ok(row.startsWith('150,PLC0414,'));
    result.sourceHits = interventions.filter(b => b.q && b.q <= replay.copied && b.evidence === 'lines' &&
      body(out,b.q).messages.some(m => m.role === 'tool' && m.content.includes(JSON.stringify(['groups-04.csv',11,row]))))
      .map(b => b.q);
  }
  save(join(out,'probe.json'), result);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [home, name, out] = process.argv.slice(2);
  globalThis.fetch = async () => { throw Error('Offline only.'); };
  const result = await probeMechanism(home, name, out);
  console.log(JSON.stringify({ ...result, interventions: result.interventions.length }));
}
