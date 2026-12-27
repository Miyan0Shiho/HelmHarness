import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonObject, PreparedToolCall, ToolExecutionContext } from '@helmharness/runtime';
import type { LocalToolRegistry } from '../src/tools/local-tools.ts';

export interface TestWorkspace {
  readonly root: string;
  readonly workspace: string;
  readonly protectedDir: string;
}

const directories: string[] = [];
let callSequence = 0;

export function createTestWorkspace(): TestWorkspace {
  const root = mkdtempSync(join(tmpdir(), 'helmharness-tools-'));
  directories.push(root);
  const workspace = join(root, 'workspace');
  const protectedDir = join(root, 'service-data');
  mkdirSync(workspace);
  mkdirSync(protectedDir);
  return { root, workspace, protectedDir };
}

export function cleanupTestWorkspaces(): void {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
}

export function context(toolCallId: string, signal: AbortSignal = new AbortController().signal): ToolExecutionContext {
  return { runId: 'run_1', sessionId: 'ses_1', toolCallId, signal };
}

export async function prepare(
  registry: LocalToolRegistry,
  name: string,
  input: JsonObject,
): Promise<PreparedToolCall> {
  const id = 'call_' + String(++callSequence);
  return registry.prepare({ id, name, argumentsJson: JSON.stringify(input) }, input);
}

export async function callTool(
  registry: LocalToolRegistry,
  name: string,
  input: JsonObject,
  signal: AbortSignal = new AbortController().signal,
): Promise<{ content: string; isError: boolean }> {
  const prepared = await prepare(registry, name, input);
  return registry.execute(prepared, context(prepared.call.id, signal));
}

export function noTemporaryFiles(directory: string): boolean {
  return readdirSync(directory).every(name => !name.endsWith('.tmp'));
}

/** MSYS $! is not a Windows PID, and its temporary fork process gets
 * replaced at exec. Have the actual long-lived child publish its native
 * PID, then keep that shell alive with wait until we clean up the job. */
export function startBackgroundSleep(label = '', posixCommand = 'sleep 30'): string {
  if (process.platform !== 'win32') return posixCommand + ' & echo ' + label + '$!';
  return [
    '/bin/sh -c \'trap "" HUP TERM; read -r pid < /proc/$$/winpid; echo "$pid" > child.pid; sleep 30 & wait\' >/dev/null 2>&1 &',
    'job=$!; while [ ! -s child.pid ] && kill -0 "$job" 2>/dev/null; do sleep .01; done;',
    'read -r native < child.pid || exit 9; echo ' + label + '$native',
  ].join(' ');
}

export async function waitUntilDead(pid: number, attempts = 100): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      return true;
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 20));
  }
  return false;
}

export async function waitUntil(
  check: () => Promise<boolean> | boolean,
  attempts = 100,
  delayMs = 20,
): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return true;
    await new Promise(resolvePromise => setTimeout(resolvePromise, delayMs));
  }
  return false;
}

export function assertDead(dead: boolean, message: string): void {
  assert.equal(dead, true, message);
}
