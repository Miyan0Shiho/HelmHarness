import { spawnSync, type ChildProcess } from 'node:child_process';
import { win32 } from 'node:path';

// Never ask CreateProcess to search a session's working directory for these
// host executables. Only use the system installation of Git for Windows.
function hostRoot(value: string | undefined, fallback: string): string {
  return value && /^[a-z]:[\\/]/iu.test(value) ? value : fallback;
}

export const programFiles = hostRoot(process.env.ProgramW6432 ?? process.env.ProgramFiles, 'C:\\Program Files');
const systemRoot = hostRoot(process.env.SystemRoot, 'C:\\Windows');
export const systemDirectory = win32.join(systemRoot, 'System32');
export const hostGit = process.platform === 'win32' ? win32.join(programFiles, 'Git', 'cmd', 'git.exe') : 'git';

/** Windows has no negative-pid signal. Only act while the owned handle
 * still represents a running child. Never look up an exited PID again. */
export function stopWindowsProcessTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null || child.killed) return;
  const stopped = spawnSync(win32.join(systemDirectory, 'taskkill.exe'), ['/T', '/F', '/PID', String(child.pid)], {
    windowsHide: true, timeout: 1500, stdio: 'ignore', cwd: systemDirectory,
    env: { SystemRoot: systemRoot, PATH: systemDirectory },
  });
  if (stopped.status !== 0) {
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  }
}
