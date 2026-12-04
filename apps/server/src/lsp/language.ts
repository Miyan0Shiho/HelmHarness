import { realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { LspServerDefinition } from './types.ts';

const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascriptreact',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.pyi': 'python',
};

export function languageIdForPath(path: string): string | null {
  return LANGUAGE_BY_EXTENSION[extname(path).toLowerCase()] ?? null;
}

export function serverForLanguage(
  languageId: string,
  servers: readonly LspServerDefinition[],
): LspServerDefinition | null {
  return servers.find(server => server.languageIds.includes(languageId)) ?? null;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

/**
 * Nearest directory from the file upward that contains one of the server's
 * fixed root markers, stopping at the workspace boundary. Only file existence
 * is inspected; marker contents are never interpreted as commands.
 */
export function projectRootFor(
  filePath: string,
  workspace: string,
  markers: readonly string[],
): string {
  if (markers.length === 0) return workspace;
  let current = dirname(filePath);
  for (;;) {
    for (const marker of markers) {
      const safe = marker.length > 0 && marker !== '.' && marker !== '..'
        && !marker.includes('/') && !marker.includes('\\');
      if (!safe) continue;
      try {
        statSync(join(current, marker));
        return current;
      } catch {
        // Marker absent at this level; keep walking up.
      }
    }
    if (current === workspace) return workspace;
    const parent = dirname(current);
    if (parent === current || !isInside(workspace, parent)) return workspace;
    current = parent;
  }
}

/** Convert a server-provided file URI to an absolute native path. */
export function fileUriToPath(uri: string): string | null {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== 'file:') return null;
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

export function pathToFileUri(path: string): string {
  return pathToFileURL(path).href;
}

/** Best-effort real path used only to classify a result before reading it. */
export function canonicalOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
