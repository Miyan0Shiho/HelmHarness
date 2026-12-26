#!/usr/bin/env node
/** Rebuild a private page only from the existing synthetic study. No provider or model imports. */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bindLocalInputs } from '../trace/local-input.mjs';
import { readExport } from '../trace/format.mjs';
import { localFrame } from '../trace/local-view.mjs';
import { page } from '../trace/view.mjs';

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export function reviewFrame(directory) {
  const { bundle } = readExport(join(directory, 'trace.json'));
  const root = join(directory, 'local-only');
  const frame = localFrame(bundle, root);
  const sent = new Map();
  const ends = bundle.events.filter(row => row.kind === 'provider.finished');
  for (const row of bundle.events) {
    if (row.kind !== 'transport.forwarded') continue;
    if (sent.has(row.attemptId)) throw Error('AMBIGUOUS_FORWARD');
    sent.set(row.attemptId, row);
  }
  let size = 0;
  for (const [i, end] of ends.entries()) {
    if (end.fields.usageState === 'notDispatched' && !sent.has(end.attemptId)) continue;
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

export function writeReviewPage(directory, target) {
  if (!target?.endsWith('.html')) throw Error('LOCAL_HTML_REQUIRED');
  const frame = reviewFrame(directory);
  writeFileSync(target, page(frame), { flag: 'wx', mode: 0o600 });
  return Object.keys(frame.local).length;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 4) throw Error('Usage: node scripts/eval/review-page.mjs study-dir private.html');
  console.log('Private page with original inputs and outputs. Attempts:', writeReviewPage(...process.argv.slice(2)));
}
