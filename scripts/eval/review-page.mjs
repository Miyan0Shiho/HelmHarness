#!/usr/bin/env node
/** Rebuild a private page only from the existing synthetic study. No provider or model imports. */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bindLocalInputs } from '../trace/local-input.mjs';
import { confirmedLocalStops } from '../trace/diagnose.mjs';
import { readExport } from '../trace/format.mjs';
import { localFrame } from '../trace/local-view.mjs';
import { page } from '../trace/view.mjs';

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export function reviewFrame(directory, { allowUnobservedTail = false } = {}) {
  const { bundle } = readExport(join(directory, 'trace.json'));
  const root = join(directory, 'local-only');
  const sent = new Map();
  const ends = bundle.events.filter(row => row.kind === 'provider.finished');
  const stops = confirmedLocalStops(bundle.events, bundle.manifest.through);
  for (const row of bundle.events) {
    if (row.kind !== 'transport.forwarded') continue;
    if (sent.has(row.attemptId)) throw Error('AMBIGUOUS_FORWARD');
    sent.set(row.attemptId, row);
  }
  // A legacy study could hit its host cap before installing the wrapper.
  // Keep the failed attempt visible as unknown. Never discard a dispatched,
  // partially captured or non-final attempt to make the other records open.
  const tail = ends.at(-1), f = tail?.fields;
  const unobserved = allowUnobservedTail && ends.length > 1 && f?.issue === 'stream'
    && f.usageState === 'missing' && !f.validTerminal && f.dispatches === 0 && f.blocks === 0
    && f.finish === null && f.status === null && f.frames === 0 && f.reports === 0
    && f.opaqueChars === 0 && f.contentChars === 0 && f.slots?.length === 0
    && /^[a-f0-9-]{36}$/.test(tail.attemptId)
    && !bundle.events.some(row => row.attemptId === tail.attemptId && row.kind.startsWith('transport.'))
    && !existsSync(join(root, tail.attemptId + '.jsonl')) && !existsSync(join(root, 'input-' + ends.length + '.json'));
  const frame = localFrame(bundle, root, unobserved ? new Set(ends.slice(0, -1).map(e => e.attemptId)) : undefined);
  let size = 0;
  for (const [i, end] of ends.entries()) {
    if (end === tail && unobserved) continue;
    if (end.fields.usageState === 'notDispatched' && !sent.has(end.attemptId)) {
      // A saved candidate can predate a rejected reservation. It was not
      // forwarded. Conversely the state label alone cannot excuse a missing input.
      const preflight = end.fields.issue === 'preflight' && end.fields.dispatches === 0 && !end.dispatchId
        && !bundle.events.some(e => e.kind.startsWith('transport.')
          && (e.attemptId === end.attemptId || e.modelCallId === end.modelCallId));
      if (!stops.has(end.traceSeq) && !preflight) throw Error('UNVERIFIED_LOCAL_STOP');
      continue;
    }
    const path = join(root, 'input-' + (i + 1) + '.json');
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw Error('INVALID_STUDY_INPUT');
    const { meta, body } = JSON.parse(readFileSync(path, 'utf8'));
    const { max_tokens, ...identity } = body;
    const encoded = JSON.stringify(body);
    const row = sent.get(end.attemptId);
    if (meta.q !== i + 1 || meta.purpose !== end.purpose || meta.attemptId !== end.attemptId
      || !row || row.dispatchId !== end.dispatchId || row.traceSeq >= end.traceSeq
      || meta.cap !== max_tokens || meta.bytes !== Buffer.byteLength(encoded)
      || digest(identity) !== meta.fingerprint || digest(body.tools ?? []) !== meta.tools
      || createHash('sha256').update(body.messages[0]?.content ?? '').digest('hex') !== meta.system) {
      throw Error('MISMATCHED_STUDY_INPUT');
    }
    const local = frame.local[end.traceSeq];
    local.inputs = bindLocalInputs([row], [{ body: encoded }], 'transport.forwarded');
    size += Buffer.byteLength(JSON.stringify(local));
    if (size > 32 * 1024 * 1024) throw Error('LOCAL_OUTPUT_TOO_LARGE');
  }
  return frame;
}

export function writeReviewPage(directory, target, options) {
  if (!target?.endsWith('.html')) throw Error('LOCAL_HTML_REQUIRED');
  const frame = reviewFrame(directory, options);
  writeFileSync(target, page(frame), { flag: 'wx', mode: 0o600 });
  return Object.keys(frame.local).length;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const allowUnobservedTail = args.length === 3 && args[2] === '--allow-unobserved-tail';
  if (args.length !== 2 && !allowUnobservedTail) {
    throw Error('Usage: node scripts/eval/review-page.mjs study-dir private.html [--allow-unobserved-tail]');
  }
  const visible = writeReviewPage(args[0], args[1], { allowUnobservedTail });
  console.log('Private page with original inputs and outputs. Recorded attempts:', visible);
  if (allowUnobservedTail) console.log('Any unobserved final attempt remains unknown.');
}
