import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ToolInputError } from '@helmharness/runtime';
import { PathGuard } from '../tools/path-guard.ts';
import { ServiceFailure } from '../service-contract.ts';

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

  const readLimit = Math.min(stat.size, maxBytes);
  const full = readFileSync(targetFile);
  const slice = full.subarray(0, readLimit);
  if (isBinaryBuffer(slice)) {
    return {
      relPath, name, sizeBytes: stat.size, kind: 'binary_unsupported',
      mimeType: 'application/octet-stream', truncated: stat.size > readLimit,
    };
  }
  const language = EXT_LANGUAGE[ext] ?? (name.toLowerCase() === 'dockerfile' ? 'dockerfile' : 'text');
  return {
    relPath, name, sizeBytes: stat.size, kind: 'text',
    mimeType: ext === '.md' ? 'text/markdown' : 'text/plain',
    language,
    content: slice.toString('utf8'),
    truncated: stat.size > readLimit,
  };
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

  app.get('/api/sessions/:id/workspace/search', async request => {
    const { id } = IdParam.parse(request.params);
    const query = SearchQuery.parse(request.query);
    const guard = await guardFor(id);
    return searchWorkspace(guard, query.q ?? '', query.limit ?? 50);
  });
}
