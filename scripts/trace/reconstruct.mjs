#!/usr/bin/env node
/** Analysis input is a single JSON/JSONL file or a directory of anonymous exports.
 * The index seals the findings before labels, expected results or independent counters are consulted.
 */
import { lstatSync, mkdirSync, readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha } from './format.mjs';
import { readTimeline } from './unpack.mjs';
import { diagnose } from './diagnose.mjs';

function write(path, data) {
  const bytes = JSON.stringify(data);
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
  return sha(bytes);
}
const [source, dest, cursor] = process.argv.slice(2);
if (!source || !dest || cursor && !/^\d{1,16}$/.test(cursor)) throw new Error('Usage: node scripts/trace/reconstruct.mjs INPUT OUTPUT [through]');
const step = cursor == null ? null : Number(cursor);
const input = resolve(source), output = resolve(dest);
const selection = lstatSync(input).isDirectory()
  ? readdirSync(input).filter(name => /\.json(?:l(?:\.gz)?)?$/.test(name)).sort().map(name => join(input, name))
  : [input];
if (!selection.length || input === output || selection.length > 10000) throw new Error('INVALID_SELECTION');
if (step != null && (!Number.isSafeInteger(step) || selection.length !== 1)) throw new Error('CURSOR_NEEDS_ONE_FILE');
mkdirSync(output, { recursive: false, mode: 0o700 });
const directory = dirname(fileURLToPath(import.meta.url));
const modules = Object.fromEntries(['format.mjs', 'unpack.mjs', 'diagnose.mjs', 'reconstruct.mjs'].map(name => [name, sha(readFileSync(join(directory, name)))]));
const cases = [];
const restricted = !!process.permission && !process.permission.has('fs.read', join(dirname(input), 'controls'));
let passed = 0;
for (const path of selection) {
  const id = basename(path);
  let sourceHash;
  try {
    const read = await readTimeline(path);
    sourceHash = read.sourceHash;
    const report = diagnose(read.bundle, step == null ? undefined : Math.min(read.bundle.manifest.through, step));
    const result = write(join(output, sourceHash + '.json'), report);
    cases.push({ id, sourceHash, result });
    passed++;
  } catch (error) {
    const code = error instanceof Error && /^[A-Z_]{3,48}$/.test(error.message) ? error.message : 'INVALID_INPUT';
    cases.push({ id, sourceHash, error: code });
  }
}
const index = { version: 1, at: new Date().toISOString(), node: process.version, restricted, modules, cases };
const seal = write(join(output, 'index.json'), index);
writeFileSync(join(output, 'index.sha256'), seal + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ total: cases.length, passed, restricted, seal }));
if (passed !== cases.length) process.exitCode = 1;
