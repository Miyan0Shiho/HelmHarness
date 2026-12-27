import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { accessSync, constants, mkdirSync, realpathSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import * as nodePty from 'node-pty';
// Pinned package API: the per-invocation builder avoids SandboxManager's global
// mutable configuration and proxy state crossing session/approval boundaries.
import { wrapCommandWithSandboxMacOS } from '@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js';
import { assertExecutionPolicyPaths, executionEnvironment, type ExecutionPolicySnapshot } from './policy.ts';
import { windowsCommand } from './windows-command.ts';

export interface ExecutionRequest {
  readonly command: string;
  readonly cwd: string;
  readonly shellPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly policy: ExecutionPolicySnapshot;
  readonly pty?: boolean;
  readonly cols?: number;
  readonly rows?: number;
  readonly ignoreStdin?: boolean;
}

export type ExecutionHandle =
  | { readonly kind: 'pipe'; readonly child: ChildProcess; readonly pid: number | null }
  | { readonly kind: 'pty'; readonly terminal: nodePty.IPty; readonly pid: number };

const ownedGroups = new WeakMap<ExecutionHandle, Set<number>>();
const runningWindowsTerminals = new WeakSet<ExecutionHandle>();

type WindowsTerminal = nodePty.IPty & {
  _agent?: {
    _conoutSocketWorker?: { dispose(): void };
    inSocket?: { destroy(): void };
    outSocket?: Socket;
    readonly exitCode?: number;
  };
};

// In node-pty 1.1.0 the ConPTY DLL reports the native exit separately
// from the public onExit, which waits for the output relay's socket close.
// A killed command can leave that pipe open indefinitely. Only after the
// owned native handle has signalled exit, let pending output drain and
// release a stalled relay. Never infer process death from elapsed time.
function drainKilledWindowsTerminal(terminal: WindowsTerminal): void {
  const agent = terminal._agent;
  const socket = agent?.outSocket;
  if (!agent || !socket || socket.destroyed) return;
  let previous: number | undefined;
  const timer = setInterval(() => {
    if (typeof agent.exitCode !== 'number' || socket.readableLength !== 0) {
      previous = undefined;
      return;
    }
    if (socket.bytesRead === previous) {
      clearInterval(timer);
      socket.destroy();
      return;
    }
    previous = socket.bytesRead;
  }, 200);
  timer.unref();
  socket.once('close', () => clearInterval(timer));
}

// node-pty 1.1.0 leaves the ConPTY output worker listening after a normal
// shell exit. Its DLL kill() path disposes the worker only on more data.
// Output has already drained here, so release only this terminal's worker.
function disposeWindowsTerminal(windows: WindowsTerminal): void {
  windows._agent?.inSocket?.destroy();
  windows._agent?._conoutSocketWorker?.dispose();
}

function initializeWindowsTerminal(terminal: nodePty.IPty): void {
  // The bundled ConPTY asks for primary device attributes before starting
  // the shell. We have no terminal emulator. Reply once, only to its startup
  // prefix, never to subsequent application-controlled terminal output.
  const query = '\x1b[1t\x1b[c';
  let prefix = '';
  const startup = terminal.onData(chunk => {
    prefix += chunk.slice(0, query.length - prefix.length);
    if (prefix.length < query.length && query.startsWith(prefix)) return;
    startup.dispose();
    if (prefix === query) terminal.write('\x1b[?1;2c');
  });
}

/** Interactive shells can create additional job-control process groups. Record
 * descendant groups before the first signal, so the shell exiting on TERM does
 * not hide a still-running job from the subsequent KILL/exit cleanup. */
function executionGroups(handle: ExecutionHandle): Set<number> {
  let groups = ownedGroups.get(handle);
  if (groups === undefined) {
    groups = new Set(handle.pid === null ? [] : [handle.pid]);
    ownedGroups.set(handle, groups);
  }
  if (handle.pid === null || process.platform === 'win32') return groups;
  const snapshot = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], {
    env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 1000, maxBuffer: 4 * 1024 * 1024,
  });
  if (snapshot.status !== 0) return groups;
  const rows = snapshot.stdout.trim().split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/u.exec(line);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), group: Number(match[3]) }] : [];
  });
  const descendants = new Set([handle.pid]);
  for (;;) {
    const before = descendants.size;
    for (const row of rows) if (descendants.has(row.parent)) descendants.add(row.pid);
    if (descendants.size === before) break;
  }
  for (const row of rows) {
    // Never add a group belonging to the host; owned job groups have their
    // leader in this execution's descendant tree (or equal its leader pid).
    if (descendants.has(row.pid) && descendants.has(row.group)) groups.add(row.group);
  }
  return groups;
}

export function validateTerminalSize(cols: number, rows: number): void {
  if (!Number.isInteger(cols) || cols < 1 || cols > 1000 || !Number.isInteger(rows) || rows < 1 || rows > 1000) {
    throw new Error('Terminal cols and rows must be integers between 1 and 1000.');
  }
}

export function sandboxAvailable(): boolean {
  if (process.platform !== 'darwin') return false;
  try { accessSync('/usr/bin/sandbox-exec', constants.X_OK); return true; } catch { return false; }
}

function requiresSandbox(policy: ExecutionPolicySnapshot): boolean {
  return policy.explicit || policy.mode !== 'full-access' || policy.network === 'off' || policy.protectedPaths.length > 0;
}

/** Preflight before allocating a task log. launchExecution also checks this
 * and validates all execution paths immediately before launching. */
export function assertExecutionBackend(policy: ExecutionPolicySnapshot): void {
  if (requiresSandbox(policy) && !sandboxAvailable()) {
    throw new Error('OS sandbox unavailable: this execution policy requires macOS sandbox-exec. Execution refused.');
  }
}

function executionCommand(request: ExecutionRequest): { file: string; args: string[]; scratchTmp?: string | undefined } {
  const policy = request.policy;
  assertExecutionPolicyPaths(policy);
  const path = relative(policy.workspace, request.cwd);
  if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) {
    throw new Error('Execution cwd escapes the policy workspace.');
  }
  if (!requiresSandbox(policy)) return { file: request.shellPath, args: ['-c', request.command] };
  assertExecutionBackend(policy);
  // Isolated per-workspace TMPDIR so dev tools (pytest, cargo, gcc, npm, git commit)
  // can write temp files in workspace-write mode without exposing sibling /tmp directories.
  const scratchTmp = join(
    realpathSync(tmpdir()),
    'helmharness-sandbox-tmp',
    createHash('sha256').update(policy.workspace).digest('hex').slice(0, 16),
  );
  if (policy.mode === 'workspace-write') {
    mkdirSync(scratchTmp, { recursive: true, mode: 0o700 });
  }
  // Anchor .git/hooks and .git/config denies explicitly to policy.workspace (fixes upstream
  // macGetMandatoryDenyEntries anchoring to the server's process.cwd()).
  const workspaceGitDeny = [
    join(policy.workspace, '.git', 'hooks'),
    join(policy.workspace, '.git', 'config'),
  ];
  // Literal host paths remain literal even when names contain glob syntax. The
  // global credential patterns also cover dotenv files created after approval.
  const credentialPatterns = ['/**/.env', '/**/.env.*', '/**/.helmharness'];
  const writeRoots = policy.mode === 'full-access'
    ? ['/']
    : policy.mode === 'workspace-write'
      ? [policy.workspace, scratchTmp]
      : [];
  const wrapped = wrapCommandWithSandboxMacOS({
    command: request.command,
    commandId: randomUUID(),
    needsNetworkRestriction: policy.network === 'off',
    readConfig: { denyOnly: credentialPatterns, literalDenyOnly: [...policy.protectedPaths] },
    writeConfig: {
      allowOnly: [],
      literalAllowOnly: writeRoots,
      denyWithinAllow: credentialPatterns,
      literalDenyWithinAllow: [...policy.protectedPaths, ...workspaceGitDeny],
    },
    allowPty: request.pty === true,
    allowUnixSockets: [],
    allowAllUnixSockets: false,
    allowLocalBinding: policy.network === 'on',
    allowGitConfig: false,
    binShell: request.shellPath,
  });
  // exec preserves the process group/session leader created by spawn/forkpty.
  return { file: '/bin/sh', args: ['-c', 'exec ' + wrapped], scratchTmp: policy.mode === 'workspace-write' ? scratchTmp : undefined };
}

/** The sole process startup path for foreground shell and background tasks.
 * Policy is already immutable; configuration changes cannot upgrade approvals. */
export function launchExecution(request: ExecutionRequest): ExecutionHandle {
  request = { ...request, cwd: realpathSync(request.cwd) };
  const executable = executionCommand(request);
  const environment = executionEnvironment(request.environment, true);
  if (executable.scratchTmp !== undefined) {
    environment.TMPDIR = executable.scratchTmp;
    environment.TMP = executable.scratchTmp;
    environment.TEMP = executable.scratchTmp;
  }
  const launch = process.platform === 'win32'
    ? windowsCommand(request.cwd, executable.file, request.command, environment, request.policy.workspace)
    : { ...executable, cwd: request.cwd, env: environment };
  if (request.pty === true) {
    const cols = request.cols ?? 80;
    const rows = request.rows ?? 24;
    validateTerminalSize(cols, rows);
    let terminal: nodePty.IPty;
    try {
      terminal = nodePty.spawn(launch.file, launch.args, {
        name: 'xterm-256color', cols, rows, cwd: launch.cwd, env: launch.env,
        ...(process.platform === 'win32' ? { useConpty: true, useConptyDll: true } : {}),
      });
    } catch (error) {
      throw new Error('PTY allocation failed; check the node-pty native helper installation: ' +
        (error instanceof Error ? error.message : String(error)));
    }
    const handle = { kind: 'pty' as const, terminal, pid: terminal.pid };
    if (process.platform === 'win32') {
      initializeWindowsTerminal(terminal);
      runningWindowsTerminals.add(handle);
      terminal.onExit(() => {
        runningWindowsTerminals.delete(handle);
        disposeWindowsTerminal(terminal);
      });
    }
    return handle;
  }
  const child = spawn(launch.file, launch.args, {
    cwd: launch.cwd, env: launch.env, detached: process.platform !== 'win32', windowsHide: true,
    stdio: [request.ignoreStdin === true ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  return { kind: 'pipe', child, pid: child.pid ?? null };
}

/** A terminal or shell owns its process group, including ordinary background
 * children. Always address the group; killing only the shell leaks children. */
export function killExecutionGroup(handle: ExecutionHandle, signal: NodeJS.Signals): void {
  if (handle.pid === null) return;
  if (process.platform === 'win32') {
    // The supervisor is the sole owner of the kill-on-close job. Never signal
    // an exited PID, which Windows may already have assigned to another task.
    if (handle.kind === 'pipe') {
      if (handle.child.exitCode === null && handle.child.signalCode === null && !handle.child.killed) {
        handle.child.kill('SIGKILL');
      }
    } else if (runningWindowsTerminals.delete(handle)) {
      handle.terminal.kill();
      drainKilledWindowsTerminal(handle.terminal);
    }
    return;
  }
  for (const group of executionGroups(handle)) {
    try { process.kill(-group, signal); } catch { /* A group may already have exited. */ }
  }
  try {
    process.kill(handle.pid, signal);
  } catch {
    try {
      if (handle.kind === 'pty') handle.terminal.kill(signal);
      else handle.child.kill(signal);
    } catch { /* The group has already gone. */ }
  }
}
