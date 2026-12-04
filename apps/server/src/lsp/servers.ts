import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { LspServerDefinition } from './types.ts';

const require = createRequire(import.meta.url);

function packageEntry(packageName: string, relativePath: string): string {
  const manifest = require.resolve(packageName + '/package.json');
  return join(dirname(manifest), relativePath);
}

/**
 * Fixed development servers, launched with the running Node executable and
 * the entry points of project-installed packages. Resolution starts from this
 * module, so the same pinned versions are used regardless of the workspace
 * PATH or a project-local node_modules. No project config can change these
 * commands.
 *
 * Verified package versions:
 * - typescript-language-server 6.0.1
 * - pyright 1.1.414
 */
export const BUILTIN_LSP_SERVERS: readonly LspServerDefinition[] = [
  {
    id: 'typescript-language-server',
    command: process.execPath,
    args: [packageEntry('typescript-language-server', 'lib/cli.mjs'), '--stdio'],
    languageIds: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'],
    rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
  },
  {
    id: 'pyright',
    command: process.execPath,
    args: [packageEntry('pyright', 'langserver.index.js'), '--stdio'],
    languageIds: ['python'],
    rootMarkers: ['pyrightconfig.json', 'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt'],
  },
];
