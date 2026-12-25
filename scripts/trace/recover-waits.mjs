#!/usr/bin/env node
/** Read one approved JSON export from stdin. Classify spans in the timing
 * experiment only. The threshold is not a production latency objective. */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { diagnose } from './diagnose.mjs';
import { sha, verify } from './format.mjs';

function classify(post, captured) {
  if (!Number.isFinite(post) || post < 0) return 'unknown';
  if (post < 40) return 'short';
  if (captured == null) return 'unknown';
  const rest = post - captured;
  if (captured >= 40 && rest < 40) return 'capture';
  if (rest >= 40 && captured < 40) return 'other';
  return 'unknown';
}

export function recoverWaits(bytes) {
  const b = JSON.parse(bytes);
  verify(b);
  const d = diagnose(b);
  const actions = d.actions.map(a => ({
    step: a.originQ, returned: a.returned,
    delivery: a.decisions.find(e => e.stage === 'delivery')?.seq ?? null,
    executeMs: a.elapsedMs, postMs: a.postProcessMs, captureMs: a.returnCaptureMs,
    readyToJournalMs: a.readyToJournalMs,
    observed: classify(a.postProcessMs, a.returnCaptureMs),
    withoutBreakdown: classify(a.postProcessMs, null),
  }));
  return { source: sha(bytes), gaps: d.gaps, actions };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const bytes = readFileSync(0);
  console.log(JSON.stringify(recoverWaits(bytes)));
}
