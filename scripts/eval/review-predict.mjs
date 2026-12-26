#!/usr/bin/env node
/** A log-only copy, separate prediction and durable digest, before any outcome is read. */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { reviewFrame } from './review-page.mjs';
import { reconstruct } from './review-reconstruct.mjs';

const persist = (file, data) => writeFileSync(file, data, { flag: 'wx', mode: 0o600, flush: true });
const sum = bytes => createHash('sha256').update(bytes).digest('hex');
const log = /^(?:input-[1-9]\d*\.json|[a-f0-9-]{36}\.jsonl)$/;

export function predict(directory, out) {
  const only = join(out, 'local-only');
  mkdirSync(out, { mode: 0o700 });
  mkdirSync(only, { mode: 0o700 });
  const source = join(directory, 'local-only');
  if (!lstatSync(source).isDirectory()) throw Error('INVALID_PRIVATE_SOURCE');
  const files = ['trace.json', ...readdirSync(source).filter(name => log.test(name)).sort()
    .map(name => join('local-only',name))];
  let size = 0;
  const checksum = {};
  for (const file of files) {
    const orig = join(directory, file);
    const stat = lstatSync(orig);
    size += stat.size;
    if (!stat.isFile() || size > 128 * 1024 * 1024) throw Error('UNSAFE_RECORDING');
    const bytes = readFileSync(orig);
    checksum[file] = sum(bytes);
    persist(join(out, file), bytes);
  }
  const evidence = reviewFrame(out, { allowUnobservedTail: true });
  const prediction = reconstruct(evidence);
  const bytes = Buffer.from(JSON.stringify(prediction));
  const digest = sum(bytes);
  persist(join(out, 'private-prediction.json'), bytes);
  persist(join(out, 'seal.json'), JSON.stringify({ digest, checksum }));
  return { digest, files: files.length, attempts: prediction.sources.length, forwarded: prediction.calls,
    reads: prediction.reads.length, writes: prediction.writes.length, decisions: prediction.approvals.length,
    phases: prediction.phases.length, signals: [...new Set(prediction.signals.map(v => v.code))] };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 4) throw Error('Provide an isolated study and a new private output directory.');
  console.log(JSON.stringify(predict(...process.argv.slice(2))));
}
