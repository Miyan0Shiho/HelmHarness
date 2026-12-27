import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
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
import { isJsonObject, ToolInputError } from '@helmharness/runtime';
import type { FileGrantPolicy } from './file-grants.ts';
import { PathGuard } from './path-guard.ts';
import { assertGlobPattern, compileGrepPattern, globWorkspace, grepWorkspace } from './file-search.ts';
import { FileChangedError, readFileSnapshot, writeFileAtomicChecked } from './file-snapshot.ts';
import { describePatchPlan, planPatch, runGitApply, type PatchPlan } from './patch-apply.ts';
import { ProcessTaskManager, type ProcessTaskView, type TaskOutputPage } from './process-tasks.ts';
import { killExecutionGroup, launchExecution } from '../execution/launcher.ts';
import { hostGit } from '../execution/host-process.ts';
import { describeExecutionPolicy, executionEnvironment, snapshotExecutionPolicy, type ExecutionPolicy, type ExecutionPolicySnapshot } from '../execution/policy.ts';

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_READ_CHARS = 200_000;
const MAX_LIST_ENTRIES = 2000;
const MAX_LIST_CHARS = 200_000;
const MAX_WRITE_BYTES = 2_000_000;
const MAX_TASK_OUTPUT_BYTES = 1_048_576;
const MAX_TASK_INPUT_BYTES = 65_536;
const MAX_TASK_READ_BYTES = 262_144;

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

const GlobInput = z.object({
  pattern: z.string().min(1).max(4096),
  path: z.string().min(1).max(4096).default('.'),
  limit: z.number().int().min(1).max(5000).default(500),
}).strict();
const GrepInput = z.object({
  pattern: z.string().min(1).max(2000),
  path: z.string().min(1).max(4096).default('.'),
  include: z.string().min(1).max(4096).optional(),
  fixed: z.boolean().default(false),
  ignoreCase: z.boolean().default(false),
  maxMatches: z.number().int().min(1).max(1000).default(200),
}).strict();
const EditInput = z.object({
  path: z.string().min(1).max(4096),
  oldText: z.string().min(1).max(MAX_WRITE_BYTES).refine(
    value => Buffer.byteLength(value, 'utf8') <= MAX_WRITE_BYTES,
    'oldText exceeds the byte limit.',
  ),
  newText: z.string().max(MAX_WRITE_BYTES).refine(
    value => Buffer.byteLength(value, 'utf8') <= MAX_WRITE_BYTES,
    'newText exceeds the byte limit.',
  ),
}).strict();
const ApplyPatchInput = z.object({
  patch: z.string().min(1).max(MAX_WRITE_BYTES).refine(
    value => Buffer.byteLength(value, 'utf8') <= MAX_WRITE_BYTES,
    'patch exceeds the byte limit.',
  ),
}).strict();
const TaskStartInput = z.object({
  command: z.string().min(1).max(20_000),
  cwd: z.string().min(1).max(4096).optional(),
  timeoutMs: z.number().int().min(100).max(86_400_000).optional(),
  name: z.string().min(1).max(120).optional(),
  pty: z.boolean().default(false),
  cols: z.number().int().min(1).max(1000).optional(),
  rows: z.number().int().min(1).max(1000).optional(),
}).strict().refine(value => value.pty || (value.cols === undefined && value.rows === undefined), {
  message: 'cols and rows require pty: true.', path: ['pty'],
});
const TaskReadInput = z.object({
  taskId: z.string().min(1).max(200),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(MAX_TASK_READ_BYTES).default(65_536),
}).strict();
const TaskInput = z.object({
  taskId: z.string().min(1).max(200),
  text: z.string().max(MAX_TASK_INPUT_BYTES).refine(
    value => Buffer.byteLength(value, 'utf8') <= MAX_TASK_INPUT_BYTES,
    'text exceeds the byte limit.',
  ),
  eof: z.boolean().default(false),
}).strict();
const TaskWaitInput = z.object({
  taskId: z.string().min(1).max(200),
  timeoutMs: z.number().int().min(0).max(300_000).default(30_000),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(MAX_TASK_READ_BYTES).default(65_536),
}).strict();
const TaskStopInput = z.object({
  taskId: z.string().min(1).max(200),
  signal: z.enum(['SIGTERM', 'SIGINT', 'SIGKILL']).default('SIGTERM'),
}).strict();
const TaskResizeInput = z.object({
  taskId: z.string().min(1).max(200),
  cols: z.number().int().min(1).max(1000),
  rows: z.number().int().min(1).max(1000),
}).strict();
const TaskListInput = z.object({}).strict();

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

const GLOB_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    pattern: { type: 'string', description: 'Glob pattern relative to path, for example "**/*.ts".' },
    path: { type: 'string', description: 'Directory relative to the workspace (default ".").' },
    limit: { type: 'integer', minimum: 1, maximum: 5000, description: 'Maximum matches (default 500).' },
  },
  required: ['pattern'],
};
const GREP_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    pattern: { type: 'string', description: 'Regular expression, or a literal when fixed is true.' },
    path: { type: 'string', description: 'File or directory relative to the workspace (default ".").' },
    include: { type: 'string', description: 'Optional glob limiting the files searched.' },
    fixed: { type: 'boolean', description: 'Treat pattern as a literal string.' },
    ignoreCase: { type: 'boolean', description: 'Case-insensitive matching.' },
    maxMatches: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum matches (default 200).' },
  },
  required: ['pattern'],
};
const EDIT_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'File relative to the workspace.' },
    oldText: { type: 'string', description: 'Exact text that must occur exactly once.' },
    newText: { type: 'string', description: 'Replacement text.' },
  },
  required: ['path', 'oldText', 'newText'],
};
const APPLY_PATCH_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    patch: { type: 'string', description: 'Standard unified diff with a/ and b/ paths; all files apply or none do.' },
  },
  required: ['patch'],
};
const TASK_START_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    command: { type: 'string', description: 'Command passed to the local shell.' },
    cwd: { type: 'string', description: 'Working directory inside the workspace.' },
    timeoutMs: { type: 'integer', minimum: 100, maximum: 86400000, description: 'Optional task timeout.' },
    name: { type: 'string', description: 'Optional short label for the task list.' },
    pty: { type: 'boolean', description: 'Allocate a real terminal for interactive programs (default false; pipe stdin otherwise).' },
    cols: { type: 'integer', minimum: 1, maximum: 1000, description: 'PTY columns (default 80; requires pty).' },
    rows: { type: 'integer', minimum: 1, maximum: 1000, description: 'PTY rows (default 24; requires pty).' },
  },
  required: ['command'],
};
const TASK_READ_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string', description: 'Task id returned by task_start.' },
    offset: { type: 'integer', minimum: 0, description: 'Byte offset into the retained log (default 0).' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_TASK_READ_BYTES, description: 'Target output bytes; one complete UTF-8 character may use up to 3 extra bytes.' },
  },
  required: ['taskId'],
};
const TASK_INPUT_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string', description: 'Task id returned by task_start.' },
    text: { type: 'string', description: 'Bytes written to the task stdin (no newline is added).' },
    eof: { type: 'boolean', description: 'Close pipe stdin after writing; for a PTY send EOT (Ctrl-D), without closing the terminal.' },
  },
  required: ['taskId'],
};
const TASK_WAIT_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string', description: 'Task id returned by task_start.' },
    timeoutMs: { type: 'integer', minimum: 0, maximum: 300000, description: 'How long to wait (default 30000).' },
    offset: { type: 'integer', minimum: 0, description: 'Byte offset for output returned after the wait.' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_TASK_READ_BYTES, description: 'Target output bytes; one complete UTF-8 character may use up to 3 extra bytes.' },
  },
  required: ['taskId'],
};
const TASK_STOP_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string', description: 'Task id returned by task_start.' },
    signal: { type: 'string', enum: ['SIGTERM', 'SIGINT', 'SIGKILL'], description: 'Signal for the process group.' },
  },
  required: ['taskId'],
};
const TASK_LIST_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  properties: {},
  required: [],
};
const TASK_RESIZE_SCHEMA: JsonObject = {
  type: 'object', additionalProperties: false,
  properties: {
    taskId: { type: 'string', description: 'Task id returned by task_start.' },
    cols: { type: 'integer', minimum: 1, maximum: 1000 },
    rows: { type: 'integer', minimum: 1, maximum: 1000 },
  },
  required: ['taskId', 'cols', 'rows'],
};

const DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'list',
    description: 'List files and directories inside the session workspace. Paths are relative to the workspace root.',
    inputSchema: LIST_SCHEMA,
    requiresApproval: false,
    concurrency: 'read_only_parallel',
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file inside the session workspace. offset is a 0-based line number.',
    inputSchema: READ_SCHEMA,
    requiresApproval: false,
    concurrency: 'read_only_parallel',
  },
  {
    name: 'write_file',
    description: 'Write a UTF-8 file inside the session workspace using an atomic rename. Requires user approval.',
    inputSchema: WRITE_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'shell',
    description: 'Run a local shell command under the session execution policy. Requires user approval.',
    inputSchema: SHELL_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'glob',
    description: 'Find files and directories by glob pattern inside the session workspace. Skips .git, node_modules and build artifacts.',
    inputSchema: GLOB_SCHEMA,
    requiresApproval: false,
    concurrency: 'read_only_parallel',
  },
  {
    name: 'grep',
    description: 'Search file contents with a regular expression or fixed string inside the session workspace. Returns path, line number and text.',
    inputSchema: GREP_SCHEMA,
    requiresApproval: false,
    concurrency: 'read_only_parallel',
  },
  {
    name: 'edit',
    description: 'Replace one exact, unique text occurrence in a UTF-8 file using an atomic rename. Fails on no match, multiple matches or a concurrent change. Requires user approval.',
    inputSchema: EDIT_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'apply_patch',
    description: 'Validate and apply a standard unified diff to workspace files with git apply after approval. Cancellation during application may leave partial changes; inspect the reported outcome before retrying.',
    inputSchema: APPLY_PATCH_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'task_start',
    description: 'Start a persistent background shell task and return its task id. The task outlives the turn until task_stop or service close. Requires user approval.',
    inputSchema: TASK_START_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'task_read',
    description: 'Read a byte range of a background task output log without stopping it. The retained beginning remains readable; output beyond the retention cap is counted and discarded.',
    inputSchema: TASK_READ_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'task_input',
    description: 'Write to a background task pipe or PTY. eof closes a pipe or sends terminal EOT (Ctrl-D). Requires user approval.',
    inputSchema: TASK_INPUT_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'task_wait',
    description: 'Wait for a background task to reach a terminal state, or for the timeout. Returns status plus paged output.',
    inputSchema: TASK_WAIT_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'task_stop',
    description: 'Stop a background task by signalling its process group and waiting for termination. Requires user approval.',
    inputSchema: TASK_STOP_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'task_resize',
    description: 'Resize a running PTY task and notify the terminal program. Requires user approval.',
    inputSchema: TASK_RESIZE_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'task_list',
    description: 'List background tasks owned by this session with status, pid, exit code and output counters.',
    inputSchema: TASK_LIST_SCHEMA,
    requiresApproval: false,
  },
];

type PreparedState =
  | { readonly tool: 'list'; readonly source: string; readonly canonical: string }
  | { readonly tool: 'read_file'; readonly source: string; readonly canonical: string; readonly offset: number; readonly limit: number }
  | { readonly tool: 'write_file'; readonly source: string; readonly canonical: string; readonly content: string }
  | { readonly tool: 'shell'; readonly sourceCwd: string | null; readonly cwd: string; readonly command: string; readonly timeoutMs: number }
  | { readonly tool: 'glob'; readonly source: string; readonly canonical: string; readonly pattern: string; readonly limit: number }
  | {
      readonly tool: 'grep'; readonly source: string; readonly canonical: string; readonly baseIsFile: boolean;
      readonly pattern: string; readonly include: string | null; readonly fixed: boolean;
      readonly ignoreCase: boolean; readonly maxMatches: number;
    }
  | {
      readonly tool: 'edit'; readonly source: string; readonly canonical: string;
      readonly oldText: string; readonly newText: string; readonly digest: string; readonly mode: number;
    }
  | { readonly tool: 'apply_patch'; readonly patch: string; readonly plans: readonly PatchPlan[] }
  | {
      readonly tool: 'task_start'; readonly sourceCwd: string | null; readonly cwd: string;
      readonly command: string; readonly timeoutMs: number | null; readonly name: string | null;
      readonly pty: boolean; readonly cols: number | null; readonly rows: number | null;
    }
  | { readonly tool: 'task_read'; readonly taskId: string; readonly offset: number; readonly limit: number }
  | { readonly tool: 'task_input'; readonly taskId: string; readonly text: string; readonly eof: boolean }
  | { readonly tool: 'task_wait'; readonly taskId: string; readonly timeoutMs: number; readonly offset: number; readonly limit: number }
  | { readonly tool: 'task_stop'; readonly taskId: string; readonly signal: 'SIGTERM' | 'SIGINT' | 'SIGKILL' }
  | { readonly tool: 'task_resize'; readonly taskId: string; readonly cols: number; readonly rows: number }
  | { readonly tool: 'task_list' };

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

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = 0;
  for (;;) {
    const found = text.indexOf(needle, index);
    if (found < 0) return count;
    count += 1;
    index = found + needle.length;
  }
}

function formatTaskView(view: ProcessTaskView): string {
  const pid = view.pid === null ? '-' : String(view.pid);
  const lines = [
    'task ' + view.id + ' [' + view.status + '] pid=' + pid,
    'name: ' + view.name,
    'command: ' + view.command,
    'cwd: ' + view.cwd,
    'terminal: ' + (view.pty ? 'PTY ' + view.cols + 'x' + view.rows : 'pipe'),
    'output: ' + view.totalOutputBytes + ' bytes (stored ' + view.storedOutputBytes +
      (view.discardedOutputBytes > 0 ? ', ' + view.discardedOutputBytes + ' not stored after the log cap' : '') + ')',
  ];
  if (view.exitCode !== null) lines.push('exit code: ' + view.exitCode);
  if (view.signal !== null) lines.push('signal: ' + view.signal);
  if (view.endedAt !== null) lines.push('duration: ' + (view.endedAt - view.startedAt) + ' ms');
  if (view.stdinClosed) lines.push('stdin: closed');
  if (view.error !== null) lines.push('error: ' + view.error);
  return lines.join('\n');
}

function formatTaskPage(view: ProcessTaskView, page: TaskOutputPage): string {
  const lines = [formatTaskView(view)];
  lines.push(
    'log range: offset ' + page.offset + ', next offset ' + page.nextOffset +
    '; stored ' + page.storedBytes + ' of ' + page.totalBytes + ' bytes',
  );
  if (page.beyondStored) lines.push('(offset is beyond the stored log; later output was not stored)');
  if (page.error !== null) lines.push('log error: ' + page.error);
  lines.push('--- output ---');
  lines.push(page.text.length > 0 ? page.text : '(no output at this offset)');
  return lines.join('\n');
}

export interface CreateLocalToolsOptions {
  readonly workspace: string;
  /** Restrict the entire registry to the host's public file paths. */
  readonly fileGrants?: FileGrantPolicy;
  /** Host-only switch for frozen offline replays. Never a read_file argument. */
  readonly legacyReadHeader?: boolean;
  /** Service data directories, credential files and other paths the file tools must never touch. */
  readonly protectedPaths?: readonly string[];
  readonly environment?: NodeJS.ProcessEnv;
  /** Fixed by the host, never model tool input. Omitted retains legacy full access. */
  readonly executionPolicy?: ExecutionPolicy;
  readonly shellPath?: string;
  readonly gitPath?: string;
  readonly defaultTimeoutMs?: number;
  readonly maxTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  /** Deprecated alias for maxTaskLogBytes. */
  readonly maxTaskOutputBytes?: number;
  /** Per-task spool cap. After it, later output is counted but not stored; the task keeps running. */
  readonly maxTaskLogBytes?: number;
  /** Session-wide spool cap shared by all task logs in this registry. */
  readonly maxTaskLogTotalBytes?: number;
  /** Explicit per-session log root; omitted logs go to a private OS temp directory. */
  readonly taskLogDir?: string;
  /** Service data directory; derives tempDir and taskLogDir when those are omitted. */
  readonly dataDir?: string;
  /** Explicit directory for transient patch files; omitted uses a private OS temp directory. */
  readonly tempDir?: string;
  readonly maxTasks?: number;
  readonly taskGraceMs?: number;
  readonly maxTaskInputBytes?: number;
}

/**
 * Workspace-bound tools for one Runtime session: list/read_file/write_file/
 * shell plus glob/grep/edit/apply_patch and a persistent process-task family.
 *
 * prepare() validates JSON, resolves paths and, for edit/patch, snapshots
 * content digests without side effects. execute() resolves again so a symlink
 * or renamed ancestor created after approval is rejected, and edit/patch fail
 * if content changed while approval was pending. Shell and tasks share an
 * immutable host execution policy and OS sandbox launcher. Background tasks belong
 * to this registry (one session) and are released by close().
 */
export class LocalToolRegistry implements ToolRegistry {
  readonly #guard: PathGuard;
  readonly #grants: FileGrantPolicy | undefined;
  readonly #definitions: readonly ToolDefinition[];
  readonly #legacyReadHeader: boolean;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #executionPolicy: ExecutionPolicySnapshot;
  readonly #shellPath: string;
  readonly #gitPath: string;
  readonly #tempDir: string | null;
  readonly #defaultTimeoutMs: number;
  readonly #maxTimeoutMs: number;
  readonly #maxOutputBytes: number;
  readonly #tasks: ProcessTaskManager;
  readonly #prepared = new Map<string, PreparedState>();

  constructor(options: CreateLocalToolsOptions) {
    this.#grants = options.fileGrants;
    this.#definitions = this.#grants?.definitions(DEFINITIONS) ?? DEFINITIONS;
    this.#legacyReadHeader = options.legacyReadHeader === true;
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
    const maxTaskLogBytes = options.maxTaskLogBytes ?? options.maxTaskOutputBytes
      ?? Math.max(maxOutputBytes, MAX_TASK_OUTPUT_BYTES);
    const maxTasks = options.maxTasks ?? 16;
    const taskGraceMs = options.taskGraceMs ?? 1000;
    const maxTaskInputBytes = options.maxTaskInputBytes ?? MAX_TASK_INPUT_BYTES;
    const maxTaskLogTotalBytes = options.maxTaskLogTotalBytes ?? maxTaskLogBytes * maxTasks;
    if (!Number.isInteger(maxTaskLogBytes) || maxTaskLogBytes < 1024) {
      throw new ToolInputError('maxTaskLogBytes must be an integer of at least 1024.', ['maxTaskLogBytes']);
    }
    if (!Number.isInteger(maxTaskLogTotalBytes) || maxTaskLogTotalBytes < maxTaskLogBytes) {
      throw new ToolInputError(
        'maxTaskLogTotalBytes must be an integer of at least maxTaskLogBytes.',
        ['maxTaskLogTotalBytes'],
      );
    }
    if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > 256) {
      throw new ToolInputError('maxTasks must be an integer between 1 and 256.', ['maxTasks']);
    }
    if (!Number.isInteger(taskGraceMs) || taskGraceMs < 10 || taskGraceMs > 60_000) {
      throw new ToolInputError('taskGraceMs must be an integer between 10 and 60000.', ['taskGraceMs']);
    }
    if (!Number.isInteger(maxTaskInputBytes) || maxTaskInputBytes < 1) {
      throw new ToolInputError('maxTaskInputBytes must be a positive integer.', ['maxTaskInputBytes']);
    }
    this.#guard = new PathGuard(options.workspace, options.protectedPaths ?? []);
    this.#environment = executionEnvironment(options.environment ?? process.env, options.environment !== undefined);
    this.#executionPolicy = snapshotExecutionPolicy(this.#guard.workspace, options.executionPolicy, options.protectedPaths);
    this.#shellPath = options.shellPath ?? '/bin/sh';
    this.#gitPath = options.gitPath ?? hostGit;
    this.#tempDir = options.tempDir ?? (options.dataDir === undefined ? null : join(options.dataDir, 'tmp'));
    const taskLogDir = options.taskLogDir
      ?? (options.dataDir === undefined ? null : join(options.dataDir, 'task-logs'));
    this.#defaultTimeoutMs = defaultTimeoutMs;
    this.#maxTimeoutMs = maxTimeoutMs;
    this.#maxOutputBytes = maxOutputBytes;
    const taskEnvironment: NodeJS.ProcessEnv = { ...this.#environment };
    stripProviderKeys(taskEnvironment);
    this.#tasks = new ProcessTaskManager({
      shellPath: this.#shellPath,
      environment: taskEnvironment,
      maxTasks,
      graceMs: taskGraceMs,
      maxInputBytes: maxTaskInputBytes,
      logRoot: taskLogDir,
      maxLogBytes: maxTaskLogBytes,
      maxLogTotalBytes: maxTaskLogTotalBytes,
      executionPolicy: this.#executionPolicy,
    });
  }

  get workspace(): string {
    return this.#guard.workspace;
  }

  /** Revalidate a historical path against this registry's current workspace.
   * Metadata only. No capability is minted and file bytes are never loaded. */
  acceptsEvidencePath(relative: string): boolean {
    try {
      const path = this.#resolvePath('read_file', relative);
      return this.#guard.relativePath(path) === relative && statSync(path).isFile();
    } catch { return false; }
  }

  #resolvePath(name: string, path: string): string {
    return this.#grants ? this.#grants.resolve(this.#guard, name, path) : this.#guard.resolve(path);
  }

  /** A checkpoint can read an existing write target before execute runs. */
  checkFileGrant(name: string, input: JsonValue): void {
    this.#grants?.resolve(this.#guard, name, isJsonObject(input) ? input['path'] : undefined);
  }

  get tasks(): ProcessTaskManager {
    return this.#tasks;
  }

  /** Safe status for host/UI; no method or tool can upgrade this snapshot. */
  get executionPolicy(): ExecutionPolicySnapshot {
    return this.#executionPolicy;
  }

  /**
   * Explicit service-shutdown interface. Terminates every background task in
   * this session's process groups and releases the task map. Service wiring
   * calls this when the runtime/session is closed.
   */
  async close(): Promise<void> {
    this.#prepared.clear();
    await this.#tasks.close();
  }

  list(): readonly ToolDefinition[] {
    return this.#definitions;
  }

  async prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
    if (this.#grants && !this.#grants.hasTool(call.name)) {
      throw new ToolInputError('Tool unavailable under file grants.', ['name']);
    }
    switch (call.name) {
      case 'list': {
        const parsed = parseToolInput(ListInput, 'list', input);
        const canonical = this.#guard.resolve(parsed.path);
        this.#prepared.set(call.id, { tool: 'list', source: parsed.path, canonical });
        return { call, input: { path: parsed.path } };
      }
      case 'read_file': {
        const parsed = parseToolInput(ReadInput, 'read_file', input);
        const canonical = this.#resolvePath(call.name, parsed.path);
        this.#prepared.set(call.id, {
          tool: 'read_file', source: parsed.path, canonical, offset: parsed.offset, limit: parsed.limit,
        });
        return { call, input: { path: parsed.path, offset: parsed.offset, limit: parsed.limit } };
      }
      case 'write_file': {
        const parsed = parseToolInput(WriteInput, 'write_file', input);
        const canonical = this.#resolvePath(call.name, parsed.path);
        this.#prepared.set(call.id, {
          tool: 'write_file', source: parsed.path, canonical, content: parsed.content,
        });
        return { call, input: { path: parsed.path, content: parsed.content }, backslashSeparates: sep === '\\' };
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
      case 'glob': {
        const parsed = parseToolInput(GlobInput, 'glob', input);
        assertGlobPattern(parsed.pattern);
        const canonical = this.#guard.resolve(parsed.path);
        let info;
        try {
          info = statSync(canonical);
        } catch (error) {
          throw new ToolInputError('Search root cannot be inspected: ' + errorMessage(error), ['path']);
        }
        if (!info.isDirectory()) throw new ToolInputError('Search root must be a directory.', ['path']);
        this.#prepared.set(call.id, {
          tool: 'glob', source: parsed.path, canonical, pattern: parsed.pattern, limit: parsed.limit,
        });
        return {
          call,
          input: { pattern: parsed.pattern, path: parsed.path, limit: parsed.limit },
        };
      }
      case 'grep': {
        const parsed = parseToolInput(GrepInput, 'grep', input);
        compileGrepPattern(parsed.pattern, parsed.fixed, parsed.ignoreCase);
        if (parsed.include !== undefined) assertGlobPattern(parsed.include);
        const canonical = this.#guard.resolve(parsed.path);
        let info;
        try {
          info = statSync(canonical);
        } catch (error) {
          throw new ToolInputError('Search path cannot be inspected: ' + errorMessage(error), ['path']);
        }
        if (!info.isFile() && !info.isDirectory()) {
          throw new ToolInputError('Search path must be a file or directory.', ['path']);
        }
        this.#prepared.set(call.id, {
          tool: 'grep', source: parsed.path, canonical, baseIsFile: info.isFile(),
          pattern: parsed.pattern, include: parsed.include ?? null, fixed: parsed.fixed,
          ignoreCase: parsed.ignoreCase, maxMatches: parsed.maxMatches,
        });
        const preparedInput: JsonObject = {
          pattern: parsed.pattern, path: parsed.path, fixed: parsed.fixed,
          ignoreCase: parsed.ignoreCase, maxMatches: parsed.maxMatches,
        };
        if (parsed.include !== undefined) preparedInput.include = parsed.include;
        return { call, input: preparedInput };
      }
      case 'edit': {
        const parsed = parseToolInput(EditInput, 'edit', input);
        const canonical = this.#guard.resolve(parsed.path);
        let snapshot;
        try {
          snapshot = readFileSnapshot(canonical, MAX_READ_BYTES);
        } catch (error) {
          throw new ToolInputError('Cannot edit ' + parsed.path + ': ' + errorMessage(error), ['path']);
        }
        if (snapshot.content.includes(0)) {
          throw new ToolInputError('File appears to be binary (contains NUL bytes).', ['path']);
        }
        const content = snapshot.content.toString('utf8');
        const occurrences = countOccurrences(content, parsed.oldText);
        if (occurrences === 0) {
          throw new ToolInputError('oldText does not occur in ' + parsed.path + '.', ['oldText']);
        }
        if (occurrences > 1) {
          throw new ToolInputError(
            'oldText occurs ' + occurrences + ' times in ' + parsed.path + '; it must be unique.',
            ['oldText'],
          );
        }
        this.#prepared.set(call.id, {
          tool: 'edit', source: parsed.path, canonical,
          oldText: parsed.oldText, newText: parsed.newText, digest: snapshot.digest, mode: snapshot.mode,
        });
        return { call, input: { path: parsed.path, oldText: parsed.oldText, newText: parsed.newText } };
      }
      case 'apply_patch': {
        const parsed = parseToolInput(ApplyPatchInput, 'apply_patch', input);
        // Approval must precede every side effect: only parse and snapshot here.
        // git apply --check and git apply both run in execute().
        const plans = planPatch(parsed.patch, this.#guard, MAX_READ_BYTES);
        this.#prepared.set(call.id, { tool: 'apply_patch', patch: parsed.patch, plans });
        return { call, input: { patch: parsed.patch } };
      }
      case 'task_start': {
        const parsed = parseToolInput(TaskStartInput, 'task_start', input);
        if (this.#tasks.closed) throw new ToolInputError('Task manager is closed.', ['name']);
        const cwd = parsed.cwd === undefined ? this.#guard.workspace : this.#guard.resolve(parsed.cwd);
        let info;
        try {
          info = statSync(cwd);
        } catch (error) {
          throw new ToolInputError('Working directory cannot be inspected: ' + errorMessage(error), ['cwd']);
        }
        if (!info.isDirectory()) throw new ToolInputError('Working directory must be a directory.', ['cwd']);
        const timeoutMs = parsed.timeoutMs ?? null;
        this.#prepared.set(call.id, {
          tool: 'task_start', sourceCwd: parsed.cwd ?? null, cwd,
          command: parsed.command, timeoutMs, name: parsed.name ?? null,
          pty: parsed.pty, cols: parsed.cols ?? null, rows: parsed.rows ?? null,
        });
        const preparedInput: JsonObject = { command: parsed.command };
        if (parsed.cwd !== undefined) preparedInput.cwd = parsed.cwd;
        if (parsed.timeoutMs !== undefined) preparedInput.timeoutMs = parsed.timeoutMs;
        if (parsed.name !== undefined) preparedInput.name = parsed.name;
        if (parsed.pty) preparedInput.pty = true;
        if (parsed.cols !== undefined) preparedInput.cols = parsed.cols;
        if (parsed.rows !== undefined) preparedInput.rows = parsed.rows;
        return { call, input: preparedInput };
      }
      case 'task_read': {
        const parsed = parseToolInput(TaskReadInput, 'task_read', input);
        this.#requireTask(parsed.taskId);
        this.#prepared.set(call.id, {
          tool: 'task_read', taskId: parsed.taskId, offset: parsed.offset, limit: parsed.limit,
        });
        return { call, input: { taskId: parsed.taskId, offset: parsed.offset, limit: parsed.limit } };
      }
      case 'task_input': {
        const parsed = parseToolInput(TaskInput, 'task_input', input);
        this.#requireTask(parsed.taskId);
        this.#prepared.set(call.id, {
          tool: 'task_input', taskId: parsed.taskId, text: parsed.text, eof: parsed.eof,
        });
        return { call, input: { taskId: parsed.taskId, text: parsed.text, eof: parsed.eof } };
      }
      case 'task_wait': {
        const parsed = parseToolInput(TaskWaitInput, 'task_wait', input);
        this.#requireTask(parsed.taskId);
        this.#prepared.set(call.id, {
          tool: 'task_wait', taskId: parsed.taskId, timeoutMs: parsed.timeoutMs,
          offset: parsed.offset, limit: parsed.limit,
        });
        return {
          call,
          input: {
            taskId: parsed.taskId, timeoutMs: parsed.timeoutMs,
            offset: parsed.offset, limit: parsed.limit,
          },
        };
      }
      case 'task_stop': {
        const parsed = parseToolInput(TaskStopInput, 'task_stop', input);
        this.#requireTask(parsed.taskId);
        this.#prepared.set(call.id, { tool: 'task_stop', taskId: parsed.taskId, signal: parsed.signal });
        return { call, input: { taskId: parsed.taskId, signal: parsed.signal } };
      }
      case 'task_list': {
        parseToolInput(TaskListInput, 'task_list', input);
        this.#prepared.set(call.id, { tool: 'task_list' });
        return { call, input: {} };
      }
      case 'task_resize': {
        const parsed = parseToolInput(TaskResizeInput, 'task_resize', input);
        this.#requireTask(parsed.taskId);
        this.#prepared.set(call.id, { tool: 'task_resize', ...parsed });
        return { call, input: { ...parsed } };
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
      switch (state.tool) {
        case 'list':
          return this.#list(this.#recheckSource(state));
        case 'read_file':
          return this.#read(this.#recheckSource(state), state.offset, state.limit, context.onFileRead);
        case 'write_file':
          return this.#write(this.#recheckSource(state), state.content);
        case 'shell':
          return await this.#shell(state, this.#recheckCwd(state), context.signal, context.onProgress);
        case 'glob':
          return this.#glob(state, this.#recheckSource(state));
        case 'grep':
          return this.#grep(state, this.#recheckSource(state));
        case 'edit':
          return this.#edit(state, this.#recheckSource(state));
        case 'apply_patch':
          return await this.#applyPatch(state, context.signal);
        case 'task_start':
          return await this.#taskStart(state, this.#recheckCwd(state), context.signal);
        case 'task_read':
          return this.#taskRead(state);
        case 'task_input':
          return await this.#taskInput(state, context.signal);
        case 'task_wait':
          return await this.#taskWait(state, context.signal);
        case 'task_stop':
          return await this.#taskStop(state);
        case 'task_resize':
          if (context.signal.aborted) return errorResult('Task resize was cancelled before it started.');
          return this.#taskResize(state);
        case 'task_list':
          return this.#taskList();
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
      case 'glob': {
        const parsed = parseToolInput(GlobInput, 'glob', input);
        if (parsed.pattern !== state.pattern || parsed.path !== state.source || parsed.limit !== state.limit) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['pattern']);
        }
        return;
      }
      case 'grep': {
        const parsed = parseToolInput(GrepInput, 'grep', input);
        if (
          parsed.pattern !== state.pattern || parsed.path !== state.source ||
          (parsed.include ?? null) !== state.include || parsed.fixed !== state.fixed ||
          parsed.ignoreCase !== state.ignoreCase || parsed.maxMatches !== state.maxMatches
        ) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['pattern']);
        }
        return;
      }
      case 'edit': {
        const parsed = parseToolInput(EditInput, 'edit', input);
        if (parsed.path !== state.source || parsed.oldText !== state.oldText || parsed.newText !== state.newText) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['path']);
        }
        return;
      }
      case 'apply_patch': {
        const parsed = parseToolInput(ApplyPatchInput, 'apply_patch', input);
        if (parsed.patch !== state.patch) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['patch']);
        }
        return;
      }
      case 'task_start': {
        const parsed = parseToolInput(TaskStartInput, 'task_start', input);
        if (
          parsed.command !== state.command || (parsed.cwd ?? null) !== state.sourceCwd ||
          (parsed.timeoutMs ?? null) !== state.timeoutMs || (parsed.name ?? null) !== state.name ||
          parsed.pty !== state.pty || (parsed.cols ?? null) !== state.cols || (parsed.rows ?? null) !== state.rows
        ) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['command']);
        }
        return;
      }
      case 'task_read': {
        const parsed = parseToolInput(TaskReadInput, 'task_read', input);
        if (parsed.taskId !== state.taskId || parsed.offset !== state.offset || parsed.limit !== state.limit) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['taskId']);
        }
        return;
      }
      case 'task_input': {
        const parsed = parseToolInput(TaskInput, 'task_input', input);
        if (parsed.taskId !== state.taskId || parsed.text !== state.text || parsed.eof !== state.eof) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['taskId']);
        }
        return;
      }
      case 'task_wait': {
        const parsed = parseToolInput(TaskWaitInput, 'task_wait', input);
        if (
          parsed.taskId !== state.taskId || parsed.timeoutMs !== state.timeoutMs ||
          parsed.offset !== state.offset || parsed.limit !== state.limit
        ) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['taskId']);
        }
        return;
      }
      case 'task_stop': {
        const parsed = parseToolInput(TaskStopInput, 'task_stop', input);
        if (parsed.taskId !== state.taskId || parsed.signal !== state.signal) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['taskId']);
        }
        return;
      }
      case 'task_list': {
        parseToolInput(TaskListInput, 'task_list', input);
        return;
      }
      case 'task_resize': {
        const parsed = parseToolInput(TaskResizeInput, 'task_resize', input);
        if (parsed.taskId !== state.taskId || parsed.cols !== state.cols || parsed.rows !== state.rows) {
          throw new ToolInputError('Prepared input changed after schema validation.', ['cols']);
        }
        return;
      }
    }
  }

  #recheckSource(state: { readonly tool: string; readonly source: string; readonly canonical: string }): string {
    const canonical = this.#resolvePath(state.tool, state.source);
    if (canonical !== state.canonical) {
      throw new ToolInputError('Path changed between preparation and execution.', ['path']);
    }
    return canonical;
  }

  #recheckCwd(state: { readonly sourceCwd: string | null; readonly cwd: string }): string {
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

  #requireTask(taskId: string): void {
    if (!this.#tasks.has(taskId)) {
      throw new ToolInputError('Unknown task: ' + taskId + '.', ['taskId']);
    }
  }

  #glob(state: Extract<PreparedState, { tool: 'glob' }>, canonical: string): ToolResult {
    let result;
    try {
      result = globWorkspace(this.#guard, canonical, state.pattern, state.limit);
    } catch (error) {
      return errorResult(errorMessage(error));
    }
    const lines = result.matches.map(match => match.path + (match.directory ? '/' : ''));
    if (result.total > result.matches.length) {
      lines.push('... ' + (result.total - result.matches.length) + ' more matches omitted');
    }
    const header = 'Glob ' + JSON.stringify(state.pattern) + ' in ' + this.#guard.relativePath(canonical) +
      ': ' + result.total + ' match(es)';
    return {
      content: lines.length === 0 ? header + '\n(no matches)' : header + '\n' + lines.join('\n'),
      isError: false,
    };
  }

  #grep(state: Extract<PreparedState, { tool: 'grep' }>, canonical: string): ToolResult {
    let result;
    try {
      const regex = compileGrepPattern(state.pattern, state.fixed, state.ignoreCase);
      result = grepWorkspace({
        guard: this.#guard, base: canonical, baseIsFile: state.baseIsFile,
        regex, include: state.include, maxMatches: state.maxMatches,
      });
    } catch (error) {
      return errorResult(errorMessage(error));
    }
    const header = 'Grep ' + JSON.stringify(state.pattern) + ' in ' + this.#guard.relativePath(canonical) +
      ': ' + result.matches.length + ' match(es) in ' + result.filesSearched + ' file(s)';
    const lines = result.matches.map(match => match.path + ':' + match.line + ': ' + match.text);
    if (result.truncated) lines.push('... match limit reached; more matches may exist');
    if (result.skippedBinary > 0) lines.push('(skipped ' + result.skippedBinary + ' binary file(s))');
    if (result.skippedLarge > 0) lines.push('(skipped ' + result.skippedLarge + ' file(s) larger than 2 MiB)');
    return {
      content: lines.length === 0 ? header + '\n(no matches)' : header + '\n' + lines.join('\n'),
      isError: false,
    };
  }

  #edit(state: Extract<PreparedState, { tool: 'edit' }>, canonical: string): ToolResult {
    let snapshot;
    try {
      snapshot = readFileSnapshot(canonical, MAX_READ_BYTES);
    } catch (error) {
      return errorResult('Cannot edit ' + state.source + ': ' + errorMessage(error));
    }
    if (snapshot.digest !== state.digest) {
      return errorResult(
        'File changed after preparation; refusing to edit ' + state.source + '. Re-read it and retry.',
      );
    }
    const current = snapshot.content.toString('utf8');
    const occurrences = countOccurrences(current, state.oldText);
    if (occurrences === 0) {
      return errorResult('oldText does not occur in ' + state.source + '; no change was written.');
    }
    if (occurrences > 1) {
      return errorResult(
        'oldText occurs ' + occurrences + ' times in ' + state.source + '; no change was written.',
      );
    }
    const index = current.indexOf(state.oldText);
    const next = current.slice(0, index) + state.newText + current.slice(index + state.oldText.length);
    if (Buffer.byteLength(next, 'utf8') > MAX_WRITE_BYTES) {
      return errorResult('Edited file would exceed the ' + MAX_WRITE_BYTES + '-byte limit; no change was written.');
    }
    try {
      writeFileAtomicChecked(canonical, Buffer.from(next, 'utf8'), state.mode, state.digest);
    } catch (error) {
      if (error instanceof FileChangedError) {
        return errorResult(error.message + ' No change was written to ' + state.source + '.');
      }
      return errorResult('Cannot write ' + state.source + ': ' + errorMessage(error));
    }
    return {
      content: 'Edited ' + state.source + ' (1 replacement, ' + Buffer.byteLength(next, 'utf8') + ' bytes).',
      isError: false,
    };
  }

  async #applyPatch(
    state: Extract<PreparedState, { tool: 'apply_patch' }>,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    if (signal.aborted) return errorResult('Patch cancelled before execution; no files were changed.');
    try {
      this.#assertPatchCurrent(state.plans);
    } catch (error) {
      return errorResult(errorMessage(error) + ' No files were changed.');
    }
    const environment: NodeJS.ProcessEnv = { ...this.#environment };
    stripProviderKeys(environment);
    let check;
    try {
      check = await runGitApply({
        patch: state.patch, workspace: this.#guard.workspace, environment,
        gitPath: this.#gitPath, checkOnly: true, timeoutMs: 30_000, signal, tempDir: this.#tempDir,
      });
    } catch (error) {
      return errorResult('git apply could not start; no files were changed. ' + errorMessage(error));
    }
    if (check.aborted) {
      return errorResult(
        'Patch validation was cancelled before any write; no files were changed.' +
        (check.output.length > 0 ? '\n' + check.output : ''),
      );
    }
    if (!check.ok) {
      return errorResult(
        'Patch does not apply; git apply --check made no changes.' +
        (check.output.length > 0 ? '\n' + check.output : ''),
      );
    }
    if (signal.aborted) return errorResult('Patch cancelled before apply; no files were changed.');
    try {
      this.#assertPatchCurrent(state.plans);
    } catch (error) {
      return errorResult(errorMessage(error) + ' No files were changed.');
    }
    let applied;
    try {
      applied = await runGitApply({
        patch: state.patch, workspace: this.#guard.workspace, environment,
        gitPath: this.#gitPath, checkOnly: false, timeoutMs: 30_000, signal, tempDir: this.#tempDir,
      });
    } catch (error) {
      return errorResult('git apply could not start; no files were changed. ' + errorMessage(error));
    }
    if (applied.aborted) {
      return errorResult(
        'Patch was cancelled after git apply started. On-disk changes are unverified and may be partial.' +
        (applied.output.length > 0 ? '\n' + applied.output : ''),
      );
    }
    if (!applied.ok) {
      return errorResult(
        'git apply reported failure. On-disk changes are unverified and may be partial.' +
        (applied.output.length > 0 ? '\n' + applied.output : ''),
      );
    }
    return { content: 'Applied patch: ' + describePatchPlan(state.plans) + '.', isError: false };
  }

  #assertPatchCurrent(plans: readonly PatchPlan[]): void {
    for (const plan of plans) {
      const canonical = this.#guard.resolve(plan.rel);
      if (canonical !== plan.canonical) {
        throw new Error('Patch target path changed after preparation: ' + plan.rel + '.');
      }
      let exists = false;
      try {
        statSync(canonical);
        exists = true;
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') throw error;
      }
      if (plan.operation === 'add' && exists) {
        throw new Error('Patch target was created after preparation: ' + plan.rel + '.');
      }
      if (plan.digest === null) {
        if (exists) throw new Error('Patch target was created after preparation: ' + plan.rel + '.');
        continue;
      }
      if (!exists) throw new Error('Patch target disappeared after preparation: ' + plan.rel + '.');
      const current = readFileSnapshot(canonical, MAX_READ_BYTES);
      if (current.digest !== plan.digest) {
        throw new Error('Patch target changed after preparation: ' + plan.rel + '.');
      }
    }
  }

  async #taskStart(
    state: Extract<PreparedState, { tool: 'task_start' }>,
    cwd: string,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    if (signal.aborted) return errorResult('Task start was cancelled before it started.');
    let view: ProcessTaskView;
    try {
      view = this.#tasks.start({
        command: state.command, cwd, timeoutMs: state.timeoutMs, name: state.name,
        pty: state.pty,
        ...(state.cols === null ? {} : { cols: state.cols }),
        ...(state.rows === null ? {} : { rows: state.rows }),
      });
    } catch (error) {
      return errorResult(errorMessage(error));
    }
    if (signal.aborted) {
      try {
        await this.#tasks.stop(view.id, 'SIGKILL');
      } catch {
        // The task is already gone; the cancellation result still stands.
      }
      return errorResult('Task start was cancelled; the spawned process group was stopped.');
    }
    return {
      content:
        'Started background task.\nExecution policy: ' + describeExecutionPolicy(this.#executionPolicy) + '\n' + formatTaskView(view) +
        '\nUse task_read with an offset to page the log, task_wait to wait, task_input for stdin, task_stop to stop.',
      isError: false,
    };
  }

  #taskRead(state: Extract<PreparedState, { tool: 'task_read' }>): ToolResult {
    try {
      const page = this.#tasks.read(state.taskId, state.offset, state.limit);
      return { content: formatTaskPage(page.task, page), isError: false };
    } catch (error) {
      return errorResult(errorMessage(error));
    }
  }

  async #taskInput(
    state: Extract<PreparedState, { tool: 'task_input' }>,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    try {
      const view = await this.#tasks.input(state.taskId, state.text, state.eof, signal);
      return {
        content:
          'Wrote ' + Buffer.byteLength(state.text, 'utf8') + ' byte(s) to task ' + state.taskId + ' stdin' +
          (state.eof ? (view.pty ? ' and sent EOT (Ctrl-D).' : ' and closed stdin.') : '.') + '\n' + formatTaskView(view),
        isError: false,
      };
    } catch (error) {
      return errorResult(errorMessage(error));
    }
  }

  async #taskWait(
    state: Extract<PreparedState, { tool: 'task_wait' }>,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    try {
      const initial = this.#tasks.read(state.taskId, state.offset, state.limit);
      if (signal.aborted && initial.task.status === 'running') {
        return errorResult('Wait cancelled before it started; the task continues.\n' + formatTaskPage(initial.task, initial));
      }
      const view = await this.#tasks.wait(state.taskId, state.timeoutMs, signal);
      const page = this.#tasks.read(state.taskId, state.offset, state.limit);
      if (signal.aborted && view.status === 'running') {
        return errorResult('Wait cancelled; the task continues.\n' + formatTaskPage(page.task, page));
      }
      return { content: formatTaskPage(page.task, page), isError: false };
    } catch (error) {
      return errorResult(errorMessage(error));
    }
  }

  async #taskStop(state: Extract<PreparedState, { tool: 'task_stop' }>): Promise<ToolResult> {
    try {
      const view = await this.#tasks.stop(state.taskId, state.signal);
      const stillRunning = view.status === 'running';
      const prefix = stillRunning
        ? 'Task did not terminate.\n'
        : view.status === 'completed' || view.status === 'failed' || view.status === 'timed-out'
          ? 'Task had already ended.\n'
          : 'Task stopped.\n';
      return { content: prefix + formatTaskView(view), isError: stillRunning };
    } catch (error) {
      return errorResult(errorMessage(error));
    }
  }

  #taskResize(state: Extract<PreparedState, { tool: 'task_resize' }>): ToolResult {
    try {
      return { content: 'Resized terminal.\n' + formatTaskView(this.#tasks.resize(state.taskId, state.cols, state.rows)), isError: false };
    } catch (error) {
      return errorResult(errorMessage(error));
    }
  }

  #taskList(): ToolResult {
    const tasks = this.#tasks.list();
    if (tasks.length === 0) {
      return { content: 'No background tasks in this session.', isError: false };
    }
    return { content: tasks.map(task => formatTaskView(task)).join('\n\n'), isError: false };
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

  #fileError(error: unknown): string {
    // Native filesystem messages can include absolute host and temporary paths.
    return this.#grants ? errnoCode(error) ?? 'File operation failed.' : errorMessage(error);
  }

  #read(canonical: string, offset: number, limit: number, onRead: ToolExecutionContext['onFileRead']): ToolResult {
    let buffer: Buffer;
    let descriptor: number | null = null;
    try {
      descriptor = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = fstatSync(descriptor);
      if (this.#grants && info.nlink !== 1) return errorResult('File grants require a single link.');
      if (!info.isFile()) {
        return errorResult('Not a regular file: ' + this.#guard.relativePath(canonical));
      }
      if (info.size > MAX_READ_BYTES) {
        return errorResult('File is larger than ' + MAX_READ_BYTES + (this.#grants ? ' bytes.' : ' bytes; use shell for large files.'));
      }
      buffer = readFileSync(descriptor);
    } catch (error) {
      return errorResult('Cannot read ' + this.#guard.relativePath(canonical) + ': ' + this.#fileError(error));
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
    // Selection still addresses LF split positions. The empty position after a
    // final LF is addressable but must not be advertised as another line.
    const endsWithLf = buffer.at(-1) === 0x0a;
    const physicalLines = buffer.length === 0 ? 0 : lines.length - Number(endsWithLf);
    const total = this.#legacyReadHeader ? lines.length : physicalLines;
    const countLabel = total + (total === 1 && !this.#legacyReadHeader ? ' line' : ' lines');
    const path = this.#guard.relativePath(canonical);
    // No second filesystem read. Measure exactly the adapter input and how
    // much of its decoded text made it past line selection and the char cap.
    const measure = (count: number, chars: number) => {
      if (!onRead) return;
      try {
        const start = Math.min(offset, lines.length);
        const terminatorBytes = endsWithLf ? (buffer.at(-2) === 0x0d ? 2 : 1) : 0;
        const contentEnd = buffer.length - terminatorBytes;
        const lastPhysicalLineEmpty = physicalLines === 0 ? null : contentEnd === 0 || buffer[contentEnd - 1] === 0x0a;
        onRead({
          relativePath: path, sha256: createHash('sha256').update(buffer).digest('hex'),
          bytes: buffer.length, exactUtf8: buffer.equals(Buffer.from(text)), lines: lines.length,
          headerMode: this.#legacyReadHeader ? 'positions' : 'physical',
          physicalLines, endsWithLf, lastPhysicalLineEmpty,
          start, end: start + count, selectedChars: chars, returnedChars: Math.min(chars, MAX_READ_CHARS),
        });
      } catch { /* A failed observation must not change the tool result. */ }
    };
    if (offset >= lines.length) {
      measure(0, 0);
      return {
        content: path + ': offset ' + offset + ' is past the end (' + countLabel + ').',
        isError: false,
      };
    }
    const selected = lines.slice(offset, offset + limit);
    let body = selected.join('\n');
    measure(selected.length, body.length);
    if (body.length > MAX_READ_CHARS) {
      body = body.slice(0, MAX_READ_CHARS) + '\n... (output truncated)';
    }
    const header = offset === total ? path + ' — EOF (' + countLabel + ')'
      : path + ' — lines ' + (offset + 1) + '-' + Math.min(total, offset + selected.length) + ' of ' + total;
    return { content: header + '\n' + body, isError: false };
  }

  #write(canonical: string, content: string): ToolResult {
    const directory = dirname(canonical);
    try {
      mkdirSync(directory, { recursive: true });
    } catch (error) {
      return errorResult('Cannot create ' + this.#guard.relativePath(directory) + ': ' + this.#fileError(error));
    }
    let canonicalDirectory: string;
    try {
      canonicalDirectory = this.#guard.canonicalizeExisting(directory);
    } catch (error) {
      return errorResult('Cannot write through ' + this.#guard.relativePath(directory) + ': ' + this.#fileError(error));
    }
    if (canonicalDirectory !== directory) {
      return errorResult('Path changed between preparation and execution.');
    }
    let targetMode = 0o600;
    try {
      const existing = lstatSync(canonical);
      if (this.#grants && (!existing.isFile() || existing.nlink !== 1)) {
        return errorResult('File grants require a regular file with a single link.');
      }
      if (existing.isDirectory()) {
        return errorResult('Cannot write ' + this.#guard.relativePath(canonical) + ': target is a directory.');
      }
      targetMode = existing.mode & 0o777;
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') {
        return errorResult('Cannot inspect ' + this.#guard.relativePath(canonical) + ': ' + this.#fileError(error));
      }
    }
    const temporary = join(directory, '.' + basename(canonical) + '.' + randomUUID().slice(0, 8) + '.tmp');
    let descriptor: number | null = null;
    try {
      descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, targetMode);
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
      return errorResult('Cannot write ' + this.#guard.relativePath(canonical) + ': ' + this.#fileError(error));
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
    onProgress?: ToolExecutionContext['onProgress'],
  ): Promise<ToolResult> {
    if (signal.aborted) return errorResult('Command was cancelled before it started.');
    let execution;
    try {
      execution = launchExecution({
        shellPath: this.#shellPath, command: state.command, cwd,
        environment: this.#environment, policy: this.#executionPolicy,
        ignoreStdin: true,
      });
    } catch (error) {
      return errorResult('Failed to start command: ' + errorMessage(error));
    }
    if (execution.kind !== 'pipe') throw new Error('Foreground shell requires pipe execution.');
    const child = execution.child;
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
        killExecutionGroup(execution, signalName);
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
      if (signal.aborted) onAbort();
      timeoutTimer = setTimeout(() => terminate('timeout'), state.timeoutMs);
      timeoutTimer.unref();
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      const collect = (chunk: string, channel: 'stdout' | 'stderr') => {
        if (settled || stopReason !== null) return;
        totalBytes += Buffer.byteLength(chunk);
        if (channel === 'stdout') stdout += chunk;
        else stderr += chunk;
        onProgress?.({ stream: channel, text: chunk });
        if (totalBytes > maxBytes) terminate('output_limit');
      };
      child.stdout?.on('data', (chunk: string) => collect(chunk, 'stdout'));
      child.stderr?.on('data', (chunk: string) => collect(chunk, 'stderr'));
      child.on('error', error => settle(errorResult('Failed to run command: ' + errorMessage(error))));
      child.once('exit', () => killGroup('SIGKILL'));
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
