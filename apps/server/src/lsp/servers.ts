import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { LspServerDefinition } from './types.ts';

const require = createRequire(import.meta.url);

function packageManifest(packageName: string): { readonly version: string; readonly directory: string } {
  const manifestPath = require.resolve(packageName + '/package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown };
  return {
    version: typeof manifest.version === 'string' ? manifest.version : 'unknown',
    directory: dirname(manifestPath),
  };
}

function packageEntry(packageName: string, relativePath: string): { readonly path: string; readonly version: string } {
  const manifest = packageManifest(packageName);
  return { path: join(manifest.directory, relativePath), version: manifest.version };
}

function optionalTypeScriptTsserver(): string | null {
  try {
    return join(packageManifest('typescript').directory, 'lib', 'tsserver.js');
  } catch {
    return null;
  }
}

const typescriptServer = packageEntry('typescript-language-server', 'lib/cli.mjs');
const pyrightServer = packageEntry('pyright', 'langserver.index.js');
const typescriptTsserver = optionalTypeScriptTsserver();

/**
 * Fixed development servers, launched with the running Node executable and
 * the entry points of project-installed packages. Resolution starts from this
 * module, so the same pinned versions are used regardless of the workspace
 * PATH or a project-local node_modules. No project config can change these
 * commands.
 *
 * The TypeScript server prefers the workspace TypeScript and falls back to
 * the repository TypeScript 6 installation when the workspace has none.
 * Trusted custom servers can still pass --tsserver-path themselves.
 */
export const BUILTIN_LSP_SERVERS: readonly LspServerDefinition[] = [
  {
    id: 'typescript-language-server',
    version: typescriptServer.version,
    command: process.execPath,
    args: [typescriptServer.path, '--stdio'],
    languageIds: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'],
    rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
    ...(typescriptTsserver === null
      ? {}
      : { initializationOptions: { tsserver: { fallbackPath: typescriptTsserver } } }),
  },
  {
    id: 'pyright',
    version: pyrightServer.version,
    command: process.execPath,
    args: [pyrightServer.path, '--stdio'],
    languageIds: ['python'],
    rootMarkers: ['pyrightconfig.json', 'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt'],
  },
];
