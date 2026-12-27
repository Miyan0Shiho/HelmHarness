import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { systemDirectory } from '../src/execution/host-process.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

const workerUrl = new URL('../src/private-path-worker.ts', import.meta.url);
const fixture = String.raw`
while (($line = [System.Console]::ReadLine()) -ne $null) {
  $request = $line.Split('|')
  if ($request[0] -eq 'stale') { [System.Console]::WriteLine('confirmed other'); continue }
  if ($request[0] -eq 'stall') { [System.Threading.Thread]::Sleep(30000) }
  $file = [System.Text.Encoding]::Unicode.GetString([System.Convert]::FromBase64String($request[1]))
  [System.IO.File]::WriteAllText($file, [string]$PID)
  [System.Console]::WriteLine('confirmed ' + $request[0])
}
`;

async function assertStopped(pid: number): Promise<void> {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
      return;
    }
    await delay(50);
  }
  assert.fail('A private permission helper survived its owner.');
}

if (process.platform === 'win32') {
  test('private ACL transport rejects stale and timed-out replies and restarts with a fresh process', async () => {
    const { workspace } = createTestWorkspace();
    const marker = join(workspace, 'owned.pid');
    const verifier = new Worker(workerUrl, { env: {}, execArgv: [], workerData: { systemDirectory, program: fixture } });
    const request = (id: string): number => {
      const state = new Int32Array(new SharedArrayBuffer(4));
      const request = id + '|' + Buffer.from(marker, 'utf16le').toString('base64') + '\n';
      verifier.postMessage({ id, state, request });
      assert.notEqual(Atomics.wait(state, 0, 0, 16_000), 'timed-out');
      return Atomics.load(state, 0);
    };
    try {
      assert.equal(request('first'), 1);
      const first = Number(readFileSync(marker, 'utf8'));
      assert.equal(request('stale'), -1);
      await assertStopped(first);
      assert.equal(request('next'), 1);
      const next = Number(readFileSync(marker, 'utf8'));
      assert.equal(request('stall'), -1);
      await assertStopped(next);
      assert.equal(request('final'), 1);
      await assertStopped(Number(readFileSync(marker, 'utf8')));
    } finally {
      await verifier.terminate();
    }
  });

  test('a private ACL transport loses its input pipe and exits when its Node owner exits immediately', async () => {
    const { workspace } = createTestWorkspace();
    const marker = join(workspace, 'owner.pid');
    const source = [
      'import { Worker } from "node:worker_threads";',
      'const workerData = JSON.parse(process.argv[1]);',
      'const worker = new Worker(new URL(process.argv[2]), {env:{},execArgv:[],workerData});',
      'const state = new Int32Array(new SharedArrayBuffer(4));',
      'const request = "exit|" + Buffer.from(process.argv[3], "utf16le").toString("base64") + "\\n";',
      'worker.postMessage({id:"exit",state,request});',
      'Atomics.wait(state,0,0,15000);',
      'process.exit(Atomics.load(state,0) === 1 ? 0 : 1);',
    ].join('\n');
    execFileSync(process.execPath, [
      '--input-type=module', '-e', source, JSON.stringify({ systemDirectory, program: fixture }), workerUrl.href, marker,
    ], { windowsHide: true, timeout: 20_000, env: { SystemRoot: process.env.SystemRoot } });
    await assertStopped(Number(readFileSync(marker, 'utf8')));
  });
}
