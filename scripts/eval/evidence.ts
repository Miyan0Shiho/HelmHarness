import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const root = resolve(import.meta.dirname, '../..');

export function revision() {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
  return {
    version, gitCommit: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain').length > 0,
    nodeVersion: process.version, platform: process.platform,
  };
}

/** Both tracked v0.3.0 snapshots are immutable. Keep attempts, even on the same commit. */
export function reportFile(kind: string, rev: ReturnType<typeof revision>) {
  const parent = join(root, 'output', 'eval', 'v' + rev.version, rev.gitCommit + (rev.dirty ? '-dirty' : ''));
  mkdirSync(parent, { recursive: true });
  const stamp = new Date().toISOString().replaceAll(':', '-');
  return join(mkdtempSync(join(parent, kind + '-' + stamp + '-')), 'report.json');
}

export function saveReport(path: string, report: unknown): void {
  writeFileSync(path + '.tmp', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  renameSync(path + '.tmp', path);
}
