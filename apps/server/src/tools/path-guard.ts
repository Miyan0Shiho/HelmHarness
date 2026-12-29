import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative as relativePath, resolve, sep } from 'node:path';
import { ToolInputError } from '@helmharness/runtime';

const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';

function comparable(value: string): string {
  return CASE_INSENSITIVE ? value.toLowerCase() : value;
}

/** Separator-aware containment: /work-other is not inside /work. */
function within(root: string, target: string): boolean {
  const outer = comparable(root);
  const inner = comparable(target);
  if (inner === outer) return true;
  const prefix = outer.endsWith(sep) ? outer : outer + sep;
  return inner.startsWith(prefix);
}

function errnoCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : null;
}

/** Reject network/device paths before the first filesystem lookup. Win32
 * also accepts stream suffixes and trims trailing dots/spaces on ordinary
 * paths. Neither can safely participate in lexical permission checks. */
export function assertWindowsPath(input: string): void {
  if (/^[\\/]{2}/u.test(input)) {
    throw new ToolInputError('Network and device paths are not supported.', ['path']);
  }
  const tail = input.replace(/^[a-z]:(?=[\\/])/iu, '');
  for (const part of tail.split(/[\\/]/u)) {
    if (part === '' || part === '.' || part === '..') continue;
    if (/[<>:"|?*]|[. ]$/u.test(part)
        || /^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu.test(part)) {
      throw new ToolInputError('Ambiguous or reserved Windows path component.', ['path']);
    }
  }
}

/**
 * Resolve the nearest existing ancestor with realpath, then append the
 * non-existent tail. This handles write targets whose parent directory does
 * not exist yet and surfaces dangling symlinks instead of silently treating
 * them as plain missing names.
 */
function canonicalizeTarget(absolute: string): string {
  if (!isAbsolute(absolute)) throw new ToolInputError('Path must be absolute after resolution.', ['path']);
  const suffix: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      lstatSync(current);
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT') {
        const parent = dirname(current);
        if (parent === current) throw new ToolInputError('Path cannot be resolved.', ['path']);
        suffix.push(basename(current));
        current = parent;
        continue;
      }
      throw new ToolInputError('Path cannot be inspected' + (code === null ? '.' : ' (' + code + ').'), ['path']);
    }
    let real: string;
    try {
      real = realpathSync(current);
      // Win32 may report ENOENT for a child of an existing regular file,
      // whereas POSIX normally reports ENOTDIR during the first lstat.
      if (suffix.length > 0 && !statSync(real).isDirectory()) {
        throw new ToolInputError('Path ancestor must be a directory.', ['path']);
      }
    } catch (error) {
      if (error instanceof ToolInputError) throw error;
      throw new ToolInputError('Path contains a symbolic link that cannot be resolved.', ['path']);
    }
    return suffix.length === 0 ? real : join(real, ...suffix.reverse());
  }
}

function protectedSegment(segment: string): boolean {
  const value = comparable(segment);
  if (value === '.env' || value === '.helmharness') return true;
  return value.startsWith('.env.') && value !== '.env.example';
}

/**
 * Resolves user-supplied paths inside one workspace and rejects escapes,
 * protected descendants and symlink aliases. Every execute should resolve
 * again: prepare is validation only, not a capability token.
 */
export class PathGuard {
  readonly workspace: string;
  readonly #protectedRoots: readonly string[];

  constructor(workspace: string, protectedPaths: readonly string[] = []) {
    const absoluteWorkspace = resolve(workspace);
    let realWorkspace: string;
    try {
      realWorkspace = realpathSync(absoluteWorkspace);
    } catch {
      throw new ToolInputError('Workspace does not exist or cannot be resolved.', ['workspace']);
    }
    if (!statSync(realWorkspace).isDirectory()) {
      throw new ToolInputError('Workspace must be a directory.', ['workspace']);
    }
    this.workspace = realWorkspace;
    const roots = new Set<string>();
    for (const entry of protectedPaths) {
      const absolute = isAbsolute(entry) ? resolve(entry) : resolve(this.workspace, entry);
      try {
        roots.add(canonicalizeTarget(absolute));
      } catch {
        // A protected path that cannot be resolved yet is still protected lexically.
        roots.add(absolute);
      }
    }
    this.#protectedRoots = [...roots];
  }

  resolve(input: string): string {
    if (typeof input !== 'string') throw new ToolInputError('path must be a string.', ['path']);
    if (input.length === 0) throw new ToolInputError('path must not be empty.', ['path']);
    if (input.length > 4096) throw new ToolInputError('path is too long.', ['path']);
    if (input.includes('\0')) throw new ToolInputError('path must not contain NUL bytes.', ['path']);
    if (process.platform === 'win32') assertWindowsPath(input);
    const candidate = resolve(this.workspace, input);
    if (process.platform === 'win32') {
      this.assertInside(candidate);
      this.assertNotProtected(candidate);
    }
    const canonical = canonicalizeTarget(candidate);
    this.assertInside(canonical);
    this.assertNotProtected(canonical);
    return canonical;
  }

  canonicalizeExisting(absolute: string): string {
    if (!isAbsolute(absolute)) throw new ToolInputError('Expected an absolute path.', ['path']);
    const canonical = canonicalizeTarget(absolute);
    this.assertInside(canonical);
    this.assertNotProtected(canonical);
    return canonical;
  }

  contains(canonical: string): boolean {
    return within(this.workspace, canonical);
  }

  isProtected(canonical: string): boolean {
    for (const root of this.#protectedRoots) {
      if (within(root, canonical)) return true;
    }
    const relative = relativePath(this.workspace, canonical);
    if (relative === '') return false;
    return relative.split(sep).some(protectedSegment);
  }

  /** For directory listings only. Callers must skip links and recheck
   * individual targets through resolve() before using them. */
  protectedChildren(directory: string): (name: string) => boolean {
    this.assertInside(directory);
    this.assertNotProtected(directory);
    const key = comparable(directory);
    const names = new Set(this.#protectedRoots
      .filter(root => comparable(dirname(root)) === key)
      .map(root => comparable(basename(root))));
    return name => protectedSegment(name) || names.has(comparable(name));
  }

  /** Tool results, file receipts and checkpoint paths use a stable separator. */
  relativePath(canonical: string): string {
    const relative = relativePath(this.workspace, canonical);
    return relative === '' ? '.' : relative.replaceAll(sep, '/');
  }

  private assertInside(canonical: string): void {
    if (!within(this.workspace, canonical)) {
      throw new ToolInputError('Path escapes the session workspace.', ['path']);
    }
  }

  private assertNotProtected(canonical: string): void {
    if (this.isProtected(canonical)) {
      throw new ToolInputError('Path is in a protected location.', ['path']);
    }
  }
}
