#!/usr/bin/env node
/** Open execution snapshots only after an explicit, sealed prediction. A local
 * digest detects changes between passes, not independent proof of authenticity. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const sum = bytes => createHash('sha256').update(bytes).digest('hex');
const read = file => JSON.parse(readFileSync(file,'utf8'));

export function verifyPrediction(directory, isolated, declared) {
  const seal = read(join(isolated, 'seal.json'));
  const bytes = readFileSync(join(isolated, 'private-prediction.json'));
  if (declared !== seal.digest || sum(bytes) !== declared) throw Error('PREDICTION_CHANGED');
  for (const [file, hash] of Object.entries(seal.checksum)) {
    if (!/^(?:trace\.json|local-only[\\/](?:input-[1-9]\d*\.json|[a-f0-9-]{36}\.jsonl))$/.test(file)
      || [directory, isolated].some(d => sum(readFileSync(join(d, file))) !== hash)) throw Error('EVIDENCE_CHANGED');
  }
  const p = JSON.parse(bytes);
  const actual = read(join(directory, 'local-only', 'result.json'));
  const results = [];
  function check(item, found, expected) { results.push({ item, ok: isDeepStrictEqual(found, expected) }); }
  check('attempts', p.calls, actual.calls.length);
  check('phases', p.phases.length, actual.phases.length);
  for (const [i, real] of actual.phases.entries()) {
    const inferred = p.phases[i];
    const id = 'phase-' + (i+1) + '/';
    for (const key of ['phase', 'status', 'q', 'finalText']) check(id + key, inferred?.[key], real[key]);
    const names = new Set([...Object.keys(real.files), ...Object.keys(inferred?.files ?? {})]);
    for (const name of names) check(id + 'file/' + name, inferred?.files[name], real.files[name]);
  }
  const identity = ({ phase, decision, path }) => [phase, decision, path];
  check('decisions', p.approvals.map(identity), actual.approvals.map(identity));
  const files = results.filter(r => r.item.includes('/file/'));
  return { digest: declared, total: results.length, matched: results.filter(r => r.ok).length,
    files: files.length, fileMatches: files.filter(r => r.ok).length, differences: results.filter(r => !r.ok).map(r => r.item) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 5) throw Error('Provide the study, isolated directory and the digest from the prior pass.');
  const result = verifyPrediction(...process.argv.slice(2));
  console.log(JSON.stringify(result));
  if (result.differences.length) process.exitCode = 1;
}
