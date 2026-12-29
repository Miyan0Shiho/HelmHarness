import { existsSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PathGuard } from '../tools/path-guard.ts';

export interface SnapshotName {
  readonly canonicalPath: string;
  readonly relPath: string;
  readonly requestedName?: string;
  readonly priorName?: { readonly path: string; readonly name: string };
}

/** Win32 realpathSync keeps the caller's spelling. Its native variant reports
 * the actual directory entry. For a creation, resolve just the existing parent.
 * Never use this lookup to redirect an approved tool or expand a short name. */
function diskPath(path: string): string {
  let current = path;
  while (!existsSync(current) && dirname(current) !== current) current = dirname(current);
  const physical = realpathSync.native(current);
  return physical.toLowerCase() === current.toLowerCase() ? physical + path.slice(current.length) : path;
}

function sameEntry(path: string, prior: string): boolean {
  try {
    const actual = realpathSync.native(path);
    return actual.toLowerCase() === path.toLowerCase() && realpathSync.native(prior) === actual;
  } catch { return false; }
}

/** Atomic replacement can change the on-disk spelling. Keep an existing
 * session key only when both names resolve to the very same directory entry.
 * Case folding alone is insufficient in case-sensitive Windows directories. */
export function checkpointNames(guard: PathGuard, previous: readonly string[]) {
  const names = new Map<string, string | null>();
  for (const name of previous) {
    const key = name.toLowerCase();
    names.set(key, names.has(key) ? null : name);
  }
  return (canonicalPath: string): SnapshotName => {
    const requested = guard.relativePath(canonicalPath);
    if (process.platform !== 'win32') return { canonicalPath, relPath: requested };
    let relPath = guard.relativePath(diskPath(canonicalPath));
    const prior = names.get(relPath.toLowerCase());
    let priorName: SnapshotName['priorName'];
    if (prior && prior !== relPath) {
      try {
        const path = guard.resolve(prior);
        if (guard.relativePath(path) === prior) {
          if (sameEntry(canonicalPath, path)) relPath = prior;
          else if (!existsSync(canonicalPath) && !existsSync(path)) priorName = { path, name: prior };
        }
      } catch { /* An inaccessible or protected prior name is never a match. */ }
    }
    return {
      canonicalPath, relPath,
      ...(relPath === requested ? {} : { requestedName: requested }),
      ...(priorName ? { priorName } : {}),
    };
  };
}

/** An absent file cannot prove an alias until its creation actually succeeds. */
export function publishedName<T extends SnapshotName>(snapshot: T): T {
  const prior = snapshot.priorName;
  return prior && sameEntry(snapshot.canonicalPath, prior.path)
    ? { ...snapshot, relPath: prior.name } : snapshot;
}
