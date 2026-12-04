import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { LspServerDefinition } from './types.ts';

const require = createRequire(import.meta.url);

interface PackageManifest {
  readonly version: string;
  readonly directory: string;
}

function packageManifest(packageName: string): PackageManifest {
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

const typescriptServer = packageEntry('typescript-language-server', 'lib/cli.mjs');
const pyrightServer = packageEntry('pyright', 'langserver.index.js');
const typescript = packageManifest('typescript');
const typescriptTsserver = join(typescript.directory, 'lib', 'tsserver.js');

/**
 * Fixed development servers, launched with the running Node executable and
 * the entry points of project-installed packages. Resolution starts from this
 * module, so the same pinned versions are used regardless of the workspace
 * PATH or a project-local node_modules. No project config can change these
 * commands.
 *
 * TypeScript always uses the host-installed compiler through an explicit
 * tsserver.path. A workspace node_modules/typescript entry is never executed
 * by the built-in definition; a trusted custom server can opt into one.
 * Automatic typing acquisition is disabled so ordinary navigation never
 * starts npm to fetch @types packages.
 */
export const BUILTIN_LSP_SERVERS: readonly LspServerDefinition[] = [
  {
    id: 'typescript-language-server',
    version: typescriptServer.version,
    compilerVersion: typescript.version,
    command: process.execPath,
    args: [typescriptServer.path, '--stdio'],
    languageIds: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'],
    rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
    initializationOptions: {
      tsserver: { path: typescriptTsserver },
      disableAutomaticTypingAcquisition: true,
    },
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
