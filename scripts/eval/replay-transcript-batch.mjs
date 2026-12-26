#!/usr/bin/env node
/** Reproduce a contaminated release summary from the local study. No key,
 * network, answer generation or continuation past the archived failure. */
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { diagnose } from '../trace/diagnose.mjs';
import { runStudy, save, digest } from './review-session.mjs';
import { archivePrefix } from './field-replay.mjs';
import { upstreamPlan } from './mechanism-replay.mjs';
import { reviewFrame } from './review-page.mjs';

const read = p => JSON.parse(readFileSync(p, 'utf8'));
const inputAt = (dir, q) => read(join(dir, 'local-only', 'input-' + q + '.json'));
function check(value, reason) { if (!value) throw Error(reason); }

export async function replayBatch(home, archive, q, out) {
  const prior = reviewFrame(archive);
  const original = diagnose(prior.data);
  const boundary = original.requests[q - 1];
  const packet = inputAt(archive, q);
  const recorded = prior.local[boundary?.tries?.[0]?.end];
  const replaced = original.summaries.find(s => s.requests.includes(q));
  check(Number.isSafeInteger(q) && q > 1 && packet.meta.phase === 3 && boundary.purpose === 'summary'
    && recorded.inputs.length === 1 && recorded.inputs[0].body === JSON.stringify(packet.body)
    && recorded.content && replaced?.replaced && replaced.finish === 'stop', 'invalid_original');
  const plan = upstreamPlan(home);
  plan.stages[2].reportAtStep = 20;
  plan.stages[3].reportAtStep = 10;
  mkdirSync(out, { mode: 0o700 });
  const refused = join(out, 'refused');
  const replay = archivePrefix(archive, q);
  const run = await runStudy(plan, refused, { live: false, replay, preflight: () => false });
  check(replay.copied === q && run.calls === q && !run.stopped && run.phases.at(-1)?.status === 'failed', 'prefix');
  const frame = reviewFrame(refused), report = diagnose(frame.data);
  const step = report.requests[q - 1], after = report.summaries.at(-1), prev = report.summaries.at(-2);
  const raw = frame.local[step.tries[0].end];
  check(raw.content === recorded.content && raw.reasoning_content === recorded.reasoning_content
    && recorded.inputs[0].body === raw.inputs[0].body && step.purpose === 'summary', 'content');
  const rejected = after.outputs.find(x => x.discarded && x.reason === 'unverified_exchange');
  check(prev?.replaced && after.previous === prev.checkpoint && !after.replaced && !after.checkpoint
    && rejected && !after.outputs.some(x => x.installed), 'checkpoint');
  check(!frame.data.events.some(e => e.traceSeq > step.seq &&
    ['tool.executing','tool.returned','tool.effect'].includes(e.kind)), 'effect');

  const prevented = join(out,'candidate');
  const prefix = archivePrefix(archive, q - 1);
  let next;
  const branch = await runStudy({ ...plan, recordFromPhase: 3 }, prevented, {
    live: false, replay: prefix,
    preflight(meta, encoded) {
      if (meta.q === q && meta.phase === 3 && meta.purpose === 'summary') next = encoded;
      return false;
    },
  });
  check(prefix.copied === q - 1 && branch.stopped === 'study_policy' && next, 'branch');
  const fresh = diagnose(read(join(prevented, 'trace.json')));
  const f = fresh.summaries.at(-1)?.recordEnds?.find(v => v.q === q);
  const messages = JSON.parse(next);
  const priorText = packet.body.messages.at(-1).content;
  const added = messages.messages.at(-1);
  check(f?.state === 'guided' && f.offset === priorText.length && f.tokens > 0 && added.role === 'user'
    && added.content.startsWith(priorText + '\n\n[End of recorded data. ')
    && fresh.requests[q - 1]?.origin === 'blocked', 'boundary');
  added.content = added.content.slice(0, f.offset);
  check(JSON.stringify(messages) === recorded.inputs[0].body, 'other_changes');
  const result = { q, original: digest(recorded.inputs[0].body), candidate: digest(next),
    exactResponses: q, branchResponses: q - 1, retained: true, live: 0,
    generatedChars: raw.content.length, footerTokens: f.tokens, endingOffset: f.offset,
    claims: rejected.claims.length, originalBefore: replaced.size?.before, originalAfter: replaced.size?.after };
  save(join(out,'replay.json'), result);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  globalThis.fetch = async () => { throw Error('offline'); };
  const [home, archive, q, out] = process.argv.slice(2);
  try { console.log(JSON.stringify(await replayBatch(home, archive, Number(q), out))); }
  catch (e) {
    const label = /^[a-z_]+$/.test(e.message) ? e.message : 'invalid_evidence';
    console.error('REPLAY_FAILED', label);
    process.exitCode = 1;
  }
}
