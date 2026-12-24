import { spawn } from 'node:child_process';
import { z } from 'zod';
import type { JsonObject } from '@helmharness/runtime';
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
  readonly errorClass?: 'spawn_missing' | 'spawn_denied' | 'process_error' | 'nonzero_exit' | 'no_exit_code' | 'timeout';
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

function scrubbedEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL/i.test(key) && key !== 'PATH') {
      delete env[key];
    }
  }
  return env;
}

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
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

  return new Promise<HookCommandResult>(resolve => {
    const child = spawn('/bin/sh', ['-c', input.rule.command], {
      cwd: input.cwd,
      env: scrubbedEnvironment(),
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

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
      killProcessGroup(child.pid);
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
      killProcessGroup(child.pid);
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
      if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stdoutBytes);
      stdoutBytes += slice.byteLength;
      stdoutBuf += slice.toString('utf8');
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stderrBytes);
      stderrBytes += slice.byteLength;
      stderrBuf += slice.toString('utf8');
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
      const trimmedOut = stdoutBuf.trim();
      const trimmedErr = stderrBuf.trim();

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
