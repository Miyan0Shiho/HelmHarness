import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hostGit } from '../execution/host-process.ts';
import { PathGuard } from '../tools/path-guard.ts';
import { readFileSnapshot } from '../tools/file-snapshot.ts';

const MAX_SHADOW_BLOB_BYTES = 25 * 1024 * 1024;

const SHADOW_EXCLUDES = new Set([
  'node_modules', '.git', '.helmharness', 'dist', 'build', '.next', 'target', '.venv', '__pycache__', 'coverage',
]);

export interface ShadowTree {
  readonly sha: string;
  readonly mayHaveExisted: (path: string) => boolean;
  readonly links: ReadonlySet<string>;
}

const pathKey = (path: string) => process.platform === 'win32' || process.platform === 'darwin'
  ? path.toLowerCase() : path;

// Even an exclusion can make git add reject an explicitly named ignored
// path. Quote metacharacters and use a character class for the first byte.
// A multibyte first character cannot be put in a byte class. A leading *
// is safe only if no other root entry can also match the first component.
function exclude(path: string, roots: readonly string[]): string[] {
  const literal = [':(exclude,literal)' + path];
  if (path.includes('\\')) return literal;
  const escaped = path.replace(/[*?[\]]/gu, c => '[' + c + ']');
  let match: string;
  if (/^[A-Za-z0-9._]/u.test(path)) {
    match = '[' + path[0] + ']' + escaped.slice(1);
  } else {
    const root = pathKey(path.split('/')[0]!);
    if (roots.some(name => name !== root && name.endsWith(root))) return literal;
    match = '*' + escaped;
  }
  return [':(exclude,glob)' + match, ':(exclude,glob)' + match + '/**'];
}

// Git for Windows follows directory junctions, including ones pointing
// outside the workspace. Exclude them and protected names before git add
// ever stores a blob. A private tree alone cannot prove a file was absent.
function inventory(guard: PathGuard, ignored: ReadonlySet<string>) {
  const paths = ['.'];
  const existing = new Set<string>();
  const links = new Set<string>();
  let roots: string[] = [];
  const pending = [''];
  while (pending.length) {
    const prefix = pending.pop()!;
    const directory = guard.resolve(prefix || '.');
    if (directory !== resolve(guard.workspace, prefix)) throw new Error('Shadow directory identity changed.');
    const isProtected = guard.protectedChildren(directory);
    const entries = readdirSync(directory, { withFileTypes: true });
    if (!prefix) roots = entries.map(entry => pathKey(entry.name));
    for (const entry of entries) {
      const path = prefix + entry.name;
      existing.add(pathKey(path));
      const blocked = SHADOW_EXCLUDES.has(pathKey(entry.name)) || isProtected(entry.name)
        || (!prefix && entry.isDirectory() && ignored.has(pathKey(path)));
      if (blocked || (!entry.isFile() && !entry.isDirectory())) {
        paths.push(...exclude(path, roots));
        if (!blocked) links.add(pathKey(path));
      } else if (entry.isDirectory()) {
        pending.push(path + '/');
      }
    }
  }
  const mayHaveExisted = (path: string) => {
    const key = pathKey(path);
    if (existing.has(key)) return true;
    const slash = key.indexOf('/');
    if (slash !== -1 && ignored.has(key.slice(0, slash))) return true;
    for (let i = slash; i !== -1; i = key.indexOf('/', i + 1)) {
      if (links.has(key.slice(0, i))) return true;
    }
    return false;
  };
  return { mayHaveExisted, links, pathspec: paths.join('\0') + '\0' };
}

export interface ShadowDiffEntry {
  readonly path: string;
  readonly status: 'A' | 'M' | 'D' | 'unsupported';
  readonly afterObject: string | null;
}

/**
 * Isolated per-session shadow Git object store (`<dataDir>/checkpoints/shadow/<sessionId>.git`).
 * Captures full-workspace snapshots (including changes made by shell, Python, formatters, or MCP)
 * without ever touching the user's real `.git` repository or staging area.
 */
export class ShadowGitStore {
  readonly #rootDir: string;
  readonly #rootIdentity: { dev: bigint; ino: bigint };
  readonly #protectedPaths: readonly string[];
  readonly #pathspecs = new Map<string, string>();
  readonly #ignored = new Map<string, { key: string; names: Set<string> }>();

  constructor(dataDir: string, protectedPaths: readonly string[] = []) {
    this.#rootDir = join(dataDir, 'checkpoints', 'shadow');
    this.#protectedPaths = [resolve(dataDir), ...protectedPaths];
    mkdirSync(this.#rootDir, { recursive: true, mode: 0o700 });
    const root = lstatSync(this.#rootDir, { bigint: true });
    if (!root.isDirectory()) throw new Error('Shadow storage must use a real directory.');
    this.#rootIdentity = { dev: root.dev, ino: root.ino };
  }

  #paths(sessionId: string) {
    const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
    return {
      gitDir: join(this.#rootDir, `${safeId}.git`),
      indexFile: join(this.#rootDir, `${safeId}.index`),
    };
  }

  #run(sessionId: string, cwd: string, args: readonly string[], input?: string): string {
    const { gitDir, indexFile } = this.#paths(sessionId);
    if (!existsSync(join(gitDir, 'HEAD'))) {
      mkdirSync(gitDir, { recursive: true, mode: 0o700 });
      execFileSync(hostGit, ['init', '--bare', '--template=', '-q', gitDir], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000,
      });
    }
    const attributes = join(gitDir, 'info', 'attributes');
    if (!existsSync(attributes)) {
      // Only the private repository gets this highest-priority override.
      // git add must capture the original bytes even when .gitattributes
      // requests clean filters, re-encoding, ident expansion or LF storage.
      mkdirSync(join(gitDir, 'info'), { recursive: true, mode: 0o700 });
      // A pre-upgrade index can still point at normalized blobs for files
      // whose size/mtime have not changed. Rebuild that cache once.
      rmSync(indexFile, { force: true });
      writeFileSync(attributes, '* -text -filter -ident -working-tree-encoding\n', { flag: 'wx', mode: 0o600 });
    }
    const result = execFileSync(hostGit, args, {
      windowsHide: true,
      cwd,
      input,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15_000,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
        HOME: process.env.HOME ?? '/tmp',
        GIT_DIR: gitDir,
        GIT_WORK_TREE: cwd,
        GIT_INDEX_FILE: indexFile,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    });
    return new TextDecoder('utf-8', { fatal: true }).decode(result);
  }

  // Only Git may classify an ignored directory. A tracked descendant
  // prevents check-ignore from collapsing that directory. Invalidate on
  // root-rule changes, and explicitly exclude cached names from git add.
  #ignoredRoots(sessionId: string, guard: PathGuard): ReadonlySet<string> {
    const file = join(guard.workspace, '.gitignore');
    const names = new Set<string>();
    if (guard.isProtected(file) || !existsSync(file)) return names;
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile()) return names;
    const key = [guard.workspace, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('\0');
    const cached = this.#ignored.get(sessionId);
    if (cached?.key === key) return cached.names;
    const blocked = guard.protectedChildren(guard.workspace);
    const candidates = readdirSync(guard.workspace, { withFileTypes: true })
      .filter(e => e.isDirectory() && !SHADOW_EXCLUDES.has(pathKey(e.name)) && !blocked(e.name))
      .map(e => e.name);
    if (candidates.length) {
      try {
        const matches = this.#run(sessionId, guard.workspace, ['check-ignore', '-z', '--stdin'], candidates.join('\0') + '\0');
        for (const path of matches.split('\0')) if (path) names.add(pathKey(path));
      } catch { /* No matches or uncertain status: inspect all candidates. */ }
    }
    this.#ignored.set(sessionId, { key, names });
    return names;
  }

  /** Snapshot the entire working directory into an immutable Git tree SHA. */
  captureTree(sessionId: string, cwd: string): ShadowTree | null {
    try {
      const guard = new PathGuard(cwd, this.#protectedPaths);
      const { mayHaveExisted, links, pathspec } = inventory(guard, this.#ignoredRoots(sessionId, guard));
      // Excluding a newly protected name does not evict its old index entry.
      // Only rebuild this private cache on first use or a change in scope.
      if (this.#pathspecs.get(sessionId) !== pathspec) {
        rmSync(this.#paths(sessionId).indexFile, { force: true });
        this.#pathspecs.set(sessionId, pathspec);
      }
      this.#run(sessionId, cwd, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], pathspec);
      const sha = this.#run(sessionId, cwd, ['write-tree']).trim();
      return /^[a-f0-9]{40,64}$/u.test(sha) ? { sha, mayHaveExisted, links } : null;
    } catch {
      return null;
    }
  }

  /** Compare two captured shadow trees to discover every path added, modified, or deleted (even via shell!). */
  diffTrees(sessionId: string, cwd: string, beforeTree: string, afterTree: string): ShadowDiffEntry[] | null {
    if (beforeTree === afterTree) return [];
    try {
      const out = this.#run(sessionId, cwd, [
        'diff-tree', '-r', '--no-renames', '--raw', '--no-abbrev', '-z', beforeTree, afterTree,
      ]);
      const tokens = out.split('\0');
      if (tokens.pop() !== '' || tokens.length % 2 !== 0) return null;
      const entries: ShadowDiffEntry[] = [];
      for (let i = 0; i + 1 < tokens.length; i += 2) {
        const header = tokens[i]!;
        const path = tokens[i + 1]!;
        // Only ordinary file modes and the absent side of an add/delete
        // are restorable. In particular a removed symlink is not a text file.
        const match = /^:(?:100644|100755|000000) (?:100644|100755|000000) [0-9a-f]+ ([0-9a-f]{40}|[0-9a-f]{64}) ([AMD])$/u.exec(header);
        const code = match?.[2];
        entries.push({
          path, status: code === 'A' || code === 'M' || code === 'D' ? code : 'unsupported',
          afterObject: code === 'A' || code === 'M' ? match?.[1] ?? null : null,
        });
      }
      return entries;
    } catch {
      return null;
    }
  }

  /** A user may save again between write-tree and checkpoint persistence.
   * The live file is only a fast path when it is the captured Git object. */
  readAfterFile(sessionId: string, cwd: string, tree: ShadowTree, change: ShadowDiffEntry, canonical: string) {
    const object = change.afterObject;
    if (!object) return null;
    const matches = (data: Buffer) => createHash(object.length === 64 ? 'sha256' : 'sha1')
      .update('blob ' + data.length + '\0').update(data).digest('hex') === object;
    try {
      const snapshot = readFileSnapshot(canonical, MAX_SHADOW_BLOB_BYTES);
      if (matches(snapshot.content)) return { data: snapshot.content, mode: snapshot.mode };
    } catch { /* Fall back to the captured object if the file vanished or changed. */ }
    const data = this.readBlobAtTree(sessionId, cwd, tree.sha, change.path);
    return data && matches(data) ? { data, mode: null } : null;
  }

  /** Null means that no bytes could be verified, not that a path was absent. */
  readBlobAtTree(sessionId: string, cwd: string, treeSha: string, relPath: string): Buffer | null {
    const { gitDir, indexFile } = this.#paths(sessionId);
    if (!existsSync(gitDir)) return null;
    try {
      return execFileSync(hostGit, ['cat-file', 'blob', `${treeSha}:${relPath}`], {
        windowsHide: true,
        cwd,
        maxBuffer: MAX_SHADOW_BLOB_BYTES,
        timeout: 10_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
          HOME: process.env.HOME ?? '/tmp',
          GIT_DIR: gitDir,
          GIT_WORK_TREE: cwd,
          GIT_INDEX_FILE: indexFile,
          GIT_CONFIG_NOSYSTEM: '1',
        },
      });
    } catch {
      return null;
    }
  }

  /** Clean up a deleted session's shadow Git directory and index file. */
  deleteSession(sessionId: string): void {
    const root = lstatSync(this.#rootDir, { bigint: true });
    if (!root.isDirectory() || root.dev !== this.#rootIdentity.dev || root.ino !== this.#rootIdentity.ino ||
        !/^[a-zA-Z0-9._-]+$/u.test(sessionId)) throw new Error('Unable to identify owned shadow storage.');
    this.#pathspecs.delete(sessionId);
    this.#ignored.delete(sessionId);
    const { gitDir, indexFile } = this.#paths(sessionId);
    rmSync(gitDir, { recursive: true, force: true });
    rmSync(indexFile, { force: true });
  }
}
