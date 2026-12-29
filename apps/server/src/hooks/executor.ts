import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import type { JsonObject } from '@helmharness/runtime';
import { executionEnvironment } from '../execution/policy.ts';
import { windowsCommand } from '../execution/windows-command.ts';
import type { HookOutcome, HookRule } from './types.ts';

const MAX_OUTPUT_BYTES = 128 * 1024;
const PREVIEW_CHARS = 400;

const HookJsonOutputSchema = z.object({
  decision: z.enum(['allow', 'block']).optional(),
  permissionDecision: z.enum(['allow', 'deny', 'ask']).optional(),
  updatedInput: z.record(z.string(), z.unknown()).optional(),
  reason: z.string().max(4000).optional(),
  additionalContext: z.string().max(8192).optional(),
  feedback: z.string().max(4000).optional(),
}).passthrough();

export interface HookCommandResult {
  readonly outcome: HookOutcome;
  readonly blocked: boolean;
  readonly permissionDecision: 'allow' | 'deny' | 'ask' | null;
  readonly updatedInput: JsonObject | null;
  readonly reason: string | null;
  readonly additionalContext: string | null;
  readonly feedback: string | null;
  readonly stdoutPreview: string;
  readonly stderrPreview: string;
  readonly errorMessage: string | null;
  readonly errorClass?: 'spawn_missing' | 'spawn_denied' | 'process_error' | 'nonzero_exit' | 'no_exit_code' | 'timeout' | 'output_limit';
  readonly durationMs: number;
}

/** Parse hook JSON output from stdout: try full stdout first, then scan backwards for the last valid JSON object line. */
function parseHookJsonStdout(trimmedOut: string): z.infer<typeof HookJsonOutputSchema> | null {
  if (trimmedOut === '') return null;
  if (trimmedOut.startsWith('{') && trimmedOut.endsWith('}')) {
    try {
      const parsed = HookJsonOutputSchema.safeParse(JSON.parse(trimmedOut));
      if (parsed.success) return parsed.data;
    } catch { /* fall through to line scan */ }
  }
  const lines = trimmedOut.split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = HookJsonOutputSchema.safeParse(JSON.parse(line));
      if (parsed.success) return parsed.data;
    } catch { /* keep scanning */ }
  }
  return null;
}

/**
 * Match a tool name against a rule's toolMatcher:
 * - omitted or '*' matches every tool
 * - '/pattern/' matches via RegExp
 * - comma-separated list matches exact or '*' glob patterns
 */
export function matchesTool(matcher: string | undefined, toolName: string | null): boolean {
  if (matcher === undefined || matcher.trim() === '' || matcher.trim() === '*') return true;
  if (toolName === null) return false;
  const trimmed = matcher.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('/') && trimmed.endsWith('/')) {
    try {
      return new RegExp(trimmed.slice(1, -1)).test(toolName);
    } catch {
      return false;
    }
  }
  const parts = trimmed.split(',').map(p => p.trim()).filter(Boolean);
  for (const part of parts) {
    if (part === '*' || part === toolName) return true;
    if (part.includes('*')) {
      const escaped: string = part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
      if (new RegExp('^' + escaped + '$').test(toolName)) return true;
    }
  }
  return false;
}

function killProcessGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined || pid <= 0) return;
  if (process.platform === 'win32') {
    if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill('SIGKILL');
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
  }
}

export async function executeHookCommand(input: {
  readonly rule: HookRule;
  readonly cwd: string;
  readonly payload: Record<string, unknown>;
  readonly signal?: AbortSignal;
}): Promise<HookCommandResult> {
  const startedAt = Date.now();
  if (input.signal?.aborted) {
    return {
      outcome: 'cancelled',
      blocked: false,
      permissionDecision: null,
      updatedInput: null,
      reason: 'Cancelled before hook started.',
      additionalContext: null,
      feedback: null,
      stdoutPreview: '',
      stderrPreview: '',
      errorMessage: null,
      durationMs: 0,
    };
  }

  const env = executionEnvironment(process.env, true);
  let launch;
  try {
    launch = process.platform === 'win32'
      ? windowsCommand(input.cwd, '/bin/sh', input.rule.command, env)
      : { file: '/bin/sh', args: ['-c', input.rule.command], cwd: input.cwd, env };
  } catch (error) {
    return {
      outcome: 'error', blocked: false, permissionDecision: null, updatedInput: null, reason: null,
      additionalContext: null, feedback: null, stdoutPreview: '', stderrPreview: '', errorClass: 'spawn_missing',
      errorMessage: error instanceof Error ? error.message : 'Cannot prepare the hook command.',
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
  return new Promise<HookCommandResult>(resolve => {
    const child = spawn(launch.file, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutBuf = '';
    let stderrBuf = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let cancelled = false;

    const finish = (result: Omit<HookCommandResult, 'durationMs'>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      resolve({ ...result, durationMs: Math.max(0, Date.now() - startedAt) });
    };

    const onAbort = (): void => {
      cancelled = true;
      killProcessGroup(child);
      finish({
        outcome: 'cancelled',
        blocked: false,
        permissionDecision: null,
        updatedInput: null,
        reason: 'Hook cancelled by runtime signal.',
        additionalContext: null,
        feedback: null,
        stdoutPreview: stdoutBuf.slice(0, PREVIEW_CHARS),
        stderrPreview: stderrBuf.slice(0, PREVIEW_CHARS),
        errorMessage: null,
      });
    };

    input.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child);
      finish({
        outcome: 'timeout',
        blocked: false,
        permissionDecision: null,
        updatedInput: null,
        reason: `Hook timed out after ${String(input.rule.timeoutMs)}ms.`,
        additionalContext: null,
        feedback: null,
        stdoutPreview: stdoutBuf.slice(0, PREVIEW_CHARS),
        stderrPreview: stderrBuf.slice(0, PREVIEW_CHARS),
        errorClass: 'timeout',
        errorMessage: `Hook "${input.rule.id}" exceeded ${String(input.rule.timeoutMs)}ms timeout.`,
      });
    }, input.rule.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stdoutBytes);
      stdoutBytes += slice.byteLength;
      stdoutBuf += stdoutDecoder.write(slice);
      if (chunk.byteLength > slice.byteLength) {
        // Parsing a prefix can turn an earlier allow into the winning
        // decision even when the omitted final line explicitly denied it.
        const reason = 'Hook stdout exceeded ' + String(MAX_OUTPUT_BYTES) + ' bytes. Decision discarded.';
        killProcessGroup(child);
        finish({
          outcome: 'error', blocked: true, permissionDecision: null, updatedInput: null, reason,
          additionalContext: null, feedback: null, errorClass: 'output_limit', errorMessage: reason,
          stdoutPreview: stdoutBuf.slice(0, PREVIEW_CHARS), stderrPreview: stderrBuf.slice(0, PREVIEW_CHARS),
        });
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stderrBytes);
      stderrBytes += slice.byteLength;
      stderrBuf += stderrDecoder.write(slice);
    });

    child.on('error', error => {
      const code = (error as NodeJS.ErrnoException).code;
      finish({
        errorClass: code === 'ENOENT' ? 'spawn_missing' : code === 'EACCES' || code === 'EPERM' ? 'spawn_denied' : 'process_error',
        outcome: 'error',
        blocked: false,
        permissionDecision: null,
        updatedInput: null,
        reason: null,
        additionalContext: null,
        feedback: null,
        stdoutPreview: stdoutBuf.slice(0, PREVIEW_CHARS),
        stderrPreview: stderrBuf.slice(0, PREVIEW_CHARS),
        errorMessage: error.message,
      });
    });

    child.on('close', code => {
      if (settled || timedOut || cancelled) return;
      const trimmedOut = (stdoutBuf + stdoutDecoder.end()).trim();
      const trimmedErr = (stderrBuf + stderrDecoder.end()).trim();

      const parsedJson = parseHookJsonStdout(trimmedOut);
      const updatedInput = (parsedJson?.updatedInput ?? null) as JsonObject | null;
      const permissionDecision = parsedJson?.permissionDecision ?? null;

      if (code === 2 || parsedJson?.decision === 'block' || permissionDecision === 'deny') {
        const reason = parsedJson?.reason?.trim() || trimmedErr || trimmedOut || `Blocked by hook ${input.rule.id}`;
        finish({
          outcome: 'blocked',
          blocked: true,
          permissionDecision: permissionDecision ?? 'deny',
          updatedInput,
          reason,
          additionalContext: parsedJson?.additionalContext ?? null,
          feedback: parsedJson?.feedback ?? null,
          stdoutPreview: trimmedOut.slice(0, PREVIEW_CHARS),
          stderrPreview: trimmedErr.slice(0, PREVIEW_CHARS),
          errorMessage: null,
        });
        return;
      }

      if (code !== 0) {
        finish({
          outcome: 'error',
          blocked: false,
          permissionDecision: null,
          updatedInput: null,
          reason: null,
          additionalContext: null,
          feedback: null,
          stdoutPreview: trimmedOut.slice(0, PREVIEW_CHARS),
          stderrPreview: trimmedErr.slice(0, PREVIEW_CHARS),
          errorClass: code === null ? 'no_exit_code' : 'nonzero_exit',
          errorMessage: trimmedErr || `Hook exited with status ${String(code)}`,
        });
        return;
      }

      const additionalContext = parsedJson?.additionalContext ?? null;
      const feedback = parsedJson?.feedback ?? null;
      const hasModification = Boolean(
        (additionalContext && additionalContext.trim() !== '')
        || (feedback && feedback.trim() !== '')
        || updatedInput !== null
        || permissionDecision !== null,
      );
      finish({
        outcome: hasModification ? 'modified' : 'allowed',
        blocked: false,
        permissionDecision,
        updatedInput,
        reason: parsedJson?.reason ?? null,
        additionalContext,
        feedback,
        stdoutPreview: trimmedOut.slice(0, PREVIEW_CHARS),
        stderrPreview: trimmedErr.slice(0, PREVIEW_CHARS),
        errorMessage: null,
      });
    });

    child.stdin.on('error', () => {
      // Fast hooks (e.g. printf/exit) may exit before reading stdin; EPIPE is benign.
    });
    try {
      child.stdin.write(JSON.stringify(input.payload) + '\n');
      child.stdin.end();
    } catch { /* child may have exited immediately */ }
  });
}
