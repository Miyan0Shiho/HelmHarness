import { closeSync, constants, fstatSync, globSync, lstatSync, openSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { ToolInputError } from '@helmharness/runtime';
import type { PathGuard } from './path-guard.ts';

const { O_RDONLY, O_NOFOLLOW } = constants;
const DEFAULT_EXCLUDES = [
  '**/node_modules/**',
  '**/.git/**',
  '**/.helmharness/**',
  '**/dist/**',
  '**/build/**',
  '**/.next/**',
  '**/target/**',
  '**/.venv/**',
  '**/__pycache__/**',
  '**/coverage/**',
];
const EXCLUDED_SEGMENTS = new Set([
  'node_modules',
  '.git',
  '.helmharness',
  'dist',
  'build',
  '.next',
  'target',
  '.venv',
  '__pycache__',
  'coverage',
]);
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GREP_LINE_CHARS = 500;

export interface GlobMatch {
  readonly path: string;
  readonly directory: boolean;
}

export interface GlobResult {
  readonly matches: readonly GlobMatch[];
  readonly total: number;
}

export interface GrepMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

export interface GrepResult {
  readonly matches: readonly GrepMatch[];
  readonly filesSearched: number;
  readonly skippedBinary: number;
  readonly skippedLarge: number;
  readonly truncated: boolean;
}

export function assertGlobPattern(pattern: string): void {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new ToolInputError('Glob pattern must not be empty.', ['pattern']);
  }
  if (pattern.length > 4096) throw new ToolInputError('Glob pattern is too long.', ['pattern']);
  if (pattern.includes('\0')) throw new ToolInputError('Glob pattern must not contain NUL bytes.', ['pattern']);
  if (isAbsolute(pattern)) throw new ToolInputError('Glob pattern must be relative.', ['pattern']);
  const segments = pattern.replaceAll(sep, '/').split('/');
  if (segments.some(segment => segment === '..')) {
    throw new ToolInputError('Glob pattern must not escape the search root.', ['pattern']);
  }
}

function excluded(relative: string): boolean {
  return relative.replaceAll(sep, '/').split('/').some(segment => EXCLUDED_SEGMENTS.has(segment));
}

function safeGlob(base: string, pattern: string): string[] {
  try {
    return globSync(pattern, { cwd: base, exclude: DEFAULT_EXCLUDES });
  } catch (error) {
    throw new ToolInputError(
      'Glob pattern could not be evaluated: ' + (error instanceof Error ? error.message : String(error)),
      ['pattern'],
    );
  }
}

export function globWorkspace(
  guard: PathGuard,
  base: string,
  pattern: string,
  limit: number,
): GlobResult {
  const candidates = safeGlob(base, pattern);
  const matches: GlobMatch[] = [];
  let total = 0;
  for (const relative of candidates) {
    if (relative.length === 0 || excluded(relative)) continue;
    const absolute = join(base, relative);
    if (!guard.contains(absolute) || guard.isProtected(absolute)) continue;
    let directory = false;
    try {
      const info = lstatSync(absolute);
      if (info.isSymbolicLink()) {
        const target = guard.canonicalizeExisting(absolute);
        directory = statSync(target).isDirectory();
      } else {
        directory = info.isDirectory();
      }
    } catch {
      continue;
    }
    total += 1;
    if (matches.length < limit) matches.push({ path: guard.relativePath(absolute), directory });
  }
  matches.sort((left, right) => left.path.localeCompare(right.path));
  return { matches, total };
}

export function compileGrepPattern(pattern: string, fixed: boolean, ignoreCase: boolean): RegExp {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new ToolInputError('Search pattern must not be empty.', ['pattern']);
  }
  if (pattern.length > 2000) throw new ToolInputError('Search pattern is too long.', ['pattern']);
  const source = fixed ? pattern.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') : pattern;
  try {
    return new RegExp(source, ignoreCase ? 'i' : '');
  } catch (error) {
    throw new ToolInputError(
      'Invalid search pattern: ' + (error instanceof Error ? error.message : String(error)),
      ['pattern'],
    );
  }
}

function includesBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8192);
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

function readCandidate(absolute: string): Buffer | null {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(absolute, O_RDONLY | O_NOFOLLOW);
    const info = fstatSync(descriptor);
    if (!info.isFile()) return null;
    return readFileSync(descriptor);
  } catch {
    return null;
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the read result.
      }
    }
  }
}

function candidateFiles(guard: PathGuard, base: string, isFile: boolean, include: string | null): string[] {
  if (isFile) return [base];
  let included: Set<string> | null = null;
  if (include !== null) {
    included = new Set(safeGlob(base, include));
  }
  const files: string[] = [];
  for (const relative of safeGlob(base, '**/*')) {
    if (relative.length === 0 || excluded(relative)) continue;
    if (included !== null && !included.has(relative)) continue;
    const absolute = join(base, relative);
    if (!guard.contains(absolute) || guard.isProtected(absolute)) continue;
    let info;
    try {
      info = lstatSync(absolute);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    files.push(absolute);
  }
  files.sort((left, right) => left.localeCompare(right));
  return files;
}

export function grepWorkspace(options: {
  readonly guard: PathGuard;
  readonly base: string;
  readonly baseIsFile: boolean;
  readonly regex: RegExp;
  readonly include: string | null;
  readonly maxMatches: number;
}): GrepResult {
  const matches: GrepMatch[] = [];
  let filesSearched = 0;
  let skippedBinary = 0;
  let skippedLarge = 0;
  let truncated = false;
  for (const absolute of candidateFiles(options.guard, options.base, options.baseIsFile, options.include)) {
    if (matches.length >= options.maxMatches) {
      truncated = true;
      break;
    }
    let size: number;
    try {
      size = statSync(absolute).size;
    } catch {
      continue;
    }
    if (size > MAX_GREP_FILE_BYTES) {
      skippedLarge += 1;
      continue;
    }
    const buffer = readCandidate(absolute);
    if (buffer === null) continue;
    if (includesBinary(buffer)) {
      skippedBinary += 1;
      continue;
    }
    filesSearched += 1;
    const relative = options.guard.relativePath(absolute);
    const lines = buffer.toString('utf8').split(/\r?\n/u);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex] ?? '';
      if (!options.regex.test(line)) continue;
      const shown = line.length > MAX_GREP_LINE_CHARS
        ? line.slice(0, MAX_GREP_LINE_CHARS) + '... (line truncated)'
        : line;
      matches.push({ path: relative, line: lineIndex + 1, text: shown });
      if (matches.length >= options.maxMatches) {
        truncated = true;
        break;
      }
    }
  }
  return { matches, filesSearched, skippedBinary, skippedLarge, truncated };
}
