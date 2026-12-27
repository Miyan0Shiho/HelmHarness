import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { z } from 'zod';

export class WorkflowError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = 'WorkflowError'; this.code = code; }
}

export interface GitOptions {
  readonly cwd: string; readonly signal?: AbortSignal; readonly maxBytes?: number;
  readonly acceptedExitCodes?: readonly number[];
}

/** Built-in argv commands only; external diff, text conversion, hooks and fsmonitor stay disabled. */
export async function git(args: readonly string[], options: GitOptions): Promise<string> {
  const command = args[0];
  const usesWorkingCopy = command === 'status' || command === 'diff' ||
    (command === 'worktree' && (args[1] === 'add' || args[1] === 'remove'));
  if (!usesWorkingCopy) return invokeGit(args, options);
  // Status, diff and removal can ask Git to apply a clean filter just as
  // checkout can apply a smudge filter. Keep all these operations local.
  const keys = await invokeGit(['config', '--includes', '--null', '--name-only', '--get-regexp',
    '^filter\\..*\\.(clean|smudge|process|required)$'], { ...options, acceptedExitCodes: [1] });
  const filters = new Set(keys.split('\0').filter(Boolean).map(key => key.replace(/\.[^.]+$/u, '')));
  const suppressed = [...filters].flatMap(key => [
    '-c', key + '.clean=', '-c', key + '.smudge=', '-c', key + '.process=', '-c', key + '.required=false',
  ]);
  return invokeGit([...suppressed, ...args], options);
}

function invokeGit(args: readonly string[], options: GitOptions): Promise<string> {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) if (key.startsWith('GIT_')) delete environment[key];
  Object.assign(environment, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_NO_LAZY_FETCH: '1' });
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', ...args], {
      cwd: options.cwd, env: environment, encoding: 'utf8', maxBuffer: options.maxBytes ?? 4 * 1024 * 1024,
      timeout: 30_000, ...(options.signal === undefined ? {} : { signal: options.signal }),
    }, (error, stdout, stderr) => {
      if (error !== null && !(typeof error.code === 'number' && options.acceptedExitCodes?.includes(error.code))) {
        reject(new WorkflowError('GIT_FAILED', stderr.trim().slice(0, 2000) || error.message));
      }
      else resolve(stdout);
    });
  });
}

export async function repositoryRoot(cwd: string, signal?: AbortSignal): Promise<string> {
  try { return await realpath((await git(['rev-parse', '--show-toplevel'], { cwd, ...(signal === undefined ? {} : { signal }) })).trim()); }
  catch (error) { if (signal?.aborted) throw error; throw new WorkflowError('NOT_GIT_REPOSITORY', 'This workspace is not a Git working tree.'); }
}

export async function resolveCommit(cwd: string, reference: string, signal?: AbortSignal): Promise<string> {
  const ref = z.string().min(1).max(256).refine(value => !value.startsWith('-') && !/[\u0000-\u0020\u007f]/u.test(value)).parse(reference);
  const commit = (await git(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], { cwd, ...(signal === undefined ? {} : { signal }) })).trim();
  if (!/^[a-f0-9]{40,64}$/u.test(commit)) throw new WorkflowError('GIT_INVALID_REFERENCE', 'Git did not return a commit identity.');
  return commit;
}
