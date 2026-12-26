#!/usr/bin/env node
/** An explicit local-only build. Regular, prefix and blind exports never load this module. */
import { lstatSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readExport } from './format.mjs';
import { page, snapshot } from './view.mjs';
import { readLocalOutput } from './local-read.mjs';
import { privateDirectory, readGrant } from './local-files.mjs';
import { bindLocalInputs } from './local-input.mjs';

export function localFrame(bundle, directory, captured) {
  const base = snapshot(bundle);
  privateDirectory(directory);
  const grant = lstatSync(join(directory, 'recording.meta'), { throwIfNoEntry: false }) ? readGrant(directory) : undefined;
  const local = Object.create(null);
  const seen = new Set();
  const dispatched = new Map();
  for (const row of base.data.events) {
    if (row.kind !== 'transport.dispatched') continue;
    if (!dispatched.has(row.attemptId)) dispatched.set(row.attemptId, []);
    dispatched.get(row.attemptId).push(row);
  }
  let size = 0;
  for (const row of base.data.events) {
    if (row.kind !== 'provider.finished' || !['answer', 'summary'].includes(row.purpose)) continue;
    // An existing Web session can predate the explicit recording interval.
    // The standalone converter remains strict when no verified capture set is supplied.
    if (captured && !captured.has(row.attemptId)) continue;
    if (seen.has(row.attemptId)) throw Error('AMBIGUOUS_ATTEMPT');
    seen.add(row.attemptId);
    const output = readLocalOutput(directory, row, grant);
    if (output.inputs) output.inputs = bindLocalInputs(dispatched.get(row.attemptId) ?? [], output.inputs, 'transport.dispatched', row);
    size += Buffer.byteLength(JSON.stringify(output));
    if (size > 32 * 1024 * 1024) throw Error('LOCAL_OUTPUT_TOO_LARGE');
    local[row.traceSeq] = output;
  }
  if (!seen.size) throw Error('NO_COMPLETED_ATTEMPTS');
  // Keep the local data entirely outside diagnose()/saved report and the standard diagnostic bundle.
  return { ...base, local };
}

export function writeLocalPage(input, directory, output) {
  if (!output?.endsWith('.html')) throw Error('LOCAL_HTML_REQUIRED');
  privateDirectory(dirname(resolve(output)));
  const { bundle } = readExport(input);
  const frame = localFrame(bundle, directory);
  writeFileSync(output, page(frame), { mode: 0o600, flag: 'wx' });
  return Object.keys(frame.local).length;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 5) throw Error('Usage: local-view.mjs trace.json local-directory private.html');
  try {
    const count = writeLocalPage(...process.argv.slice(2));
    console.log('Local only. Includes DeepSeek response text. Attempts:', count);
  } catch {
    console.error('Strict local page unavailable. Check the export, complete companions and destination.');
    process.exitCode = 1;
  }
}
