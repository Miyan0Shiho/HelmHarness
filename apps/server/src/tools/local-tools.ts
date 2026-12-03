import { randomUUID } from 'node:crypto';
import { constants, closeSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import type {
  JsonObject,
  JsonValue,
  PreparedToolCall,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
  ToolRegistry,
  ToolResult,
} from '@helmharness/runtime';
import { ToolInputError } from '@helmharness/runtime';
import { PathGuard } from './path-guard.ts';

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_READ_CHARS = 200_000;
const MAX_LIST_ENTRIES = 2000;
const MAX_LIST_CHARS = 200_000;
const MAX_WRITE_BYTES = 2_000_000;

const ListInput = z.object({
  path: z.string().min(1).max(4096).default('.'),
}).strict();
const ReadInput = z.object({
  path: z.string().min(1).max(4096),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(2000).default(2000),
}).strict();
const WriteInput = z.object({
  path: z.string().min(1).max(4096),
  content: z.string().max(MAX_WRITE_BYTES).refine(
    value => Buffer.byteLength(value, 'utf8') <= MAX_WRITE_BYTES,
    'content exceeds the byte limit.',
  ),
}).strict();
const ShellInput = z.object({
  command: z.string().min(1).max(20_000),
  cwd: z.string().min(1).max(4096).optional(),
  timeoutMs: z.number().int().min(100).max(300_000).optional(),
}).strict();

const LIST_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'Directory relative to the workspace (default ".").' },
  },
  required: [],
};
const READ_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'File relative to the workspace.' },
    offset: { type: 'integer', minimum: 0, description: '0-based first line (default 0).' },
    limit: { type: 'integer', minimum: 1, maximum: 2000, description: 'Maximum lines (default 2000).' },
  },
  required: ['path'],
};
const WRITE_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'File relative to the workspace.' },
    content: { type: 'string', description: 'Complete UTF-8 file content.' },
  },
  required: ['path', 'content'],
};
const SHELL_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    command: { type: 'string', description: 'Command passed to the local shell.' },
    cwd: { type: 'string', description: 'Working directory inside the workspace.' },
    timeoutMs: { type: 'integer', minimum: 100, maximum: 300000, description: 'Execution timeout.' },
  },
  required: ['command'],
};

const DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'list',
    description: 'List files and directories inside the session workspace. Paths are relative to the workspace root.',
    inputSchema: LIST_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file inside the session workspace. offset is a 0-based line number.',
    inputSchema: READ_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'write_file',
    description: 'Write a UTF-8 file inside the session workspace using an atomic rename. Requires user approval.',
    inputSchema: WRITE_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'shell',
    description: 'Run a local shell command in the session workspace. Requires user approval; this is not an OS sandbox.',
    inputSchema: SHELL_SCHEMA,
    requiresApproval: true,
  },
];

type PreparedState =
  | { readonly tool: 'list'; readonly source: string; readonly canonical: string }
  | { readonly tool: 'read_file'; readonly source: string; readonly canonical: string; readonly offset: number; readonly limit: number }
  | { readonly tool: 'write_file'; readonly source: string; readonly canonical: string; readonly content: string }
  | { readonly tool: 'shell'; readonly sourceCwd: string | null; readonly cwd: string; readonly command: string; readonly timeoutMs: number };

const PROVIDER_KEY_NAMES = new Set([
  'HELMHARNESS_API_KEY',
  'OPENAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'MOONSHOT_API_KEY',
  'XAI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
]);

function stripProviderKeys(environment: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(environment)) {
    if (PROVIDER_KEY_NAMES.has(key) || /_API_KEY$/i.test(key) || /_AUTH_TOKEN$/i.test(key)) {
      delete environment[key];
    }
  }
}

function parseToolInput<T>(schema: z.ZodType<T>, tool: string, input: JsonValue): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue =>
      issue.path.length === 0 ? issue.message : issue.path.join('.') + ': ' + issue.message,
    );
    throw new ToolInputError(tool + ' input does not match its schema.', issues);
  }
  return parsed.data;
}

function errorResult(message: string): ToolResult {
  return { content: message, isError: true };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errnoCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : null;
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  return buffer.subarray(0, maxBytes).toString('utf8') + '\n... (output truncated at ' + maxBytes + ' bytes)';
}

function formatShellOutput(stdout: string, stderr: string, maxBytes: number): string {
  const parts: string[] = [];
  if (stdout.length > 0) parts.push('--- stdout ---\n' + stdout);
  if (stderr.length > 0) parts.push('--- stderr ---\n' + stderr);
  if (parts.length === 0) return '\n(no output)';
  return truncateUtf8('\n' + parts.join('\n'), maxBytes);
}

export interface CreateLocalToolsOptions {
  readonly workspace: string;
  /** Service data directories, credential files and other paths the file tools must never touch. */
  readonly protectedPaths?: readonly string[];
  readonly environment?: NodeJS.ProcessEnv;
  readonly shellPath?: string;
  readonly defaultTimeoutMs?: number;
  readonly maxTimeoutMs?: number;
  readonly maxOutputBytes?: number;
}

/**
 * Four workspace-bound tools for one Runtime session:
 * list, read_file, write_file and shell.
 *
 * prepare() validates JSON and resolves paths without side effects; execute()
 * resolves again so a symlink or renamed ancestor created after approval is
 * rejected. The shell is a user-approved local command, not an OS sandbox.
 */
export class LocalToolRegistry implements ToolRegistry {
  readonly #guard: PathGuard;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #shellPath: string;
  readonly #defaultTimeoutMs: number;
  readonly #maxTimeoutMs: number;
  readonly #maxOutputBytes: number;
  readonly #prepared = new Map<string, PreparedState>();

  constructor(options: CreateLocalToolsOptions) {
    const defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    const maxTimeoutMs = options.maxTimeoutMs ?? 300_000;
    const maxOutputBytes = options.maxOutputBytes ?? 1_048_576;
    if (!Number.isInteger(defaultTimeoutMs) || defaultTimeoutMs < 100 || defaultTimeoutMs > maxTimeoutMs) {
      throw new ToolInputError('defaultTimeoutMs must be an integer between 100 and maxTimeoutMs.', ['defaultTimeoutMs']);
    }
    if (!Number.isInteger(maxTimeoutMs) || maxTimeoutMs < 100 || maxTimeoutMs > 300_000) {
      throw new ToolInputError('maxTimeoutMs must be an integer between 100 and 300000.', ['maxTimeoutMs']);
    }
    if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1024) {
      throw new ToolInputError('maxOutputBytes must be an integer of at least 1024.', ['maxOutputBytes']);
    }
    this.#guard = new PathGuard(options.workspace, options.protectedPaths ?? []);
    this.#environment = options.environment ?? process.env;
    this.#shellPath = options.shellPath ?? '/bin/sh';
    this.#defaultTimeoutMs = defaultTimeoutMs;
    this.#maxTimeoutMs = maxTimeoutMs;
    this.#maxOutputBytes = maxOutputBytes;
  }

  get workspace(): string {
    return this.#guard.workspace;
  }

  list(): readonly ToolDefinition[] {
    return DEFINITIONS;
  }

  async prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
    switch (call.name) {
      case 'list': {
        const parsed = parseToolInput(ListInput, 'list', input);
        const canonical = this.#guard.resolve(parsed.path);
        this.#prepared.set(call.id, { tool: 'list', source: parsed.path, canonical });
        return { call, input: { path: parsed.path } };
      }
      case 'read_file': {
        const parsed = parseToolInput(ReadInput, 'read_file', input);
        const canonical = this.#guard.resolve(parsed.path);
        this.#prepared.set(call.id, {
          tool: 'read_file', source: parsed.path, canonical, offset: parsed.offset, limit: parsed.limit,
        });
        return { call, input: { path: parsed.path, offset: parsed.offset, limit: parsed.limit } };
      }
      case 'write_file': {
        const parsed = parseToolInput(WriteInput, 'write_file', input);
        const canonical = this.#guard.resolve(parsed.path);
        this.#prepared.set(call.id, {
          tool: 'write_file', source: parsed.path, canonical, content: parsed.content,
        });
        return { call, input: { path: parsed.path, content: parsed.content } };
      }
      case 'shell': {
        const parsed = parseToolInput(ShellInput, 'shell', input);
        const cwd = parsed.cwd === undefined ? this.#guard.workspace : this.#guard.resolve(parsed.cwd);
        let info;
        try {
          info = statSync(cwd);
        } catch (error) {
          throw new ToolInputError('Working directory cannot be inspected: ' + errorMessage(error), ['cwd']);
        }
        if (!info.isDirectory()) throw new ToolInputError('Working directory must be a directory.', ['cwd']);
        const timeoutMs = parsed.timeoutMs ?? this.#defaultTimeoutMs;
        if (timeoutMs > this.#maxTimeoutMs) {
          throw new ToolInputError('timeoutMs exceeds the configured maximum.', ['timeoutMs']);
        }
        const preparedInput: JsonObject = { command: parsed.command };
        if (parsed.cwd !== undefined) preparedInput.cwd = parsed.cwd;
        if (parsed.timeoutMs !== undefined) preparedInput.timeoutMs = parsed.timeoutMs;
        this.#prepared.set(call.id, {
          tool: 'shell', sourceCwd: parsed.cwd ?? null, cwd, command: parsed.command, timeoutMs,
        });
        return { call, input: preparedInput };
      }
      default:
        throw new ToolInputError('Unknown tool: ' + call.name + '.', ['name']);
    }
  }

  async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    const state = this.#prepared.get(context.toolCallId);
    if (state === undefined) {
      throw new ToolInputError('Tool call was not prepared by this registry.', []);
    }
    if (prepared.call.id !== context.toolCallId || prepared.call.name !== state.tool) {
      throw new ToolInputError('Prepared tool call does not match its execution context.', []);
    }
    try {
      this.#assertPreparedInput(state, prepared.input);
      const canonical = this.#recheck(state);
      switch (state.tool) {
        case 'list':
          return this.#list(canonical);
        case 'read_file':
          return this.#read(canonical, state.offset, state.limit);
        case 'write_file':
          return this.#write(canonical, state.content);
        case 'shell':
          return await this.#shell(state, canonical, context.signal);
      }
    } finally {
      this.#prepared.delete(context.toolCallId);
    }
  }

  #assertPreparedInput(state: PreparedState, input: JsonValue): void {
    switch (state.tool) {
      case 'list': {
        const parsed = parseToolInput(ListInput, 'list', input);
        if (parsed.path !== state.source) throw new ToolInputError('Prepared input changed after schema validation.', ['path']);
        return;
      }
      case 'read_file': {
        const parsed = parseToolInput(ReadInput, 'read_file', input);
        if (parsed.path !== state.source || parsed.offset !== state.offset || parsed.limit !== state.limit) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['path']);
        }
        return;
      }
      case 'write_file': {
        const parsed = parseToolInput(WriteInput, 'write_file', input);
        if (parsed.path !== state.source || parsed.content !== state.content) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['path']);
        }
        return;
      }
      case 'shell': {
        const parsed = parseToolInput(ShellInput, 'shell', input);
        const timeoutMs = parsed.timeoutMs ?? this.#defaultTimeoutMs;
        if (parsed.command !== state.command || (parsed.cwd ?? null) !== state.sourceCwd || timeoutMs !== state.timeoutMs) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['command']);
        }
        return;
      }
    }
  }

  #recheck(state: PreparedState): string {
    if (state.tool === 'shell') {
      const expected = state.sourceCwd === null ? this.#guard.workspace : this.#guard.resolve(state.sourceCwd);
      if (expected !== state.cwd) {
        throw new ToolInputError('Working directory changed between preparation and execution.', ['cwd']);
      }
      let info;
      try {
        info = statSync(expected);
      } catch {
        throw new ToolInputError('Working directory no longer exists.', ['cwd']);
      }
      if (!info.isDirectory()) throw new ToolInputError('Working directory is no longer a directory.', ['cwd']);
      return expected;
    }
    const canonical = this.#guard.resolve(state.source);
    if (canonical !== state.canonical) {
      throw new ToolInputError('Path changed between preparation and execution.', ['path']);
    }
    return canonical;
  }

  #list(canonical: string): ToolResult {
    let info;
    try {
      info = statSync(canonical);
    } catch (error) {
      return errorResult('Cannot list ' + this.#guard.relativePath(canonical) + ': ' + errorMessage(error));
    }
    if (!info.isDirectory()) {
      return errorResult('Not a directory: ' + this.#guard.relativePath(canonical));
    }
    let entries;
    try {
      entries = readdirSync(canonical, { withFileTypes: true });
    } catch (error) {
      return errorResult('Cannot list ' + this.#guard.relativePath(canonical) + ': ' + errorMessage(error));
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    const lines: string[] = [this.#guard.relativePath(canonical) + '/'];
    let characters = lines[0]?.length ?? 0;
    let omitted = 0;
    for (const entry of entries) {
      if (lines.length > MAX_LIST_ENTRIES || characters > MAX_LIST_CHARS) {
        omitted += 1;
        continue;
      }
      const child = join(canonical, entry.name);
      if (this.#guard.isProtected(child)) continue;
      if (entry.isSymbolicLink()) {
        try {
          const target = this.#guard.canonicalizeExisting(child);
          if (this.#guard.isProtected(target)) continue;
        } catch {
          // A dangling or outside-workspace link is listed by name only.
        }
      }
      let kind = '?';
      if (entry.isDirectory()) kind = 'd';
      else if (entry.isFile()) kind = 'f';
      else if (entry.isSymbolicLink()) kind = 'l';
      const line = kind + '  ' + entry.name + (entry.isDirectory() ? '/' : '');
      lines.push(line);
      characters += line.length + 1;
    }
    if (omitted > 0) lines.push('... ' + omitted + ' more entries omitted');
    return { content: lines.join('\n'), isError: false };
  }

  #read(canonical: string, offset: number, limit: number): ToolResult {
    let buffer: Buffer;
    let descriptor: number | null = null;
    try {
      descriptor = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = fstatSync(descriptor);
      if (!info.isFile()) {
        return errorResult('Not a regular file: ' + this.#guard.relativePath(canonical));
      }
      if (info.size > MAX_READ_BYTES) {
        return errorResult('File is larger than ' + MAX_READ_BYTES + ' bytes; use shell for large files.');
      }
      buffer = readFileSync(descriptor);
    } catch (error) {
      return errorResult('Cannot read ' + this.#guard.relativePath(canonical) + ': ' + errorMessage(error));
    } finally {
      if (descriptor !== null) {
        try {
          closeSync(descriptor);
        } catch {
          // Preserve the read result or error.
        }
      }
    }
    if (buffer.includes(0)) {
      return errorResult('File appears to be binary (contains NUL bytes).');
    }
    const text = buffer.toString('utf8');
    const lines = text.split('\n');
    if (offset >= lines.length) {
      return {
        content: this.#guard.relativePath(canonical) + ': offset ' + offset + ' is past the end (' + lines.length + ' lines).',
        isError: false,
      };
    }
    const selected = lines.slice(offset, offset + limit);
    let body = selected.join('\n');
    if (body.length > MAX_READ_CHARS) {
      body = body.slice(0, MAX_READ_CHARS) + '\n... (output truncated)';
    }
    const header = this.#guard.relativePath(canonical) + ' — lines ' + (offset + 1) + '-' + (offset + selected.length) + ' of ' + lines.length;
    return { content: header + '\n' + body, isError: false };
  }

  #write(canonical: string, content: string): ToolResult {
    const directory = dirname(canonical);
    try {
      mkdirSync(directory, { recursive: true });
    } catch (error) {
      return errorResult('Cannot create ' + this.#guard.relativePath(directory) + ': ' + errorMessage(error));
    }
    let canonicalDirectory: string;
    try {
      canonicalDirectory = this.#guard.canonicalizeExisting(directory);
    } catch (error) {
      return errorResult('Cannot write through ' + this.#guard.relativePath(directory) + ': ' + errorMessage(error));
    }
    if (canonicalDirectory !== directory) {
      return errorResult('Path changed between preparation and execution.');
    }
    try {
      const existing = lstatSync(canonical);
      if (existing.isDirectory()) {
        return errorResult('Cannot write ' + this.#guard.relativePath(canonical) + ': target is a directory.');
      }
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') {
        return errorResult('Cannot inspect ' + this.#guard.relativePath(canonical) + ': ' + errorMessage(error));
      }
    }
    const temporary = join(directory, '.' + basename(canonical) + '.' + randomUUID().slice(0, 8) + '.tmp');
    let descriptor: number | null = null;
    try {
      descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      writeSync(descriptor, content);
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = null;
      renameSync(temporary, canonical);
    } catch (error) {
      if (descriptor !== null) {
        try {
          closeSync(descriptor);
        } catch {
          // Preserve the write error.
        }
      }
      try {
        unlinkSync(temporary);
      } catch {
        // The temp file may never have been created.
      }
      return errorResult('Cannot write ' + this.#guard.relativePath(canonical) + ': ' + errorMessage(error));
    }
    return {
      content: 'Wrote ' + Buffer.byteLength(content) + ' bytes to ' + this.#guard.relativePath(canonical),
      isError: false,
    };
  }

  async #shell(
    state: Extract<PreparedState, { tool: 'shell' }>,
    cwd: string,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    if (signal.aborted) return errorResult('Command was cancelled before it started.');
    const environment: NodeJS.ProcessEnv = { ...this.#environment };
    stripProviderKeys(environment);
    let child;
    try {
      child = spawn(this.#shellPath, ['-c', state.command], {
        cwd,
        env: environment,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      return errorResult('Failed to start command: ' + errorMessage(error));
    }
    const maxBytes = this.#maxOutputBytes;
    return await new Promise<ToolResult>(resolve => {
      let settled = false;
      let stopReason: 'cancelled' | 'timeout' | 'output_limit' | null = null;
      let stdout = '';
      let stderr = '';
      let totalBytes = 0;
      let timeoutTimer: NodeJS.Timeout | null = null;
      let killTimer: NodeJS.Timeout | null = null;
      const cleanup = () => {
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        if (killTimer !== null) clearTimeout(killTimer);
        signal.removeEventListener('abort', onAbort);
      };
      const settle = (result: ToolResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const killGroup = (signalName: NodeJS.Signals) => {
        const pid = child.pid;
        if (pid === undefined) return;
        try {
          process.kill(-pid, signalName);
        } catch {
          try {
            child.kill(signalName);
          } catch {
            // The process group is already gone.
          }
        }
      };
      const terminate = (reason: 'cancelled' | 'timeout' | 'output_limit') => {
        if (settled) return;
        if (stopReason === null) stopReason = reason;
        killGroup('SIGTERM');
        if (killTimer === null) {
          killTimer = setTimeout(() => killGroup('SIGKILL'), 1000);
          killTimer.unref();
        }
      };
      const onAbort = () => terminate('cancelled');
      signal.addEventListener('abort', onAbort, { once: true });
      timeoutTimer = setTimeout(() => terminate('timeout'), state.timeoutMs);
      timeoutTimer.unref();
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      const collect = (chunk: string, channel: 'stdout' | 'stderr') => {
        if (settled || stopReason !== null) return;
        totalBytes += Buffer.byteLength(chunk);
        if (channel === 'stdout') stdout += chunk;
        else stderr += chunk;
        if (totalBytes > maxBytes) terminate('output_limit');
      };
      child.stdout?.on('data', (chunk: string) => collect(chunk, 'stdout'));
      child.stderr?.on('data', (chunk: string) => collect(chunk, 'stderr'));
      child.on('error', error => settle(errorResult('Failed to run command: ' + errorMessage(error))));
      child.on('close', (code, signalName) => {
        if (stopReason !== null) {
          let message = 'Command cancelled.';
          if (stopReason === 'timeout') message = 'Command timed out after ' + state.timeoutMs + ' ms.';
          if (stopReason === 'output_limit') {
            message = 'Command stopped after exceeding the ' + maxBytes + '-byte output limit.';
          }
          settle({ content: message + formatShellOutput(stdout, stderr, maxBytes), isError: true });
          return;
        }
        const output = formatShellOutput(stdout, stderr, maxBytes);
        if (code === 0) {
          settle({ content: 'exit code: 0' + output, isError: false });
        } else {
          const suffix = signalName === null ? '' : ' (signal ' + signalName + ')';
          settle({ content: 'exit code: ' + String(code) + suffix + output, isError: true });
        }
      });
    });
  }
}

export function createLocalTools(options: CreateLocalToolsOptions): LocalToolRegistry {
  return new LocalToolRegistry(options);
}
