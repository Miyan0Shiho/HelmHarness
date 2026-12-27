import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { programFiles, stopWindowsProcessTree, systemDirectory } from '../execution/host-process.ts';
import { executionEnvironment } from '../execution/policy.ts';
import { FileProcessingError } from './types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = join(HERE, 'doc_worker.py');
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
// Snapshot host choices at import, before the CLI loads project settings.
const configuredPython = process.env.HELMHARNESS_PYTHON;
const localAppData = process.env.LOCALAPPDATA;

export interface WorkerCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly disableDeps?: readonly string[];
  readonly workspace?: string;
}

function outsideWorkspace(path: string, roots: readonly string[]): boolean {
  return roots.every(root => {
    const rel = relative(root, path);
    return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
  });
}

function workerRoots(workspace?: string): string[] {
  return [process.cwd(), resolve(HERE, '../../../..'), ...(workspace ? [realpathSync(workspace)] : [])];
}

/** Never launch a Windows Store alias, a relative executable or a Python
 * found by searching the workspace. The host can pin a separate interpreter. */
export function documentPythonCommand(workspace?: string): { file: string; args: string[] } {
  if (process.platform !== 'win32' && configuredPython === undefined) return { file: 'python3', args: [] };
  const roots = workerRoots(workspace);
  const candidates = configuredPython !== undefined ? [configuredPython] : [
    join(systemDirectory, '..', 'py.exe'),
    ...(localAppData ? [join(localAppData, 'Programs', 'Python', 'Launcher', 'py.exe')] : []),
    join(programFiles, 'Python', 'python.exe'),
  ];
  for (const candidate of candidates) {
    if (!isAbsolute(candidate) || !outsideWorkspace(resolve(candidate), roots)) continue;
    if (process.platform === 'win32' && (!/^[a-z]:[\\/].*\.exe$/iu.test(candidate)
      || /[\\/]Microsoft[\\/]WindowsApps[\\/]/iu.test(candidate))) continue;
    try {
      const file = realpathSync(candidate);
      if (!outsideWorkspace(file, roots) || !statSync(file).isFile()) continue;
      const args = /[\\/]py\.exe$/iu.test(file) ? ['-3'] : [];
      if (process.platform === 'win32') args.push('-I', '-X', 'utf8');
      return { file: process.platform === 'win32' ? file : candidate, args };
    } catch { /* absent installation or an unavailable Store alias */ }
  }
  throw new FileProcessingError('MISSING_DEPENDENCY',
    'Python 3 is required. Set HELMHARNESS_PYTHON to a trusted absolute interpreter path outside the workspace.', 501);
}

export async function runDocWorker<T = Record<string, unknown>>(
  request: Record<string, unknown>,
  options: WorkerCallOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 90_000;
  if (options.signal?.aborted) {
    throw new FileProcessingError('CANCELLED', 'Document operation was cancelled before start.', 499);
  }
  // Serialize before launching so an invalid request never leaves a child
  // waiting on stdin until the timeout.
  const payload = JSON.stringify(request);

  return new Promise<T>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = executionEnvironment(process.env, false);
    if (options.disableDeps && options.disableDeps.length > 0) {
      env['HELMHARNESS_DISABLE_DEPS'] = options.disableDeps.join(',');
    }

    const python = documentPythonCommand(options.workspace);
    if (process.platform === 'win32') {
      const roots = workerRoots(options.workspace);
      env.PATH = (env.PATH ?? '').split(';').filter(entry => {
        if (!/^[a-z]:[\\/]/iu.test(entry) || !outsideWorkspace(entry, roots)) return false;
        try { return outsideWorkspace(realpathSync(entry), roots); } catch { return false; }
      }).join(';');
      env.ProgramFiles = programFiles;
    }
    const child = spawn(python.file, [...python.args, WORKER_SCRIPT], {
      env,
      ...(process.platform === 'win32' ? { cwd: systemDirectory } : {}),
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const killGroup = (): void => {
      if (process.platform === 'win32') return stopWindowsProcessTree(child);
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ }
      }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };

    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;

    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const onAbort = (): void => {
      killGroup();
      done(() => reject(new FileProcessingError('CANCELLED', 'Document operation was cancelled.', 499)));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      killGroup();
      done(() => reject(new FileProcessingError('WORKER_TIMEOUT', `Document operation timed out after ${String(timeoutMs)}ms.`, 504)));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (chunk.byteLength > MAX_STDOUT_BYTES - stdoutBytes) {
        killGroup();
        done(() => reject(new FileProcessingError('FILE_TOO_LARGE',
          'Document result exceeds 8 MiB. Request a smaller range.', 413)));
        return;
      }
      stdoutBytes += chunk.byteLength;
      stdout.push(chunk);
    });

    // Native errors can include private paths or document contents.
    child.stderr.resume();

    child.on('error', err => {
      done(() => reject(new FileProcessingError('MISSING_DEPENDENCY', `Failed to launch Python 3 document worker: ${err.message}`, 500)));
    });

    child.on('close', code => {
      done(() => {
        const trimmed = Buffer.concat(stdout).toString('utf8').trim();
        if (code !== 0 || trimmed === '') {
          reject(new FileProcessingError(
            'WORKER_FAILED',
            `Document worker exited (${String(code)}) without a successful response.`,
            500,
          ));
          return;
        }
        let parsed: { ok?: boolean; data?: T; code?: string; message?: string; detail?: Record<string, unknown> };
        try {
          parsed = JSON.parse(trimmed) as typeof parsed;
          if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') throw new Error();
        } catch {
          reject(new FileProcessingError('WORKER_FAILED', 'Document worker returned malformed JSON.', 500));
          return;
        }
        if (parsed.ok !== true) {
          const errCode = parsed.code ?? 'WORKER_FAILED';
          const status = errCode === 'FILE_NOT_FOUND' ? 404
            : errCode === 'INVALID_INPUT' ? 400
            : errCode === 'FILE_TOO_LARGE' ? 413
            : errCode === 'PATH_FORBIDDEN' ? 403
            : errCode === 'MISSING_DEPENDENCY' ? 501
            : errCode === 'FILE_CORRUPTED' || errCode === 'UNSUPPORTED_FORMAT' || errCode === 'EDIT_TARGET_NOT_FOUND' ? 422
            : 500;
          reject(new FileProcessingError(errCode, parsed.message ?? 'Document operation failed.', status, parsed.detail ?? null));
          return;
        }
        resolve(parsed.data as T);
      });
    });

    // A failed launch or cancellation can close the read end during a write.
    child.stdin.on('error', () => { /* process error/close determines the result */ });
    child.stdin.end(payload);
  });
}
