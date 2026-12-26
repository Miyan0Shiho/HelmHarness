import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostGit } from '../execution/host-process.ts';

const SHADOW_EXCLUDES = [
  ':(exclude)node_modules',
  ':(exclude).git',
  ':(exclude).helmharness',
  ':(exclude)dist',
  ':(exclude)build',
  ':(exclude).next',
  ':(exclude)target',
  ':(exclude).venv',
  ':(exclude)__pycache__',
  ':(exclude)coverage',
];

export interface ShadowDiffEntry {
  readonly path: string;
  readonly status: 'A' | 'M' | 'D' | 'unsupported';
}

/**
 * Isolated per-session shadow Git object store (`<dataDir>/checkpoints/shadow/<sessionId>.git`).
 * Captures full-workspace snapshots (including changes made by shell, Python, formatters, or MCP)
 * without ever touching the user's real `.git` repository or staging area.
 */
export class ShadowGitStore {
  readonly #rootDir: string;

  constructor(dataDir: string) {
    this.#rootDir = join(dataDir, 'checkpoints', 'shadow');
    mkdirSync(this.#rootDir, { recursive: true, mode: 0o700 });
  }

  #paths(sessionId: string) {
    const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
    return {
      gitDir: join(this.#rootDir, `${safeId}.git`),
      indexFile: join(this.#rootDir, `${safeId}.index`),
    };
  }

  #run(sessionId: string, cwd: string, args: readonly string[]): string {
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
    return execFileSync(hostGit, args, {
      windowsHide: true,
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15_000,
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
  }

  /** Snapshot the entire working directory into an immutable Git tree SHA. */
  captureTree(sessionId: string, cwd: string): string | null {
    try {
      this.#run(sessionId, cwd, ['add', '-A', '--', '.', ...SHADOW_EXCLUDES]);
      const treeSha = this.#run(sessionId, cwd, ['write-tree']).trim();
      return /^[a-f0-9]{40,64}$/u.test(treeSha) ? treeSha : null;
    } catch {
      return null;
    }
  }

  /** Compare two captured shadow trees to discover every path added, modified, or deleted (even via shell!). */
  diffTrees(sessionId: string, cwd: string, beforeTree: string, afterTree: string): ShadowDiffEntry[] | null {
    if (beforeTree === afterTree) return [];
    try {
      const out = this.#run(sessionId, cwd, [
        'diff-tree', '-r', '--no-renames', '--raw', '-z', beforeTree, afterTree,
      ]);
      const tokens = out.split('\0');
      if (tokens.pop() !== '' || tokens.length % 2 !== 0) return null;
      const entries: ShadowDiffEntry[] = [];
      for (let i = 0; i + 1 < tokens.length; i += 2) {
        const header = tokens[i]!;
        const path = tokens[i + 1]!;
        // Only ordinary file modes and the absent side of an add/delete
        // are restorable. In particular a removed symlink is not a text file.
        const code = /^:(?:100644|100755|000000) (?:100644|100755|000000) [0-9a-f]+ [0-9a-f]+ ([AMD])$/u.exec(header)?.[1];
        entries.push({ path, status: code === 'A' || code === 'M' || code === 'D' ? code : 'unsupported' });
      }
      return entries;
    } catch {
      return null;
    }
  }

  /** Null means that no bytes could be verified, not that a path was absent. */
  readBlobAtTree(sessionId: string, cwd: string, treeSha: string, relPath: string): Buffer | null {
    const { gitDir, indexFile } = this.#paths(sessionId);
    if (!existsSync(gitDir)) return null;
    try {
      return execFileSync(hostGit, ['cat-file', 'blob', `${treeSha}:${relPath}`], {
        windowsHide: true,
        cwd,
        maxBuffer: 25 * 1024 * 1024,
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
    const { gitDir, indexFile } = this.#paths(sessionId);
    try { rmSync(gitDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { rmSync(indexFile, { force: true }); } catch { /* ignore */ }
  }
}
