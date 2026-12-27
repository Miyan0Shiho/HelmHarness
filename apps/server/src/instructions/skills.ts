import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative as relativePath, resolve, sep } from 'node:path';
import { ToolInputError } from '@helmharness/runtime';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { PathGuard } from '../tools/path-guard.ts';

export type SkillSource = 'user' | 'project' | 'custom';

export interface SkillDirectoryOption {
  /** Absolute, or relative to workspaceRoot. Missing directories are reported, not fatal. */
  readonly path: string;
  readonly source: SkillSource;
  /** Higher values win name conflicts; defaults are user 0, custom 1000, project 2000. */
  readonly priority?: number;
  /** Diagnostic label; defaults to the configured path. */
  readonly label?: string;
}

export interface SkillsOptions {
  readonly workspaceRoot: string;
  /**
   * Skill roots, lowest priority first when priorities tie. When omitted, the
   * project conventions <workspace>/.agent/skills (lower) and
   * <workspace>/.agents/skills (higher) are used. User directories are never
   * discovered implicitly; configure them explicitly.
   */
  readonly directories?: readonly SkillDirectoryOption[];
  readonly maxSkillDirectories?: number;
  readonly maxSkills?: number;
  readonly maxSkillFileBytes?: number;
  readonly maxFrontmatterBytes?: number;
  readonly maxBodyBytes?: number;
  readonly maxDescriptionChars?: number;
  readonly maxResourceBytes?: number;
  readonly maxResourceEntries?: number;
}

export interface SkillCatalogEntry {
  readonly name: string;
  readonly description: string;
  readonly source: SkillSource;
}

export interface SkillRecord extends SkillCatalogEntry {
  readonly directory: string;
  readonly skillPath: string;
  readonly label: string;
  readonly precedence: number;
}

export type SkillDiagnosticCode =
  | 'skill-directory-missing'
  | 'skill-directory-invalid'
  | 'duplicate-skill-directory'
  | 'duplicate-skill-name'
  | 'invalid-frontmatter'
  | 'invalid-skill-name'
  | 'name-directory-mismatch'
  | 'description-too-long'
  | 'skill-too-large'
  | 'frontmatter-too-large'
  | 'skill-unreadable'
  | 'skill-invalid-utf8'
  | 'skill-binary'
  | 'skill-body-truncated'
  | 'skill-limit-reached';

export interface SkillDiagnostic {
  readonly code: SkillDiagnosticCode;
  readonly path: string;
  readonly message: string;
}

export interface SkillNameConflict {
  readonly name: string;
  readonly winner: { readonly source: SkillSource; readonly label: string };
  readonly shadowed: readonly { readonly source: SkillSource; readonly label: string }[];
}

export interface SkillDiscovery {
  /** Winners only, sorted by name; full bodies are never included. */
  readonly catalog: readonly SkillCatalogEntry[];
  readonly records: readonly SkillRecord[];
  readonly conflicts: readonly SkillNameConflict[];
  readonly diagnostics: readonly SkillDiagnostic[];
}

export interface ActivatedSkill {
  readonly name: string;
  readonly description: string;
  readonly source: SkillSource;
  readonly directory: string;
  readonly skillPath: string;
  readonly body: string;
  readonly truncated: boolean;
  /** File paths relative to the skill directory. */
  readonly resources: readonly string[];
  readonly resourcesTruncated: boolean;
}

export interface SkillResource {
  readonly skill: string;
  readonly source: SkillSource;
  readonly directory: string;
  /** Workspace-independent path relative to the skill directory, using '/'. */
  readonly path: string;
  readonly content: string;
  readonly bytes: number;
}

export interface LoadSkillOptions {
  readonly source?: SkillSource;
  readonly signal?: AbortSignal;
}

export interface ReadSkillResourceOptions extends LoadSkillOptions {}

export type SkillErrorCode =
  | 'SKILL_NOT_FOUND'
  | 'SKILL_INVALID'
  | 'RESOURCE_NOT_FOUND'
  | 'RESOURCE_TOO_LARGE'
  | 'RESOURCE_BINARY'
  | 'RESOURCE_INVALID'
  | 'CANCELLED';

export class SkillError extends Error {
  readonly code: SkillErrorCode;
  readonly path?: string;

  constructor(code: SkillErrorCode, message: string, path?: string) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
    if (path !== undefined) this.path = path;
  }
}

const DEFAULT_MAX_SKILL_DIRECTORIES = 64;
const DEFAULT_MAX_SKILLS = 512;
const DEFAULT_MAX_SKILL_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_BODY_BYTES = 128 * 1024;
const DEFAULT_MAX_DESCRIPTION_CHARS = 1024;
const DEFAULT_MAX_RESOURCE_BYTES = 256 * 1024;
const DEFAULT_MAX_RESOURCE_ENTRIES = 200;
const SKILL_FILE = 'SKILL.md';
const SKILL_SOURCES: readonly SkillSource[] = ['user', 'project', 'custom'];
const SOURCE_PRIORITY: Record<SkillSource, number> = { user: 0, custom: 1000, project: 2000 };

function toPosix(value: string): string {
  return sep === '/' ? value : value.split(sep).join('/');
}

function errnoCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : null;
}

function assertSource(value: string): SkillSource {
  if (!SKILL_SOURCES.includes(value as SkillSource)) {
    throw new ToolInputError('source must be user, project or custom.', ['source']);
  }
  return value as SkillSource;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return { text, truncated: false };
  let sliced = buffer.subarray(0, maxBytes).toString('utf8');
  if (sliced.endsWith('\uFFFD')) sliced = sliced.slice(0, -1);
  return { text: sliced + '\n\n... (skill body truncated at ' + String(maxBytes) + ' bytes)', truncated: true };
}

const DEFAULT_MAX_FRONTMATTER_BYTES = 64 * 1024;
const MAX_FRONTMATTER_ALIASES = 20;
const SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

const SkillFrontmatterSchema = z.object({
  name: z.string().trim().min(1).max(64).regex(SKILL_NAME_PATTERN),
  description: z.string().trim().min(1),
}).passthrough();

interface FrontmatterResult {
  readonly data?: unknown;
  readonly body?: string;
  readonly error?: { readonly code: SkillDiagnosticCode; readonly message: string };
}

/**
 * Splits SKILL.md frontmatter and parses it with yaml's parseDocument. The raw
 * frontmatter is capped before parsing and alias expansion is capped during
 * toJS. Diagnostics are generic: they never echo frontmatter values.
 */
function parseFrontmatter(text: string, maxBytes: number): FrontmatterResult {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines[0] !== '---') {
    return {
      error: {
        code: 'invalid-frontmatter',
        message: 'SKILL.md must start with YAML frontmatter delimited by --- lines.',
      },
    };
  }
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '---') { end = index; break; }
  }
  if (end === -1) {
    return {
      error: {
        code: 'invalid-frontmatter',
        message: 'SKILL.md frontmatter has no closing --- delimiter.',
      },
    };
  }
  const raw = lines.slice(1, end).join('\n');
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    return {
      error: {
        code: 'frontmatter-too-large',
        message: 'Skill frontmatter exceeds the configured size limit.',
      },
    };
  }
  let document;
  try {
    document = parseDocument(raw, { prettyErrors: false, logLevel: 'silent' });
  } catch {
    return { error: { code: 'invalid-frontmatter', message: 'Skill frontmatter could not be parsed.' } };
  }
  if (document.errors.length > 0) {
    return { error: { code: 'invalid-frontmatter', message: 'Skill frontmatter could not be parsed.' } };
  }
  let data: unknown;
  try {
    data = document.toJS({ maxAliasCount: MAX_FRONTMATTER_ALIASES });
  } catch {
    return {
      error: {
        code: 'invalid-frontmatter',
        message: 'Skill frontmatter is too complex or exceeds the alias expansion limit.',
      },
    };
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return {
      error: {
        code: 'invalid-frontmatter',
        message: 'Skill frontmatter must be a YAML mapping.',
      },
    };
  }
  return { data, body: lines.slice(end + 1).join('\n').trim() };
}

interface ReadSkillResult {
  readonly record?: SkillRecord;
  readonly body?: string;
  readonly truncated?: boolean;
  readonly diagnostic?: SkillDiagnostic;
}

interface Limits {
  readonly maxSkillFileBytes: number;
  readonly maxFrontmatterBytes: number;
  readonly maxBodyBytes: number;
  readonly maxDescriptionChars: number;
}

function readSkillDefinition(
  directory: string,
  expectedName: string,
  source: SkillSource,
  label: string,
  precedence: number,
  limits: Limits,
): ReadSkillResult {
  const skillPath = join(directory, SKILL_FILE);
  let info;
  try {
    info = statSync(skillPath);
  } catch (error) {
    return { diagnostic: { code: 'skill-unreadable', path: skillPath, message: 'Cannot inspect ' + SKILL_FILE + ': ' + String(error) } };
  }
  if (!info.isFile()) {
    return { diagnostic: { code: 'skill-unreadable', path: skillPath, message: SKILL_FILE + ' is not a regular file.' } };
  }
  let canonicalSkillPath: string;
  try {
    canonicalSkillPath = realpathSync(skillPath);
  } catch (error) {
    return { diagnostic: { code: 'skill-unreadable', path: skillPath, message: 'Cannot resolve ' + SKILL_FILE + ': ' + String(error) } };
  }
  if (canonicalSkillPath !== directory && !canonicalSkillPath.startsWith(directory + sep)) {
    return {
      diagnostic: {
        code: 'skill-unreadable', path: skillPath,
        message: SKILL_FILE + ' resolves outside the skill directory and was ignored.',
      },
    };
  }
  if (info.size > limits.maxSkillFileBytes) {
    return {
      diagnostic: {
        code: 'skill-too-large', path: skillPath,
        message: SKILL_FILE + ' is ' + String(info.size) + ' bytes; limit is ' + String(limits.maxSkillFileBytes) + '.',
      },
    };
  }
  let buffer: Buffer;
  try {
    buffer = readFileSync(canonicalSkillPath);
  } catch (error) {
    return { diagnostic: { code: 'skill-unreadable', path: skillPath, message: 'Cannot read ' + SKILL_FILE + ': ' + String(error) } };
  }
  if (buffer.includes(0)) {
    return { diagnostic: { code: 'skill-binary', path: skillPath, message: SKILL_FILE + ' contains NUL bytes and was ignored.' } };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return { diagnostic: { code: 'skill-invalid-utf8', path: skillPath, message: SKILL_FILE + ' is not valid UTF-8.' } };
  }
  const parsed = parseFrontmatter(text, limits.maxFrontmatterBytes);
  if (parsed.error !== undefined) {
    return { diagnostic: { ...parsed.error, path: skillPath } };
  }
  const record = parsed.data as Record<string, unknown>;
  const rawName = record['name'];
  const rawDescription = record['description'];
  if (typeof rawName === 'string') {
    const candidate = rawName.trim();
    if (candidate.length === 0 || candidate.length > 64 || !SKILL_NAME_PATTERN.test(candidate)) {
      return {
        diagnostic: {
          code: 'invalid-skill-name', path: skillPath,
          message: 'Skill name must be 1-64 lowercase letters, digits or hyphens and must not start or end with a hyphen.',
        },
      };
    }
  }
  if (typeof rawDescription === 'string') {
    const candidate = rawDescription.trim();
    if (candidate !== '' && [...candidate].length > limits.maxDescriptionChars) {
      return {
        diagnostic: {
          code: 'description-too-long', path: skillPath,
          message: 'Skill description must be 1-' + String(limits.maxDescriptionChars) + ' characters.',
        },
      };
    }
  }
  const validated = SkillFrontmatterSchema.safeParse(parsed.data);
  if (!validated.success) {
    return {
      diagnostic: {
        code: 'invalid-frontmatter', path: skillPath,
        message: 'Frontmatter must define non-empty string name and description fields.',
      },
    };
  }
  const trimmedName = validated.data.name.trim();
  const collapsedDescription = validated.data.description.trim().replace(/\s+/g, ' ').trim();
  if (expectedName !== trimmedName) {
    return {
      diagnostic: {
        code: 'name-directory-mismatch', path: skillPath,
        message: 'Skill name "' + trimmedName + '" must match its directory name "' + expectedName + '".',
      },
    };
  }
  const body = truncateUtf8(parsed.body ?? '', limits.maxBodyBytes);
  return {
    record: {
      name: trimmedName, description: collapsedDescription, source,
      directory, skillPath: canonicalSkillPath, label, precedence,
    },
    body: body.text,
    truncated: body.truncated,
  };
}

interface ResourceCollection {
  readonly paths: readonly string[];
  readonly truncated: boolean;
}

function collectResources(directory: string, maxEntries: number): ResourceCollection {
  const paths: string[] = [];
  let truncated = false;
  const walk = (current: string, depth: number): void => {
    if (truncated || depth > 4) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      if (truncated) return;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const absolute = join(current, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const real = realpathSync(absolute);
          const inside = real === directory || real.startsWith(directory + sep);
          if (!inside) continue;
          const info = statSync(real);
          isDirectory = info.isDirectory();
          isFile = info.isFile();
        } catch {
          continue;
        }
      }
      if (isDirectory) {
        walk(absolute, depth + 1);
      } else if (isFile) {
        if (absolute === join(directory, SKILL_FILE)) continue;
        if (paths.length >= maxEntries) { truncated = true; return; }
        paths.push(toPosix(relativePath(directory, absolute)));
      }
    }
  };
  walk(directory, 0);
  paths.sort();
  return { paths, truncated };
}

interface ScanResult {
  readonly all: readonly SkillRecord[];
  readonly winners: readonly SkillRecord[];
  readonly conflicts: readonly SkillNameConflict[];
  readonly diagnostics: readonly SkillDiagnostic[];
}

interface NormalizedDirectory {
  readonly path: string;
  readonly source: SkillSource;
  readonly label: string;
  readonly precedence: number;
}

/**
 * Discovers skill metadata, loads bodies on demand and guards resource reads
 * inside the selected skill directory. Duplicate names resolve by source and
 * directory priority, with every shadowed candidate reported.
 */
export class SkillLibrary {
  readonly workspaceRoot: string;
  readonly #directories: readonly NormalizedDirectory[];
  readonly #maxSkills: number;
  readonly #maxBodyBytes: number;
  readonly #maxFrontmatterBytes: number;
  readonly #maxDescriptionChars: number;
  readonly #maxSkillFileBytes: number;
  readonly #maxResourceBytes: number;
  readonly #maxResourceEntries: number;
  readonly #activated = new Map<string, ActivatedSkill>();

  constructor(options: SkillsOptions) {
    let root: string;
    try {
      root = realpathSync(resolve(options.workspaceRoot));
    } catch {
      throw new ToolInputError('workspaceRoot does not exist or cannot be resolved.', ['workspaceRoot']);
    }
    if (!statSync(root).isDirectory()) throw new ToolInputError('workspaceRoot must be a directory.', ['workspaceRoot']);
    this.workspaceRoot = root;
    this.#maxBodyBytes = positive(options.maxBodyBytes, DEFAULT_MAX_BODY_BYTES, 'maxBodyBytes');
    this.#maxFrontmatterBytes = positive(options.maxFrontmatterBytes, DEFAULT_MAX_FRONTMATTER_BYTES, 'maxFrontmatterBytes');
    this.#maxDescriptionChars = positive(options.maxDescriptionChars, DEFAULT_MAX_DESCRIPTION_CHARS, 'maxDescriptionChars');
    this.#maxSkillFileBytes = positive(options.maxSkillFileBytes, DEFAULT_MAX_SKILL_FILE_BYTES, 'maxSkillFileBytes');
    this.#maxResourceBytes = positive(options.maxResourceBytes, DEFAULT_MAX_RESOURCE_BYTES, 'maxResourceBytes');
    this.#maxSkills = positive(options.maxSkills, DEFAULT_MAX_SKILLS, 'maxSkills');
    this.#maxResourceEntries = positive(options.maxResourceEntries, DEFAULT_MAX_RESOURCE_ENTRIES, 'maxResourceEntries');
    const maxDirectories = positive(options.maxSkillDirectories, DEFAULT_MAX_SKILL_DIRECTORIES, 'maxSkillDirectories');
    const configured = options.directories ?? [
      { path: join(root, '.agent', 'skills'), source: 'project' as const, label: '.agent/skills' },
      { path: join(root, '.agents', 'skills'), source: 'project' as const, label: '.agents/skills' },
    ];
    if (configured.length > maxDirectories) {
      throw new ToolInputError('Too many skill directories; limit is ' + String(maxDirectories) + '.', ['directories']);
    }
    const directories: NormalizedDirectory[] = [];
    const seen = new Set<string>();
    configured.forEach((entry, index) => {
      if (entry.path.trim() === '') throw new ToolInputError('Skill directory path must not be empty.', ['directories']);
      const source = assertSource(entry.source);
      const priority = entry.priority ?? SOURCE_PRIORITY[source];
      if (!Number.isFinite(priority)) throw new ToolInputError('Skill directory priority must be finite.', ['directories']);
      const absolute = isAbsolute(entry.path) ? resolve(entry.path) : resolve(root, entry.path);
      if (seen.has(absolute)) return;
      seen.add(absolute);
      directories.push({
        path: absolute,
        source,
        label: entry.label ?? entry.path,
        precedence: priority * 1_000_000 + index,
      });
    });
    this.#directories = directories;
  }

  get directories(): readonly { readonly path: string; readonly source: SkillSource; readonly label: string }[] {
    return this.#directories.map(entry => ({ path: entry.path, source: entry.source, label: entry.label }));
  }

  discover(): SkillDiscovery {
    const scan = this.#scan();
    return {
      catalog: scan.winners.map(record => ({
        name: record.name, description: record.description, source: record.source,
      })),
      records: scan.winners,
      conflicts: scan.conflicts,
      diagnostics: scan.diagnostics,
    };
  }

  /** Metadata-only catalog; never includes skill bodies. */
  renderCatalog(): string {
    const scan = this.#scan();
    if (scan.winners.length === 0) return '';
    const lines = [
      'Available skills (metadata only; load one with the skill tool when its instructions are needed):',
    ];
    for (const record of scan.winners) {
      lines.push('- ' + record.name + ' (' + record.source + '): ' + record.description);
    }
    return lines.join('\n');
  }

  activated(): readonly ActivatedSkill[] {
    return [...this.#activated.values()];
  }

  resolve(name: string, source?: SkillSource): SkillRecord {
    const scan = this.#scan();
    const candidates = scan.all.filter(record => record.name === name && (source === undefined || record.source === source));
    if (candidates.length === 0) {
      const available = scan.all.filter(record => record.name === name);
      const suffix = source === undefined || available.length === 0
        ? ''
        : ' It exists in source(s): ' + [...new Set(available.map(record => record.source))].join(', ') + '.';
      throw new SkillError('SKILL_NOT_FOUND', 'Unknown skill "' + name + '".' + suffix);
    }
    let winner = candidates[0]!;
    for (const candidate of candidates) {
      if (candidate.precedence > winner.precedence) winner = candidate;
    }
    return winner;
  }

  load(name: string, options: LoadSkillOptions = {}): ActivatedSkill {
    const skill = this.#readActivation(name, options);
    this.#activated.set(skill.source + ':' + skill.name, skill);
    return skill;
  }

  /** Read and validate the whole selection before the host admits a request.
   * Publishing performs no I/O, so no prefix survives a bad later selection. */
  prepareActivation(names: readonly string[]): () => void {
    const selected = [...new Set(names)].map(name => this.#readActivation(name, {}));
    return () => {
      for (const skill of selected) this.#activated.set(skill.source + ':' + skill.name, skill);
    };
  }

  #readActivation(name: string, options: LoadSkillOptions): ActivatedSkill {
    this.#throwIfAborted(options.signal);
    const record = this.resolve(name, options.source);
    const limits: Limits = {
      maxSkillFileBytes: this.#maxSkillFileBytes,
      maxFrontmatterBytes: this.#maxFrontmatterBytes,
      maxBodyBytes: this.#maxBodyBytes,
      maxDescriptionChars: this.#maxDescriptionChars,
    };
    const result = readSkillDefinition(record.directory, record.name, record.source, record.label, record.precedence, limits);
    if (result.record === undefined || result.body === undefined) {
      throw new SkillError(
        'SKILL_INVALID',
        result.diagnostic?.message ?? 'Skill definition is no longer valid.',
        result.diagnostic?.path ?? record.skillPath,
      );
    }
    this.#throwIfAborted(options.signal);
    const resources = collectResources(record.directory, this.#maxResourceEntries);
    const activated: ActivatedSkill = {
      name: result.record.name,
      description: result.record.description,
      source: result.record.source,
      directory: record.directory,
      skillPath: record.skillPath,
      body: result.body,
      truncated: result.truncated ?? false,
      resources: resources.paths,
      resourcesTruncated: resources.truncated,
    };
    return activated;
  }

  deactivate(name: string, source?: SkillSource): boolean {
    if (source !== undefined) return this.#activated.delete(source + ':' + name);
    let removed = false;
    for (const key of [...this.#activated.keys()]) {
      if (key.endsWith(':' + name)) {
        this.#activated.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  readResource(name: string, resourcePath: string, options: ReadSkillResourceOptions = {}): SkillResource {
    this.#throwIfAborted(options.signal);
    const record = this.resolve(name, options.source);
    if (resourcePath.trim() === '') throw new SkillError('RESOURCE_INVALID', 'Resource path must not be empty.');
    if (resourcePath.length > 4096) throw new SkillError('RESOURCE_INVALID', 'Resource path is too long.');
    if (resourcePath.includes('\0')) throw new SkillError('RESOURCE_INVALID', 'Resource path must not contain NUL bytes.');
    if (isAbsolute(resourcePath)) throw new SkillError('RESOURCE_INVALID', 'Resource path must be relative to the skill directory.');
    let guard: PathGuard;
    try {
      guard = new PathGuard(record.directory);
    } catch (error) {
      throw new SkillError('RESOURCE_INVALID', 'Skill directory cannot be opened: ' + String(error));
    }
    let canonical: string;
    try {
      canonical = guard.resolve(resourcePath);
    } catch (error) {
      throw new SkillError(
        'RESOURCE_INVALID',
        'Resource path is outside the skill directory: ' + (error instanceof Error ? error.message : String(error)),
      );
    }
    let info;
    try {
      info = statSync(canonical);
    } catch (error) {
      throw new SkillError('RESOURCE_NOT_FOUND', 'Cannot read resource: ' + String(error), canonical);
    }
    if (!info.isFile()) throw new SkillError('RESOURCE_INVALID', 'Resource path is not a regular file.', canonical);
    if (info.size > this.#maxResourceBytes) {
      throw new SkillError(
        'RESOURCE_TOO_LARGE',
        'Resource is ' + String(info.size) + ' bytes; limit is ' + String(this.#maxResourceBytes) + '.',
        canonical,
      );
    }
    let buffer: Buffer;
    try {
      buffer = readFileSync(canonical);
    } catch (error) {
      throw new SkillError('RESOURCE_NOT_FOUND', 'Cannot read resource: ' + String(error), canonical);
    }
    if (buffer.includes(0)) throw new SkillError('RESOURCE_BINARY', 'Resource appears to be binary (contains NUL bytes).', canonical);
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      throw new SkillError('RESOURCE_INVALID', 'Resource is not valid UTF-8.', canonical);
    }
    this.#throwIfAborted(options.signal);
    return {
      skill: record.name,
      source: record.source,
      directory: record.directory,
      path: toPosix(relativePath(record.directory, canonical)),
      content,
      bytes: buffer.length,
    };
  }

  #throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted === true) throw new SkillError('CANCELLED', 'Skill loading was cancelled.');
  }

  #scan(): ScanResult {
    const diagnostics: SkillDiagnostic[] = [];
    const all: SkillRecord[] = [];
    const seenDirectories = new Set<string>();
    for (const directory of this.#directories) {
      if (all.length >= this.#maxSkills) {
        diagnostics.push({
          code: 'skill-limit-reached', path: directory.path,
          message: 'Skill limit reached; later directories were not scanned.',
        });
        break;
      }
      let canonical: string;
      try {
        canonical = realpathSync(directory.path);
      } catch (error) {
        const code = errnoCode(error) === 'ENOENT' ? 'skill-directory-missing' : 'skill-directory-invalid';
        diagnostics.push({ code, path: directory.path, message: 'Cannot resolve skill directory: ' + String(error) });
        continue;
      }
      let info;
      try {
        info = statSync(canonical);
      } catch (error) {
        diagnostics.push({ code: 'skill-directory-invalid', path: directory.path, message: 'Cannot inspect skill directory: ' + String(error) });
        continue;
      }
      if (!info.isDirectory()) {
        diagnostics.push({ code: 'skill-directory-invalid', path: directory.path, message: 'Skill directory path is not a directory.' });
        continue;
      }
      if (seenDirectories.has(canonical)) {
        diagnostics.push({ code: 'duplicate-skill-directory', path: directory.path, message: 'Skill directory was configured more than once and was skipped.' });
        continue;
      }
      seenDirectories.add(canonical);
      let entries;
      try {
        entries = readdirSync(canonical, { withFileTypes: true });
      } catch (error) {
        diagnostics.push({ code: 'skill-directory-invalid', path: canonical, message: 'Cannot list skill directory: ' + String(error) });
        continue;
      }
      entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
      for (const entry of entries) {
        if (all.length >= this.#maxSkills) {
          diagnostics.push({
            code: 'skill-limit-reached', path: canonical,
            message: 'Skill limit reached; remaining entries were not scanned.',
          });
          break;
        }
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        let directoryPath = join(canonical, entry.name);
        let isDirectory = entry.isDirectory();
        if (entry.isSymbolicLink()) {
          try {
            const real = realpathSync(directoryPath);
            if (!statSync(real).isDirectory()) continue;
            directoryPath = real;
            isDirectory = true;
          } catch {
            continue;
          }
        }
        if (!isDirectory) continue;
        const limits: Limits = {
          maxSkillFileBytes: this.#maxSkillFileBytes,
          maxFrontmatterBytes: this.#maxFrontmatterBytes,
          maxBodyBytes: this.#maxBodyBytes,
          maxDescriptionChars: this.#maxDescriptionChars,
        };
        const result = readSkillDefinition(directoryPath, entry.name, directory.source, directory.label, directory.precedence, limits);
        if (result.diagnostic !== undefined) {
          diagnostics.push(result.diagnostic);
          continue;
        }
        if (result.record === undefined) continue;
        all.push(result.record);
        if (result.truncated === true) {
          diagnostics.push({
            code: 'skill-body-truncated', path: result.record.skillPath,
            message: 'Skill body exceeds ' + String(this.#maxBodyBytes) + ' bytes and will be truncated.',
          });
        }
      }
    }

    const byName = new Map<string, SkillRecord[]>();
    for (const record of all) {
      const list = byName.get(record.name);
      if (list === undefined) byName.set(record.name, [record]);
      else list.push(record);
    }
    const winners: SkillRecord[] = [];
    const conflicts: SkillNameConflict[] = [];
    for (const [name, records] of byName) {
      records.sort((left, right) => right.precedence - left.precedence);
      const winner = records[0]!;
      winners.push(winner);
      if (records.length > 1) {
        conflicts.push({
          name,
          winner: { source: winner.source, label: winner.label },
          shadowed: records.slice(1).map(record => ({ source: record.source, label: record.label })),
        });
        diagnostics.push({
          code: 'duplicate-skill-name',
          path: winner.skillPath,
          message: 'Skill "' + name + '" is defined ' + String(records.length) + ' times; using ' + winner.source
            + ' (' + winner.label + '), shadowing ' + records.slice(1).map(record => record.source + ' (' + record.label + ')').join(', ') + '.',
        });
      }
    }
    winners.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    conflicts.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    return { all, winners, conflicts, diagnostics };
  }
}

function positive(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new ToolInputError(name + ' must be a positive integer.', [name]);
  }
  return resolved;
}

export function createSkillLibrary(options: SkillsOptions): SkillLibrary {
  return new SkillLibrary(options);
}
