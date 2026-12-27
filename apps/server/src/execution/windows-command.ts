import { readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { programFiles, systemDirectory } from './host-process.ts';

const gitBin = join(programFiles, 'Git', 'usr', 'bin');
const supervisor = fileURLToPath(new URL('./windows_job.py', import.meta.url));
// Host-only choices captured before loading workspace configuration. A py.exe
// launcher would become an extra parent outside the job and break cancellation.
const configuredPython = process.env.HELMHARNESS_SHELL_PYTHON;
const localAppData = process.env.LOCALAPPDATA;

function directInterpreters(): string[] {
  if (configuredPython !== undefined) return [configuredPython];
  const candidates: string[] = [];
  for (const root of [programFiles, ...(localAppData ? [join(localAppData, 'Programs')] : [])]) {
    const home = join(root, 'Python');
    try {
      const versions = readdirSync(home).filter(name => /^Python3(?:1\d|[89])$/u.test(name));
      versions.sort((a, b) => Number(b.slice(6)) - Number(a.slice(6)));
      for (const version of versions) candidates.push(join(home, version, 'python.exe'));
    } catch { /* A machine-wide installation may not exist. */ }
    candidates.push(join(home, 'python.exe'));
  }
  return candidates;
}

function trustedExecutable(path: string, workspace: string): string | undefined {
  if (!/^[a-z]:[\\/].*\.exe$/iu.test(path) || /[\\/]Microsoft[\\/]WindowsApps[\\/]/iu.test(path)) return;
  try {
    const file = realpathSync(path);
    for (const root of [realpathSync(workspace), realpathSync(process.cwd())]) {
      const fromRoot = relative(root, file);
      if (!(isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep))) return;
    }
    if (statSync(file).isFile()) return file;
  } catch { /* Try the next installation. */ }
}

function trustedPython(workspace: string): string | undefined {
  for (const candidate of directInterpreters()) {
    const python = trustedExecutable(candidate, workspace);
    if (python && /[\\/]python\.exe$/iu.test(python)) return python;
  }
}

/** Only called after admission. Neither a Job Object nor Git sh provides an OS sandbox. */
export function windowsCommand(
  cwd: string, shellPath: string, command: string, environment: NodeJS.ProcessEnv, workspace = cwd,
): { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv } {
  const shell = trustedExecutable(shellPath === '/bin/sh' ? join(gitBin, 'sh.exe') : shellPath, workspace);
  if (!shell) throw new Error('Windows commands require Git for Windows or a trusted absolute shell path.');
  const python = trustedPython(workspace);
  if (!python) {
    throw new Error('Windows commands require a trusted CPython 3 interpreter. Set HELMHARNESS_SHELL_PYTHON to python.exe.');
  }
  const env = { ...environment };
  // sh.exe does not add its bundled POSIX programs to PATH automatically.
  if (shellPath === '/bin/sh') env.PATH = [gitBin, env.PATH || systemDirectory].join(';');
  env.SystemRoot ??= dirname(systemDirectory);
  env.LANG ??= 'C.UTF-8';
  return { file: python, args: ['-I', '-S', '-B', supervisor, cwd, shell, command], cwd: systemDirectory, env };
}
