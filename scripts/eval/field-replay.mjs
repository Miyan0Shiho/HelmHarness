#!/usr/bin/env node
/** An offline, byte-checked branch point. The only available suffix here is inert.
 * Replaying historical outputs does not reproduce inference, costs or timings. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fieldPlan } from './field-plan.mjs';
import { replayResponse } from './review-replay.mjs';
import { reviewFrame } from './review-page.mjs';
import { compareSSE } from './review-wire.mjs';
import { runStudy, save } from './review-session.mjs';
import { offlineGate } from './review-offline.mjs';

const read = path => JSON.parse(readFileSync(path,'utf8'));
const input = (dir, q) => read(join(dir,'local-only','input-' + q + '.json'));

export function archivePrefix(dir, through) {
  const frame = reviewFrame(dir, { allowUnobservedTail: true });
  const root = join(dir,'local-only');
  const ends = frame.data.events.filter(e => e.kind === 'provider.finished');
  assert(Number.isSafeInteger(through) && through > 0 && through <= ends.length);
  let copied = 0;
  const checked = [];
  for (let i = 0; i < through; i++) {
    const end = ends[i];
    const raw = frame.local[end.traceSeq];
    const body = raw.inputs[0].body;
    const sample = read(join(root, 'wire-' + (i+1) + '.json'));
    assert(end.fields.validTerminal && sample.done && compareSSE(root,end,sample));
    // A failed answer can still carry a complete, verified *input*. Its lack
    // of output must not cause fabricated fallback IDs in the preceding turn.
    const next = raw.tools.length ? ends.slice(i+1).find(e => e.purpose === 'answer'
      && frame.local[e.traceSeq]?.inputs?.length === 1) : null;
    const messages = next ? input(dir, ends.indexOf(next)+1).request.messages : [];
    checked.push({ end, body, messages });
  }
  return {
    through, live: false, get copied() { return copied; },
    async send(_url, init, meta) {
      assert(meta.replayed && meta.q === copied+1 && copied < through);
      const { end, body, messages } = checked[copied];
      if (meta.purpose !== end.purpose || init.body !== body) throw Error('CHANGED_INPUT_Q' + meta.q);
      const response = replayResponse(root,end,messages);
      copied++;
      return response;
    },
  };
}

/** Repeat the first 100 calls of the recorded tour with its old policy. The
 * fourth run starts on a reopened host so only its live setting can change.
 * A mismatch of any input byte up to and including the summary aborts it. */
export function continuationPlan(enabled, limit) {
  assert(typeof enabled === 'boolean' && Number.isSafeInteger(limit) && limit >= 101 && limit <= 120);
  const plan = fieldPlan();
  plan.preserveFromPhase = enabled ? 4 : 5;
  plan.stages[2].reopen = true;
  plan.maxRequests = limit;
  return plan;
}

export function assertContinuation(oldBody, original, current, enabled) {
  assert.equal(original.role, 'user');
  assert(oldBody.messages[1].role === 'system' && !oldBody.messages.some(m => m.role === 'user'));
  const copy = structuredClone(current);
  if (enabled) {
    const [guide, user] = copy.messages.splice(2,2);
    assert(guide.role === 'system' && guide.content.startsWith('Continue the current request'));
    assert.deepEqual(user, original);
  }
  assert.equal(JSON.stringify(copy) === JSON.stringify(oldBody), true);
}

export function locationPlan(limit) {
  assert(Number.isSafeInteger(limit) && limit >= 86 && limit <= 120);
  const plan = { ...fieldPlan(), preserveActiveRequest: false, locateFromPhase: 4, maxRequests: limit };
  plan.stages[2].reopen = true;
  return plan;
}

export async function restoreTour(dir, target, mode) {
  assert(['restore','control','carry','locate'].includes(mode));
  const full = mode === 'restore', locate = mode === 'locate';
  const plan = full ? { ...fieldPlan(), preserveActiveRequest: false }
    : locate ? locationPlan(100) : continuationPlan(mode === 'carry', 101);
  const replay = archivePrefix(dir, full ? 120 : locate ? 85 : 100);
  const offline = offlineGate(plan, [[],[],[],['INERT_SUFFIX']]);
  // Original cuts must stay byte-identical even when new sessions split at line endings.
  const result = await runStudy({ ...plan, legacyToolHints: true, legacyReadHeader: true,
    compaction: { ...plan.compaction, summarySplit: 'legacy' } },
    target, { live: false, replay, send: offline.send });
  const summary = { sameInputs: replay.copied, mode, calls: result.calls, outcome: result.phases.at(-1)?.status,
    stopped: result.stopped, inert: offline.seen.length };
  save(join(target,'restored.json'), summary);
  assert.equal(replay.copied, replay.through);
  if (full) {
    assert.equal(offline.seen.length, 0);
    assert.equal(result.stopped, 'study_limit');
    const trace = read(join(target,'trace.json'));
    assert.equal(trace.events.filter(e => e.kind === 'transport.forwarded').length, 120);
    assert.equal(trace.events.findLast(e => e.kind === 'provider.finished').fields.usageState, 'notDispatched');
    assert.equal(trace.events.findLast(e => e.kind === 'transport.blocked').fields.reason, 'request_limit');
  } else if (locate) {
    assert.equal(offline.seen.length, 1);
    const old = input(dir,86).body;
    const changed = input(target,86).body;
    const base = old.messages[0].content;
    assert(changed.messages[0].content.startsWith(base + '\n\nFile references from successful past reads.'));
    changed.messages[0].content = base;
    assert.deepEqual(changed,old);
  } else {
    assert.equal(offline.seen.length, 1);
    const active = input(dir,86).body.messages.at(-1);
    assertContinuation(input(dir,101).body,active,input(target,101).body,mode === 'carry');
  }
  return summary;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 5) throw Error('Provide a tour archive, a new private directory and restore|control|carry|locate.');
  console.log(JSON.stringify(await restoreTour(...process.argv.slice(2))));
}
