import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface MemoryIdentity {
  readonly userId: string;
  readonly agentId: string;
}

export const DEFAULT_MEMORY_IDENTITY: MemoryIdentity = {
  userId: 'local-user',
  agentId: 'default',
};

export const GLOBAL_PROJECT_SCOPE = 'global';

export interface MemoryScope {
  readonly userId: string;
  readonly agentId: string;
  readonly projectScope: string;
}

/** Stable primary key for per-identity, per-project consolidation state. */
export function scopeKey(scope: MemoryScope): string {
  return createHash('sha256')
    .update(scope.userId)
    .update('\0')
    .update(scope.agentId)
    .update('\0')
    .update(scope.projectScope)
    .digest('hex');
}

export function normalizeIdentity(identity?: Partial<MemoryIdentity>): MemoryIdentity {
  const userId = identity?.userId?.trim() || DEFAULT_MEMORY_IDENTITY.userId;
  const agentId = identity?.agentId?.trim() || DEFAULT_MEMORY_IDENTITY.agentId;
  return { userId, agentId };
}

/**
 * Resolve a working directory to a canonical project scope.
 *
 * Git worktrees have a `.git` file pointing into `<main>/.git/worktrees/<name>`
 * whose `commondir` points back to `<main>/.git`. Following `commondir` ensures
 * a forked worktree session shares the same project scope as the main checkout,
 * while unrelated repositories and directories remain isolated.
 */
export function resolveProjectScope(cwd: string): string {
  const canonicalCwd = safeRealpath(cwd);
  let dir = canonicalCwd;
  for (;;) {
    const dotGit = join(dir, '.git');
    const stat = safeStat(dotGit);
    if (stat !== null) {
      if (stat.isDirectory()) {
        return 'git:' + safeRealpath(dir);
      }
      if (stat.isFile()) {
        const commonRoot = resolveWorktreeCommonRoot(dir, dotGit);
        if (commonRoot !== null) return 'git:' + commonRoot;
        return 'git:' + safeRealpath(dir);
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return 'dir:' + canonicalCwd;
    dir = parent;
  }
}

function resolveWorktreeCommonRoot(worktreeDir: string, dotGitFile: string): string | null {
  try {
    const content = readFileSync(dotGitFile, 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (match?.[1] === undefined) return null;
    const gitDir = resolve(worktreeDir, match[1].trim());
    const commonDirFile = join(gitDir, 'commondir');
    const commonStat = safeStat(commonDirFile);
    if (commonStat !== null && commonStat.isFile()) {
      const commonRel = readFileSync(commonDirFile, 'utf8').trim();
      if (commonRel !== '') {
        const commonGitDir = safeRealpath(resolve(gitDir, commonRel));
        return safeRealpath(dirname(commonGitDir));
      }
    }
    // Fallback: `<repo>/.git/worktrees/<name>` without explicit commondir.
    const parent = dirname(gitDir);
    if (parent.endsWith('/worktrees') || parent.endsWith('\\worktrees')) {
      return safeRealpath(dirname(dirname(parent)));
    }
    return null;
  } catch {
    return null;
  }
}

function safeStat(path: string) {
  try { return statSync(path); } catch { return null; }
}

function safeRealpath(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}
