/**
 * Compile and run the read-only macOS capability probe, then keep its JSON
 * output. The probe reports the calling helper's current TCC-facing state; it
 * never prompts and never changes system settings.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const repositoryRoot = resolve(import.meta.dirname, '../../..');
const source = join(repositoryRoot, 'scripts', 'experiments', 'desktop', 'ax-permission-probe.swift');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outputDirectory = join(repositoryRoot, 'output', 'desktop', stamp);
mkdirSync(outputDirectory, { recursive: true });
const binary = join(tmpdir(), 'helmharness-ax-probe-' + String(Date.now()));

execFileSync('xcrun', ['swiftc', '-O', source, '-o', binary], { stdio: 'pipe' });
let raw = '';
let exitCode = 0;
try {
  raw = execFileSync(binary, [], { encoding: 'utf8' });
} catch (error) {
  const failure = error as { status?: number; stdout?: string; stderr?: string };
  exitCode = failure.status ?? 1;
  raw = failure.stdout ?? '';
  if (typeof failure.stderr === 'string' && failure.stderr.length > 0) {
    process.stderr.write(failure.stderr + '\n');
  }
}
const parsed: unknown = raw.trim().length === 0 ? null : JSON.parse(raw);
const evidence = {
  generatedAt: new Date().toISOString(),
  source: relative(repositoryRoot, source),
  binary,
  exitCode,
  probe: parsed,
  note: 'AXIsProcessTrusted and CGPreflightScreenCaptureAccess are read-only preflight checks; no prompt is shown and no TCC state is changed.',
};
const path = join(outputDirectory, 'permission-probe.json');
writeFileSync(path, JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ path, exitCode, probe: parsed }, null, 2));
if (exitCode !== 0) process.exitCode = exitCode;
