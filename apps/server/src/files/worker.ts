import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executionEnvironment } from '../execution/policy.ts';
import { FileProcessingError } from './types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = join(HERE, 'doc_worker.py');
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;

export interface WorkerCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly disableDeps?: readonly string[];
}

export async function runDocWorker<T = Record<string, unknown>>(
  request: Record<string, unknown>,
  options: WorkerCallOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 90_000;
  if (options.signal?.aborted) {
    throw new FileProcessingError('CANCELLED', 'Document operation was cancelled before start.', 499);
  }

  return new Promise<T>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = executionEnvironment(process.env, false);
    if (options.disableDeps && options.disableDeps.length > 0) {
      env['HELMHARNESS_DISABLE_DEPS'] = options.disableDeps.join(',');
    }

    const child = spawn('python3', [WORKER_SCRIPT], {
      env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const killGroup = (): void => {
      if (child.pid !== undefined && process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ }
      }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };

    let stdout = '';
    let stderr = '';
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
      if (stdoutBytes >= MAX_STDOUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_STDOUT_BYTES - stdoutBytes);
      stdoutBytes += slice.byteLength;
      stdout += slice.toString('utf8');
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 16_384) stderr += chunk.toString('utf8');
    });

    child.on('error', err => {
      done(() => reject(new FileProcessingError('MISSING_DEPENDENCY', `Failed to launch python3 document worker: ${err.message}`, 500)));
    });

    child.on('close', code => {
      done(() => {
        const trimmed = stdout.trim();
        if (trimmed === '') {
          reject(new FileProcessingError(
            'WORKER_FAILED',
            `Document worker exited (${String(code)}) with empty output: ${stderr.slice(0, 400)}`,
            500,
          ));
          return;
        }
        let parsed: { ok?: boolean; data?: T; code?: string; message?: string; detail?: Record<string, unknown> };
        try {
          parsed = JSON.parse(trimmed) as typeof parsed;
        } catch {
          reject(new FileProcessingError('WORKER_FAILED', `Document worker returned malformed JSON: ${trimmed.slice(0, 200)}`, 500));
          return;
        }
        if (parsed.ok !== true) {
          const errCode = parsed.code ?? 'WORKER_FAILED';
          const status = errCode === 'FILE_NOT_FOUND' ? 404
            : errCode === 'MISSING_DEPENDENCY' ? 501
            : errCode === 'FILE_CORRUPTED' || errCode === 'UNSUPPORTED_FORMAT' || errCode === 'EDIT_TARGET_NOT_FOUND' ? 422
            : 500;
          reject(new FileProcessingError(errCode, parsed.message ?? 'Document operation failed.', status, parsed.detail ?? null));
          return;
        }
        resolve(parsed.data as T);
      });
    });

    try {
      child.stdin.write(JSON.stringify(request));
      child.stdin.end();
    } catch { /* child exited early */ }
  });
}
