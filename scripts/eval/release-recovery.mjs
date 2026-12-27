#!/usr/bin/env node
/** Offline recovery of the pressure study. Credentials, the original live
 * callback and external transport are not loaded. All post-cut replies are inert. */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { archivePrefix } from './field-replay.mjs';
import { releasePlan } from './release-study.mjs';
import { offlineGate } from './review-offline.mjs';
import { compareRequest, digest, fixtureReference, runStudy } from './review-session.mjs';
import { diagnose } from '../trace/diagnose.mjs';

export const stoppedRequestDigest = '0c59df803bac86bc9cee40a360b50be9bc9d16241106ff0228b4dadc4fea3749';
const json = file => JSON.parse(readFileSync(file,'utf8'));
export function releaseBranch(changelog, license, dir, through = 38) {
  const plan = releasePlan(changelog, license, 'pressure');
  const replay = archivePrefix(dir, through);
  const source = json(join(dir,'local-only','input-' + (through + 1) + '.json'));
  assert.ok(source.meta.study === plan.id && source.meta.q === through + 1 && source.meta.purpose === 'answer');
  if (through === 38) assert.equal(digest(JSON.stringify(source.body)), stoppedRequestDigest);
  return { plan, replay, source };
}

export async function recoverRelease(changelog, license, dir, dest) {
  const { plan, replay, source } = releaseBranch(changelog, license, dir);
  const target = JSON.stringify(source.body);
  assert.ok(source.body.messages[1].role === 'system' && source.body.messages[1].content.includes('offline-only'));
  assert.equal(fixtureReference(source.body.messages), false);
  mkdirSync(dest, { mode: 0o700 });

  // Negative control. The old substring test is deliberately reproduced BEFORE
  // hand-off. The resulting local refusal must be distinct from network failure.
  let refused = 0, sent = 0;
  const blocked = join(dest,'blocked');
  await assert.rejects(compareRequest(plan, blocked, {
    live: false,
    preflight(_meta, input) {
      if (input === target && input.includes('offline-')) refused++;
      return !input.includes('offline-');
    },
    send() { sent++; throw Error('unexpected transport'); },
  }, source, 'observed'));
  const bad = json(join(blocked,'trace.json'));
  const attempt = diagnose(bad).requests[0].tries[0];
  assert.equal(refused, 1);
  assert.equal(sent, 0);
  assert.equal(attempt.dispatches[0].reason, 'study_policy');
  assert.ok(!attempt.dispatches[0].forwarded && attempt.state === 'notDispatched' && attempt.issue === 'guard_blocked');

  // Positive control. Recover history and snapshots from the recorded stream.
  // Do not run the user's fourth stage or infer how a model would respond.
  const accepted = join(dest,'accepted');
  const offline = offlineGate(plan, [[], [], ['INERT_CONTROL']]);
  let arrived = false;
  const result = await runStudy({ ...plan, legacyToolHints: true, legacyReadHeader: true,
    compaction: { ...plan.compaction, summarySplit: 'legacy' },
    stages: plan.stages.slice(0,3) }, accepted, {
    live: false, replay,
    preflight(meta, input) {
      arrived = meta.q === 39 && input === target && !fixtureReference(JSON.parse(input).messages);
      return arrived;
    },
    send: offline.send,
  });
  assert.equal(replay.copied, 38);
  assert.ok(arrived && result.calls === 39 && result.phases[2]?.finalText === 'INERT_CONTROL');
  assert.equal(result.stopped, null);
  const historical = json(join(dir,'local-only','result.json')).phases;
  assert.equal(historical.length,3);
  for (const [i, phase] of result.phases.entries()) assert.deepEqual(phase.files, historical[i].files);
  return { compared: 39, replayed: replay.copied, samePhases: historical.length,
    firstRefusal: attempt.dispatches[0].reason, usage: attempt.state, corrected: 'inert', live: 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 6) throw Error('usage: release-recovery.mjs CHANGELOG.md LICENSE ORIGINAL_DIRECTORY NEW_DIRECTORY');
  const [, , log, notice, dir, dest] = process.argv;
  console.log(JSON.stringify(await recoverRelease(readFileSync(log,'utf8'), readFileSync(notice,'utf8'), dir, dest)));
}
