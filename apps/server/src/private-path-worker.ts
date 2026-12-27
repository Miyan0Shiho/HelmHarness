import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { dirname, join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';

/** Only invoked by private-path.ts. No listener, socket name or shared disk
 * mailbox. One caller blocks until its own bounded acknowledgement arrives. */
const { program, systemDirectory } = workerData as { program: string; systemDirectory: string };
const root = dirname(systemDirectory);
const executable = join(systemDirectory, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

interface Request {
  readonly id: string;
  readonly request: string;
  readonly state: Int32Array;
}

let child: ChildProcessWithoutNullStreams | undefined;
let pending: Request | undefined;
let reply = '';
let timer: NodeJS.Timeout | undefined;

function complete(state: Int32Array, accepted: boolean): void {
  Atomics.store(state, 0, accepted ? 1 : -1);
  Atomics.notify(state, 0);
}

function retire(helper: ChildProcessWithoutNullStreams): void {
  if (helper !== child) return;
  child = undefined;
  clearTimeout(timer);
  if (pending) complete(pending.state, false);
  pending = undefined;
  reply = '';
  helper.stdin.destroy();
  if (helper.exitCode === null && helper.signalCode === null) {
    try { helper.kill(); } catch { /* Closed stdin also terminates the read loop. */ }
  }
}

function start(): ChildProcessWithoutNullStreams {
  const helper = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', program], {
    cwd: systemDirectory, windowsHide: true, stdio: 'pipe',
    env: { SystemRoot: root, WINDIR: root },
  });
  for (const stream of [helper, helper.stdin, helper.stdout, helper.stderr]) {
    stream.on('error', () => retire(helper));
  }
  helper.once('exit', () => retire(helper));
  helper.stderr.resume();
  helper.stdout.on('data', (data: Buffer) => {
    if (helper !== child) return;
    if (!pending || reply.length + data.byteLength > 64) return retire(helper);
    reply += data.toString('latin1');
    if (!reply.includes('\n')) return;
    const confirmed = reply === 'confirmed ' + pending.id + '\r\n';
    if (!confirmed && reply !== 'rejected ' + pending.id + '\r\n') return retire(helper);
    clearTimeout(timer);
    complete(pending.state, confirmed);
    pending = undefined;
    reply = '';
    // Keep a burst of operations cheap. An idle application retains no
    // PowerShell process, and closing the worker also closes the input pipe.
    timer = setTimeout(() => retire(helper), 3_000);
  });
  return helper;
}

parentPort!.on('message', (input: Request) => {
  if (pending) return complete(input.state, false);
  clearTimeout(timer);
  try {
    const helper = child ??= start();
    pending = input;
    timer = setTimeout(() => retire(helper), 12_000);
    helper.stdin.write(input.request, 'ascii');
  } catch {
    if (child) retire(child);
    else complete(input.state, false);
  }
});
