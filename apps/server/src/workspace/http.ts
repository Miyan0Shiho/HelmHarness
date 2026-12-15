import { execFile } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ToolInputError } from '@helmharness/runtime';
import { compileGrepPattern, grepWorkspace } from '../tools/file-search.ts';
import { PathGuard } from '../tools/path-guard.ts';
import { ServiceFailure } from '../service-contract.ts';

const execFileAsync = promisify(execFile);

const IdParam = z.object({ id: z.string().min(1).max(256) });
const TreeQuery = z.object({
  path: z.string().max(4096).optional(),
  showHidden: z.enum(['0', '1', 'true', 'false']).optional(),
});
const FileQuery = z.object({
  path: z.string().min(1).max(4096),
  maxBytes: z.coerce.number().int().min(1024).max(2 * 1024 * 1024).optional(),
});
const SearchQuery = z.object({
  q: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
const GrepQuery = z.object({
  q: z.string().trim().min(1).max(512),
  path: z.string().max(4096).optional(),
  include: z.string().max(512).optional(),
  fixed: z.enum(['0', '1', 'true', 'false']).optional(),
  ignoreCase: z.enum(['0', '1', 'true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const SaveFileBody = z.object({
  path: z.string().min(1).max(4096),
  content: z.string().max(2 * 1024 * 1024),
}).strict();
const GitQuery = z.object({
  path: z.string().max(4096).optional(),
});

const DEFAULT_IGNORED_DIRS = new Set([
  '.git', 'node_modules', '.next', '.nuxt', '.svelte-kit', 'dist', 'build',
  '.turbo', '.cache', '__pycache__', '.venv', 'venv', 'target', 'output',
]);

const MAX_TREE_ENTRIES = 500;
const DEFAULT_MAX_TEXT_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_SEARCH_VISITED = 6000;

export interface WorkspaceTreeEntry {
  readonly name: string;
  readonly relPath: string;
  readonly kind: 'dir' | 'file';
  readonly sizeBytes?: number;
}

export interface WorkspaceTreeView {
  readonly path: string;
  readonly entries: readonly WorkspaceTreeEntry[];
  readonly truncated: boolean;
}

export interface WorkspaceFilePreview {
  readonly relPath: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly kind: 'text' | 'image' | 'binary_unsupported';
  readonly mimeType: string;
  readonly language?: string;
  readonly content?: string;
  readonly dataUrl?: string;
  readonly truncated: boolean;
}

export interface WorkspaceGitFile {
  readonly path: string;
  readonly indexStatus: string;
  readonly worktreeStatus: string;
  readonly status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';
}

export interface WorkspaceGitView {
  readonly isGitRepo: boolean;
  readonly branch: string | null;
  readonly files: readonly WorkspaceGitFile[];
  readonly diff?: string;
  readonly diffTruncated?: boolean;
}

export interface WorkspaceSearchResult {
  readonly query: string;
  readonly matches: readonly { readonly relPath: string; readonly name: string; readonly kind: 'dir' | 'file' }[];
  readonly truncated: boolean;
}

const IMAGE_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

const EXT_LANGUAGE: Readonly<Record<string, string>> = {
  '.ts': 'typescript', '.tsx': 'tsx', '.mts': 'typescript', '.cts': 'typescript',
  '.js': 'javascript', '.jsx': 'jsx', '.mjs': 'javascript', '.cjs': 'javascript',
  '.json': 'json', '.jsonc': 'json', '.md': 'markdown', '.mdx': 'markdown',
  '.css': 'css', '.scss': 'scss', '.html': 'html', '.htm': 'html', '.xml': 'xml',
  '.py': 'python', '.rs': 'rust', '.go': 'go', '.java': 'java', '.c': 'c', '.cpp': 'cpp',
  '.h': 'c', '.hpp': 'cpp', '.sh': 'bash', '.zsh': 'bash', '.bash': 'bash',
  '.yml': 'yaml', '.yaml': 'yaml', '.toml': 'toml', '.sql': 'sql', '.tex': 'latex',
  '.csv': 'csv', '.txt': 'text', '.dockerfile': 'dockerfile',
};

function toPosixRel(root: string, target: string): string {
  const rel = relative(root, target);
  if (rel === '' || rel === '.') return '';
  return sep === '/' ? rel : rel.split(sep).join('/');
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) return true;
  }
  return false;
}

function resolveDir(guard: PathGuard, relInput?: string): string {
  const trimmed = (relInput ?? '').trim();
  if (trimmed === '' || trimmed === '.' || trimmed === '/') return guard.workspace;
  return guard.resolve(trimmed);
}

function listTree(guard: PathGuard, relInput: string | undefined, showHidden: boolean): WorkspaceTreeView {
  let targetDir: string;
  try {
    targetDir = resolveDir(guard, relInput);
  } catch (error) {
    if (error instanceof ToolInputError) throw new ServiceFailure('WORKSPACE_PATH_DENIED', error.message, 403);
    throw error;
  }
  let stat;
  try { stat = statSync(targetDir); }
  catch { throw new ServiceFailure('WORKSPACE_PATH_NOT_FOUND', 'Directory does not exist.', 404); }
  if (!stat.isDirectory()) throw new ServiceFailure('WORKSPACE_INVALID_PATH', 'Requested path is not a directory.', 400);

  let dirents;
  try { dirents = readdirSync(targetDir, { withFileTypes: true }); }
  catch { throw new ServiceFailure('WORKSPACE_READ_FAILED', 'Unable to read directory.', 500); }

  const entries: WorkspaceTreeEntry[] = [];
  for (const dirent of dirents) {
    const name = dirent.name;
    if (!showHidden && name.startsWith('.')) continue;
    if (!showHidden && dirent.isDirectory() && DEFAULT_IGNORED_DIRS.has(name)) continue;
    const candidate = join(targetDir, name);
    let canonical: string;
    try {
      canonical = guard.canonicalizeExisting(candidate);
    } catch {
      // Skip protected paths (.env, .helmharness, dataDir) and escaping symlinks silently.
      continue;
    }
    let st;
    try { st = statSync(canonical); }
    catch { continue; }
    if (st.isDirectory()) {
      entries.push({ name, relPath: toPosixRel(guard.workspace, canonical), kind: 'dir' });
    } else if (st.isFile()) {
      entries.push({ name, relPath: toPosixRel(guard.workspace, canonical), kind: 'file', sizeBytes: st.size });
    }
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  const truncated = entries.length > MAX_TREE_ENTRIES;
  return {
    path: toPosixRel(guard.workspace, targetDir),
    entries: truncated ? entries.slice(0, MAX_TREE_ENTRIES) : entries,
    truncated,
  };
}

function readPrefixBytes(filePath: string, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0);
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const n = readSync(fd, buf, offset, maxBytes - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function previewFile(guard: PathGuard, relInput: string, maxBytes: number): WorkspaceFilePreview {
  let targetFile: string;
  try {
    targetFile = guard.resolve(relInput);
  } catch (error) {
    if (error instanceof ToolInputError) throw new ServiceFailure('WORKSPACE_PATH_DENIED', error.message, 403);
    throw error;
  }
  let stat;
  try { stat = statSync(targetFile); }
  catch { throw new ServiceFailure('WORKSPACE_PATH_NOT_FOUND', 'File does not exist.', 404); }
  if (!stat.isFile()) throw new ServiceFailure('WORKSPACE_INVALID_PATH', 'Requested path is not a file.', 400);

  const relPath = toPosixRel(guard.workspace, targetFile);
  const name = relPath.split('/').at(-1) ?? relPath;
  const ext = extname(name).toLowerCase();
  const imageMime = IMAGE_MIME[ext];

  if (imageMime !== undefined && ext !== '.svg') {
    if (stat.size > MAX_IMAGE_BYTES) {
      return {
        relPath, name, sizeBytes: stat.size, kind: 'binary_unsupported',
        mimeType: imageMime, truncated: true,
      };
    }
    const raw = readFileSync(targetFile);
    return {
      relPath, name, sizeBytes: stat.size, kind: 'image', mimeType: imageMime,
      dataUrl: `data:${imageMime};base64,${raw.toString('base64')}`,
      truncated: false,
    };
  }

  // Bounded fd read prevents OOM when previewing multi-hundred-MB logs or binary blobs.
  const readLimit = Math.min(stat.size, maxBytes);
  const slice = readPrefixBytes(targetFile, readLimit);
  if (isBinaryBuffer(slice)) {
    return {
      relPath, name, sizeBytes: stat.size, kind: 'binary_unsupported',
      mimeType: 'application/octet-stream', truncated: stat.size > readLimit,
    };
  }
  const language = ext === '.svg'
    ? 'xml'
    : (EXT_LANGUAGE[ext] ?? (name.toLowerCase() === 'dockerfile' ? 'dockerfile' : 'text'));
  const svgDataUrl = ext === '.svg' && stat.size <= DEFAULT_MAX_TEXT_BYTES
    ? `data:image/svg+xml;base64,${slice.toString('base64')}`
    : undefined;
  return {
    relPath, name, sizeBytes: stat.size, kind: 'text',
    mimeType: ext === '.md' ? 'text/markdown' : ext === '.svg' ? 'image/svg+xml' : 'text/plain',
    language,
    content: slice.toString('utf8'),
    ...(svgDataUrl === undefined ? {} : { dataUrl: svgDataUrl }),
    truncated: stat.size > readLimit,
  };
}

function saveWorkspaceFile(guard: PathGuard, relInput: string, content: string): { readonly relPath: string; readonly sizeBytes: number } {
  let targetFile: string;
  try {
    targetFile = guard.resolve(relInput);
  } catch (error) {
    if (error instanceof ToolInputError) throw new ServiceFailure('WORKSPACE_PATH_DENIED', error.message, 403);
    throw error;
  }
  let existingMode: number | null = null;
  if (existsSync(targetFile)) {
    const st = statSync(targetFile);
    if (!st.isFile()) throw new ServiceFailure('WORKSPACE_INVALID_PATH', 'Target path is not a regular file.', 400);
    existingMode = st.mode & 0o777;
  }
  mkdirSync(dirname(targetFile), { recursive: true });
  const tmp = `${targetFile}.helm-edit-${process.pid}-${Date.now()}`;
  const buf = Buffer.from(content, 'utf8');
  writeFileSync(tmp, buf);
  if (existingMode !== null) {
    try { chmodSync(tmp, existingMode); } catch { /* ignore */ }
  }
  renameSync(tmp, targetFile);
  return { relPath: toPosixRel(guard.workspace, targetFile), sizeBytes: buf.byteLength };
}

async function inspectWorkspaceGit(guard: PathGuard, diffPath?: string): Promise<WorkspaceGitView> {
  const cwd = guard.workspace;
  const runGit = async (args: readonly string[]): Promise<string> => {
    const { stdout } = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 8_000,
    });
    return stdout;
  };
  try {
    await runGit(['rev-parse', '--is-inside-work-tree']);
  } catch {
    return { isGitRepo: false, branch: null, files: [] };
  }

  let branch: string | null = null;
  try {
    branch = (await runGit(['branch', '--show-current'])).trim() || null;
  } catch { /* unborn or detached */ }

  const rawStatus = await runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const tokens = rawStatus.split('\0');
  const files: WorkspaceGitFile[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0] ?? ' ';
    const y = token[1] ?? ' ';
    let relPath = token.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1; // skip original path in porcelain -z
    }
    try {
      const canonical = guard.resolve(relPath);
      relPath = toPosixRel(cwd, canonical);
    } catch {
      continue; // hide protected paths like .env / .helmharness
    }
    let status: WorkspaceGitFile['status'] = 'modified';
    if (x === '?' && y === '?') status = 'untracked';
    else if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) status = 'conflicted';
    else if (x === 'R' || y === 'R') status = 'renamed';
    else if (x === 'D' || y === 'D') status = 'deleted';
    else if (x === 'A' || y === 'A') status = 'added';
    files.push({ path: relPath, indexStatus: x, worktreeStatus: y, status });
  }

  if (diffPath !== undefined && diffPath.trim() !== '') {
    let safeRel: string;
    try {
      safeRel = toPosixRel(cwd, guard.resolve(diffPath));
    } catch (error) {
      if (error instanceof ToolInputError) throw new ServiceFailure('WORKSPACE_PATH_DENIED', error.message, 403);
      throw error;
    }
    let diff = '';
    try {
      diff = await runGit(['diff', '--no-ext-diff', 'HEAD', '--', safeRel]);
    } catch {
      try { diff = await runGit(['diff', '--no-ext-diff', '--', safeRel]); } catch { diff = ''; }
    }
    if (diff === '') {
      // Untracked file: show synthetic addition diff if text and <= 128 KiB
      const fullPath = guard.resolve(safeRel);
      if (existsSync(fullPath) && statSync(fullPath).isFile()) {
        const st = statSync(fullPath);
        const bytes = readPrefixBytes(fullPath, Math.min(st.size, 128 * 1024));
        if (!isBinaryBuffer(bytes)) {
          const lines = bytes.toString('utf8').split('\n').map(l => '+' + l);
          diff = `--- /dev/null\n+++ b/${safeRel}\n@@ -0,0 +1,${lines.length} @@\n${lines.join('\n')}`;
        }
      }
    }
    const maxDiff = 256 * 1024;
    const diffTruncated = diff.length > maxDiff;
    return {
      isGitRepo: true,
      branch,
      files,
      diff: diffTruncated ? diff.slice(0, maxDiff) + '\n…(truncated)' : diff,
      diffTruncated,
    };
  }

  return { isGitRepo: true, branch, files };
}

function searchWorkspace(guard: PathGuard, rawQuery: string, limit: number): WorkspaceSearchResult {
  const query = rawQuery.trim();
  const needle = query.toLowerCase();
  const matches: { relPath: string; name: string; kind: 'dir' | 'file' }[] = [];
  const queue: string[] = [guard.workspace];
  let visited = 0;
  let truncated = false;

  while (queue.length > 0 && matches.length < limit) {
    const current = queue.shift()!;
    let dirents;
    try { dirents = readdirSync(current, { withFileTypes: true }); }
    catch { continue; }
    for (const dirent of dirents) {
      visited += 1;
      if (visited > MAX_SEARCH_VISITED) { truncated = true; break; }
      const name = dirent.name;
      if (name.startsWith('.') && name !== '.agents' && name !== '.agent') continue;
      if (dirent.isDirectory() && DEFAULT_IGNORED_DIRS.has(name)) continue;
      const candidate = join(current, name);
      try {
        const lst = lstatSync(candidate);
        if (lst.isSymbolicLink()) continue;
      } catch { continue; }
      let canonical: string;
      try { canonical = guard.canonicalizeExisting(candidate); }
      catch { continue; }
      const relPath = toPosixRel(guard.workspace, canonical);
      const isDir = dirent.isDirectory();
      if (isDir) queue.push(canonical);
      if (needle === '' || relPath.toLowerCase().includes(needle)) {
        if (!isDir || needle !== '') {
          matches.push({ relPath, name, kind: isDir ? 'dir' : 'file' });
          if (matches.length >= limit) { truncated = true; break; }
        }
      }
    }
    if (truncated) break;
  }

  matches.sort((a, b) => {
    const aName = a.name.toLowerCase().startsWith(needle) ? 0 : 1;
    const bName = b.name.toLowerCase().startsWith(needle) ? 0 : 1;
    if (aName !== bName) return aName - bName;
    if (a.kind !== b.kind) return a.kind === 'file' ? -1 : 1;
    return a.relPath.length - b.relPath.length || a.relPath.localeCompare(b.relPath);
  });

  return { query, matches, truncated };
}

export function registerWorkspaceRoutes(
  app: FastifyInstance,
  options: {
    readonly resolveSessionCwd: (sessionId: string) => Promise<string | null>;
    readonly protectedPaths: readonly string[];
    readonly onWorkspaceChanged?: (sessionId: string) => void;
  },
): void {
  async function guardFor(sessionId: string): Promise<PathGuard> {
    const cwd = await options.resolveSessionCwd(sessionId);
    if (cwd === null) throw new ServiceFailure('SESSION_NOT_FOUND', 'Session does not exist.', 404);
    try {
      return new PathGuard(cwd, options.protectedPaths);
    } catch (error) {
      if (error instanceof ToolInputError) throw new ServiceFailure('WORKSPACE_INVALID', error.message, 400);
      throw error;
    }
  }

  app.get('/api/sessions/:id/workspace/tree', async request => {
    const { id } = IdParam.parse(request.params);
    const query = TreeQuery.parse(request.query);
    const showHidden = query.showHidden === '1' || query.showHidden === 'true';
    const guard = await guardFor(id);
    return listTree(guard, query.path, showHidden);
  });

  app.get('/api/sessions/:id/workspace/file', async request => {
    const { id } = IdParam.parse(request.params);
    const query = FileQuery.parse(request.query);
    const guard = await guardFor(id);
    return previewFile(guard, query.path, query.maxBytes ?? DEFAULT_MAX_TEXT_BYTES);
  });

  app.put('/api/sessions/:id/workspace/file', async request => {
    const { id } = IdParam.parse(request.params);
    const body = SaveFileBody.parse(request.body);
    const guard = await guardFor(id);
    const saved = saveWorkspaceFile(guard, body.path, body.content);
    options.onWorkspaceChanged?.(id);
    return saved;
  });

  app.get('/api/sessions/:id/workspace/search', async request => {
    const { id } = IdParam.parse(request.params);
    const query = SearchQuery.parse(request.query);
    const guard = await guardFor(id);
    return searchWorkspace(guard, query.q ?? '', query.limit ?? 50);
  });

  app.get('/api/sessions/:id/workspace/grep', async request => {
    const { id } = IdParam.parse(request.params);
    const query = GrepQuery.parse(request.query);
    const guard = await guardFor(id);
    const fixed = query.fixed === '1' || query.fixed === 'true';
    const ignoreCase = query.ignoreCase !== '0' && query.ignoreCase !== 'false';
    let pattern: RegExp;
    try {
      pattern = compileGrepPattern(query.q, fixed, ignoreCase);
    } catch (error) {
      throw new ServiceFailure('INVALID_PATTERN', error instanceof Error ? error.message : 'Invalid grep pattern.', 400);
    }
    const targetRoot = resolveDir(guard, query.path);
    const isFile = existsSync(targetRoot) && statSync(targetRoot).isFile();
    const result = grepWorkspace({
      guard,
      base: targetRoot,
      baseIsFile: isFile,
      regex: pattern,
      include: query.include ?? null,
      maxMatches: query.limit ?? 100,
    });
    return {
      query: query.q,
      matches: result.matches,
      truncated: result.truncated,
      skippedBinaryFiles: result.skippedBinary,
    };
  });

  app.get('/api/sessions/:id/workspace/git', async request => {
    const { id } = IdParam.parse(request.params);
    const query = GitQuery.parse(request.query ?? {});
    const guard = await guardFor(id);
    return inspectWorkspaceGit(guard, query.path);
  });
}
