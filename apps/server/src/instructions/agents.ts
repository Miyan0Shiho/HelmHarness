import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative as relativePath, resolve, sep } from 'node:path';
import { ToolInputError } from '@helmharness/runtime';

const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';

function comparable(value: string): string {
  return CASE_INSENSITIVE ? value.toLowerCase() : value;
}

function within(root: string, target: string): boolean {
  const outer = comparable(root);
  const inner = comparable(target);
  if (inner === outer) return true;
  const prefix = outer.endsWith(sep) ? outer : outer + sep;
  return inner.startsWith(prefix);
}

function errnoCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : null;
}

function toPosix(value: string): string {
  return sep === '/' ? value : value.split(sep).join('/');
}

export type InstructionDiagnosticCode =
  | 'not-a-file'
  | 'too-large'
  | 'invalid-utf8'
  | 'binary-file'
  | 'empty-file'
  | 'unreadable'
  | 'symlink-escape'
  | 'missing-file';

export interface InstructionDiagnostic {
  readonly code: InstructionDiagnosticCode;
  /** Canonical absolute path when it can be resolved, otherwise the configured path. */
  readonly path: string;
  readonly message: string;
}

/**
 * One effective AGENTS.md file. `scope` is 'global' for explicitly configured
 * user files and a workspace-relative directory for project files; a project
 * file applies to that directory and all of its descendants.
 */
export interface InstructionFile {
  readonly path: string;
  readonly relativePath: string;
  readonly scope: string;
  readonly content: string;
  /** Ascending value: larger numbers are nearer to the working directory and win conflicts. */
  readonly precedence: number;
}

export interface EffectiveInstructions {
  readonly cwd: string;
  /** Ordered least-specific first, nearest working directory last. */
  readonly files: readonly InstructionFile[];
  readonly diagnostics: readonly InstructionDiagnostic[];
  /** Rendered system-instruction fragment; empty string when no file applies. */
  readonly text: string;
}

export interface AgentsOptions {
  readonly workspaceRoot: string;
  /** Defaults to the workspace root. Must resolve inside the workspace. */
  readonly cwd?: string;
  /** File name discovered in each ancestor directory. Defaults to 'AGENTS.md'. */
  readonly fileName?: string;
  /** Files larger than this are ignored with a diagnostic. Defaults to 256 KiB. */
  readonly maxFileBytes?: number;
  /**
   * Explicit user-level instruction files, ordered least-specific first. They
   * are never discovered by walking outside the workspace; relative paths
   * resolve against the workspace root.
   */
  readonly userInstructionFiles?: readonly string[];
}

const DEFAULT_MAX_FILE_BYTES = 256 * 1024;

interface ReadResult {
  readonly content?: string;
  readonly diagnostic?: InstructionDiagnostic;
}

function readInstructionFile(path: string, maxFileBytes: number, displayPath: string): ReadResult {
  let info;
  try {
    info = statSync(path);
  } catch (error) {
    const code = errnoCode(error) === 'ENOENT' ? 'missing-file' : 'unreadable';
    return { diagnostic: { code, path: displayPath, message: 'Cannot inspect instruction file: ' + String(error) } };
  }
  if (!info.isFile()) {
    return { diagnostic: { code: 'not-a-file', path: displayPath, message: 'Instruction path is not a regular file.' } };
  }
  if (info.size > maxFileBytes) {
    return {
      diagnostic: {
        code: 'too-large', path: displayPath,
        message: 'Instruction file is ' + String(info.size) + ' bytes; limit is ' + String(maxFileBytes) + '.',
      },
    };
  }
  let buffer: Buffer;
  try {
    buffer = readFileSync(path);
  } catch (error) {
    return { diagnostic: { code: 'unreadable', path: displayPath, message: 'Cannot read instruction file: ' + String(error) } };
  }
  if (buffer.includes(0)) {
    return { diagnostic: { code: 'binary-file', path: displayPath, message: 'Instruction file contains NUL bytes and was ignored.' } };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return { diagnostic: { code: 'invalid-utf8', path: displayPath, message: 'Instruction file is not valid UTF-8.' } };
  }
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (normalized === '') {
    return { diagnostic: { code: 'empty-file', path: displayPath, message: 'Instruction file is empty and was ignored.' } };
  }
  return { content: normalized };
}

function render(files: readonly InstructionFile[]): string {
  if (files.length === 0) return '';
  const lines: string[] = [
    'Effective AGENTS.md instructions (ordered from least to most specific; when rules conflict, later files win):',
  ];
  files.forEach((file, index) => {
    const scope = file.scope === 'global'
      ? 'global user instructions'
      : 'files under ' + (file.scope === '.' ? 'the workspace root' : file.scope);
    lines.push('');
    lines.push('### ' + String(index + 1) + '. ' + file.relativePath);
    lines.push('Scope: ' + scope + '.');
    lines.push('');
    lines.push(file.content);
  });
  return lines.join('\n');
}

/**
 * Resolves the AGENTS.md chain that applies to one working directory. Only
 * exact ancestor files inside the workspace are discovered; arbitrary files,
 * parent directories above the workspace and unconfigured user files are not
 * treated as rules.
 */
export class AgentsResolver {
  readonly workspaceRoot: string;
  readonly #fileName: string;
  readonly #maxFileBytes: number;
  readonly #userFiles: readonly string[];
  readonly #defaultCwd: string;

  constructor(options: AgentsOptions) {
    let root: string;
    try {
      root = realpathSync(resolve(options.workspaceRoot));
    } catch {
      throw new ToolInputError('workspaceRoot does not exist or cannot be resolved.', ['workspaceRoot']);
    }
    if (!statSync(root).isDirectory()) {
      throw new ToolInputError('workspaceRoot must be a directory.', ['workspaceRoot']);
    }
    const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (!Number.isInteger(maxFileBytes) || maxFileBytes < 1024) {
      throw new ToolInputError('maxFileBytes must be an integer of at least 1024.', ['maxFileBytes']);
    }
    const fileName = options.fileName ?? 'AGENTS.md';
    if (fileName.includes('/') || fileName.includes('\\') || fileName === '' || fileName === '.' || fileName === '..') {
      throw new ToolInputError('fileName must be a plain file name.', ['fileName']);
    }
    this.workspaceRoot = root;
    this.#fileName = fileName;
    this.#maxFileBytes = maxFileBytes;
    this.#userFiles = options.userInstructionFiles ?? [];
    this.#defaultCwd = this.#canonicalCwd(options.cwd ?? '.');
  }

  get cwd(): string {
    return this.#defaultCwd;
  }

  resolve(cwd?: string): EffectiveInstructions {
    const target = cwd === undefined ? this.#defaultCwd : this.#canonicalCwd(cwd);
    const diagnostics: InstructionDiagnostic[] = [];
    const files: InstructionFile[] = [];
    const seen = new Set<string>();

    const add = (
      path: string, relativePath: string, scope: string, content: string,
    ): void => {
      if (seen.has(path)) return;
      seen.add(path);
      files.push({ path, relativePath, scope, content, precedence: files.length });
    };

    for (const configured of this.#userFiles) {
      const display = configured;
      const absolute = isAbsolute(configured) ? configured : resolve(this.workspaceRoot, configured);
      let canonical: string;
      try {
        canonical = realpathSync(absolute);
      } catch (error) {
        diagnostics.push({
          code: errnoCode(error) === 'ENOENT' ? 'missing-file' : 'unreadable',
          path: display,
          message: 'Configured user instruction file cannot be resolved: ' + String(error),
        });
        continue;
      }
      const result = readInstructionFile(canonical, this.#maxFileBytes, display);
      if (result.diagnostic !== undefined) diagnostics.push(result.diagnostic);
      if (result.content !== undefined) add(canonical, canonical, 'global', result.content);
    }

    const directoryChain: string[] = [this.workspaceRoot];
    const relative = relativePath(this.workspaceRoot, target);
    if (relative !== '') {
      let current = this.workspaceRoot;
      for (const segment of relative.split(sep)) {
        if (segment === '' || segment === '.') continue;
        current = join(current, segment);
        directoryChain.push(current);
      }
    }

    for (const directory of directoryChain) {
      const candidate = join(directory, this.#fileName);
      let canonical: string;
      try {
        canonical = realpathSync(candidate);
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') {
          diagnostics.push({
            code: 'unreadable', path: candidate,
            message: 'Cannot resolve ' + this.#fileName + ': ' + String(error),
          });
        }
        continue;
      }
      if (!within(this.workspaceRoot, canonical)) {
        diagnostics.push({
          code: 'symlink-escape', path: candidate,
          message: this.#fileName + ' resolves outside the workspace and was ignored.',
        });
        continue;
      }
      const scope = toPosix(relativePath(this.workspaceRoot, directory)) || '.';
      const result = readInstructionFile(canonical, this.#maxFileBytes, candidate);
      if (result.diagnostic !== undefined) diagnostics.push(result.diagnostic);
      if (result.content !== undefined) {
        add(canonical, toPosix(relativePath(this.workspaceRoot, canonical)), scope, result.content);
      }
    }

    return { cwd: target, files, diagnostics, text: render(files) };
  }

  #canonicalCwd(cwd: string): string {
    const absolute = isAbsolute(cwd) ? cwd : resolve(this.workspaceRoot, cwd);
    let canonical: string;
    try {
      canonical = realpathSync(absolute);
    } catch {
      throw new ToolInputError('cwd does not exist or cannot be resolved.', ['cwd']);
    }
    if (!statSync(canonical).isDirectory()) throw new ToolInputError('cwd must be a directory.', ['cwd']);
    if (!within(this.workspaceRoot, canonical)) throw new ToolInputError('cwd must be inside workspaceRoot.', ['cwd']);
    return canonical;
  }
}

export function createAgentsResolver(options: AgentsOptions): AgentsResolver {
  return new AgentsResolver(options);
}
