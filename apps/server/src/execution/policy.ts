import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { systemDirectory } from './host-process.ts';

export type ExecutionMode = 'read-only' | 'workspace-write' | 'full-access';
export type ExecutionNetwork = 'off' | 'on';

/** Host configuration. Tool input deliberately has no field that can change this. */
export interface ExecutionPolicy {
  readonly mode: ExecutionMode;
  readonly network: ExecutionNetwork;
  readonly protectedPaths?: readonly string[];
}

export interface ExecutionPolicySnapshot {
  readonly mode: ExecutionMode;
  readonly network: ExecutionNetwork;
  readonly workspace: string;
  readonly protectedPaths: readonly string[];
  /** Legacy callers that omit policy retain their explicitly approved local execution. */
  readonly explicit: boolean;
  readonly workspaceDevice: number;
  readonly workspaceInode: number;
}

/** Resolve an existing ancestor without reading file contents. Preserve missing suffixes. */
function canonicalPath(path: string): string {
  const suffix: string[] = [];
  let current = path;
  for (;;) {
    try {
      lstatSync(current);
      return join(realpathSync(current), ...suffix.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      suffix.push(basename(current));
      current = parent;
    }
  }
}

/** Construct once per registry, before prepare/approval. No mutable config survives. */
export function snapshotExecutionPolicy(
  workspace: string,
  policy?: ExecutionPolicy,
  protectedPaths: readonly string[] = [],
): ExecutionPolicySnapshot {
  const mode = policy?.mode ?? 'full-access';
  const network = policy?.network ?? 'on';
  if (!['read-only', 'workspace-write', 'full-access'].includes(mode)) {
    throw new Error('Unknown execution mode: ' + String(mode));
  }
  if (network !== 'off' && network !== 'on') throw new Error('Execution network must be off or on.');
  const root = realpathSync(resolve(workspace));
  const rootInfo = statSync(root);
  if (!rootInfo.isDirectory()) throw new Error('Execution workspace must be a directory.');
  const paths = new Set<string>();
  for (const entry of [...protectedPaths, ...(policy?.protectedPaths ?? [])]) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.includes('\0')) {
      throw new Error('Protected execution paths must be non-empty paths without NUL bytes.');
    }
    const absolute = isAbsolute(entry) ? resolve(entry) : resolve(root, entry);
    paths.add(absolute);
    paths.add(canonicalPath(absolute));
  }
  return Object.freeze({
    mode, network, workspace: root, protectedPaths: Object.freeze([...paths]), explicit: policy !== undefined,
    workspaceDevice: rootInfo.dev, workspaceInode: rootInfo.ino,
  });
}

/** Paths can change on disk while approval is pending. Do not allow an old
 * lexical permission to follow a newly substituted workspace/protected link. */
export function assertExecutionPolicyPaths(policy: ExecutionPolicySnapshot): void {
  const rootInfo = statSync(policy.workspace);
  if (!rootInfo.isDirectory() || rootInfo.dev !== policy.workspaceDevice || rootInfo.ino !== policy.workspaceInode ||
      realpathSync(policy.workspace) !== policy.workspace) {
    throw new Error('Execution workspace changed since policy creation; create a new session policy.');
  }
  for (const protectedPath of policy.protectedPaths) {
    if (!policy.protectedPaths.includes(canonicalPath(protectedPath))) {
      throw new Error('A protected execution path changed since policy creation; execution refused.');
    }
  }
}

const REQUIRED_ENV = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP',
  'LANG', 'LANGUAGE', 'TZ', 'TERM', 'COLORTERM', 'NO_COLOR', 'CLICOLOR',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT',
  // Common developer toolchain paths (credentials remain strictly filtered by CREDENTIAL_NAME)
  'NVM_DIR', 'PYENV_ROOT', 'GOPATH', 'GOMODCACHE', 'CARGO_HOME', 'RUSTUP_HOME',
  'VIRTUAL_ENV', 'CONDA_PREFIX', 'PNPM_HOME', 'HOMEBREW_PREFIX', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
]);
const CREDENTIAL_NAME = /(?:API[_-]?KEY|AUTH|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE[_-]?KEY|COOKIE)/iu;
const LOADER_ENV = /^(?:LD_|DYLD_|NODE_OPTIONS$|BASH_ENV$|ENV$|ZDOTDIR$)/u;

/** Ambient server configuration never becomes a child's environment. Explicit
 * caller-supplied variables are declarations of needed values, except secrets. */
export function executionEnvironment(
  source: NodeJS.ProcessEnv,
  explicit = false,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    const name = process.platform === 'win32' ? key.toUpperCase() : key;
    if (value === undefined || CREDENTIAL_NAME.test(key) || LOADER_ENV.test(name)) continue;
    // Windows commonly spells this "Path". Node sorts names before
    // spawning and keeps only the first case-insensitive match.
    if (name === 'PATH') {
      if (key === 'PATH' || environment.PATH === undefined) environment.PATH = value;
    } else if (explicit || REQUIRED_ENV.has(key.toUpperCase()) || /^LC_[A-Z_]+$/u.test(key)) {
      environment[key] = value;
    }
  }
  environment.PATH ??= process.platform === 'win32'
    ? systemDirectory
    : '/usr/bin:/bin:/usr/sbin:/sbin';
  return environment;
}

export function describeExecutionPolicy(policy: ExecutionPolicySnapshot): string {
  return policy.mode + '; network ' + policy.network;
}
