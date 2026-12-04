import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';
import type { JsonObject, ToolExecutionContext } from '@helmharness/runtime';
import { ToolInputError } from '@helmharness/runtime';
import { createLspTools, type LspServerDefinition, type LspToolRegistry } from '../src/lsp/index.ts';

const directories: string[] = [];
let sequence = 0;
const fixture = fileURLToPath(new URL('./fixtures/lsp/fixture-server.mjs', import.meta.url));

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'helmharness-lsp-life-'));
  directories.push(root);
  return root;
}

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixtureServer(extraEnv: Record<string, string> = {}): LspServerDefinition {
  return {
    id: 'fixture-lsp',
    command: process.execPath,
    args: [fixture],
    languageIds: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'],
    rootMarkers: [],
    env: extraEnv,
  };
}

function context(toolCallId: string, signal: AbortSignal = new AbortController().signal): ToolExecutionContext {
  return { runId: 'run_life', sessionId: 'ses_life', toolCallId, signal };
}

async function invoke(
  registry: LspToolRegistry, name: string, input: JsonObject, signal?: AbortSignal,
): Promise<{ content: string; isError: boolean }> {
  const call = { id: 'call_' + String(++sequence), name, argumentsJson: JSON.stringify(input) };
  const prepared = await registry.prepare(call, input);
  return registry.execute(prepared, context(prepared.call.id, signal));
}

function alive(pid: number | null): boolean {
  if (pid === null) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return check();
}

test('timeout is reported, does not kill the server, and later queries still work', { timeout: 30_000 }, async () => {
  const root = workspace();
  writeFileSync(join(root, 'hang.ts'), '// HANG\n');
  writeFileSync(join(root, 'normal.ts'), 'export const value = 1;\n');
  const registry = createLspTools({ workspace: root, servers: [fixtureServer()], requestTimeoutMs: 300 });
  try {
    await registry.connect({ path: 'normal.ts' });
    const started = Date.now();
    const result = await invoke(registry, 'lsp_hover', { path: 'hang.ts', line: 0, character: 3 });
    assert.equal(result.isError, true);
    assert.match(result.content, /did not answer hover within 300 ms/);
    assert.ok(Date.now() - started < 5000);
    const after = await invoke(registry, 'lsp_hover', { path: 'normal.ts', line: 0, character: 13 });
    assert.equal(after.isError, false, after.content);
    assert.match(after.content, /fixture hover/);
  } finally {
    await registry.close();
  }
});

test('cancellation reaches the server and does not poison later requests', { timeout: 30_000 }, async () => {
  const root = workspace();
  writeFileSync(join(root, 'hang.ts'), '// HANG\n');
  writeFileSync(join(root, 'normal.ts'), 'export const value = 1;\n');
  const cancelFile = join(root, 'cancel-observed.txt');
  const registry = createLspTools({
    workspace: root, servers: [fixtureServer({ LSP_FIXTURE_CANCEL_FILE: cancelFile })],
    requestTimeoutMs: 30_000,
  });
  try {
    await registry.connect({ path: 'normal.ts' });
    const controller = new AbortController();
    const pending = invoke(registry, 'lsp_hover', { path: 'hang.ts', line: 0, character: 3 }, controller.signal);
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(pending, error => (error as Error).name === 'AbortError');
    assert.equal(await waitFor(() => existsSync(cancelFile)), true, 'server did not observe $/cancelRequest');
    const after = await invoke(registry, 'lsp_hover', { path: 'normal.ts', line: 0, character: 13 });
    assert.equal(after.isError, false, after.content);
    assert.match(after.content, /fixture hover/);
  } finally {
    await registry.close();
  }
});

test('an exited server is reported and the next query starts a replacement', { timeout: 30_000 }, async () => {
  const root = workspace();
  writeFileSync(join(root, 'crash.ts'), '// CRASH\n');
  writeFileSync(join(root, 'normal.ts'), 'export const value = 1;\n');
  const registry = createLspTools({ workspace: root, servers: [fixtureServer()], maxRestarts: 2 });
  try {
    const connected = await registry.connect({ path: 'normal.ts' });
    const firstPid = connected[0]?.pid ?? null;
    assert.equal(alive(firstPid), true);
    const crashed = await invoke(registry, 'lsp_definition', { path: 'crash.ts', line: 0, character: 3 });
    assert.equal(crashed.isError, true);
    assert.match(crashed.content, /exited|code 7|Language server/);
    const after = await invoke(registry, 'lsp_hover', { path: 'normal.ts', line: 0, character: 13 });
    assert.equal(after.isError, false, after.content);
    assert.match(after.content, /fixture hover/);
    const status = registry.status();
    assert.equal(status.length, 1);
    assert.ok((status[0]?.restarts ?? 0) >= 1, JSON.stringify(status));
    const secondPid = status[0]?.pid ?? null;
    assert.notEqual(secondPid, firstPid);
    assert.equal(alive(secondPid), true);
  } finally {
    const status = registry.status();
    await registry.close();
    assert.equal(alive(status[0]?.pid ?? null), false);
  }
});

test('prepare rejects protected, escaping, unsupported and malformed inputs before side effects', async () => {
  const root = workspace();
  writeFileSync(join(root, '.env'), 'SECRET=fixture\n');
  writeFileSync(join(root, 'notes.md'), '# notes\n');
  writeFileSync(join(root, 'normal.ts'), 'export const value = 1;\n');
  const registry = createLspTools({ workspace: root, servers: [fixtureServer()] });
  try {
    await assert.rejects(
      invoke(registry, 'lsp_hover', { path: '.env', line: 0, character: 0 }),
      ToolInputError,
    );
    await assert.rejects(
      invoke(registry, 'lsp_hover', { path: '../outside.ts', line: 0, character: 0 }),
      ToolInputError,
    );
    await assert.rejects(
      invoke(registry, 'lsp_hover', { path: 'notes.md', line: 0, character: 0 }),
      ToolInputError,
    );
    await assert.rejects(
      registry.prepare(
        { id: 'bad_lsp', name: 'lsp_hover', argumentsJson: '{}' },
        { path: 'normal.ts', line: -1, character: 0 },
      ),
      ToolInputError,
    );
    assert.equal(registry.status().length, 0);
  } finally {
    await registry.close();
  }
});

test('a missing server entry reports a failed status instead of a silent success', async () => {
  const root = workspace();
  writeFileSync(join(root, 'normal.ts'), 'export const value = 1;\n');
  const registry = createLspTools({
    workspace: root,
    servers: [{ ...fixtureServer(), args: [join(root, 'missing-server.mjs')] }],
    initializeTimeoutMs: 5_000,
  });
  try {
    const status = await registry.connect({ path: 'normal.ts' });
    assert.equal(status.length, 1);
    assert.equal(status[0]?.state, 'failed');
    assert.match(status[0]?.error ?? '', /Language server|Cannot find module|exited/i);
    const result = await invoke(registry, 'lsp_hover', { path: 'normal.ts', line: 0, character: 13 });
    assert.equal(result.isError, true);
  } finally {
    await registry.close();
  }
});

test('result targets outside the workspace or in protected paths are reported without reading them', { timeout: 30_000 }, async () => {
  const root = workspace();
  const outside = root + '-outside.ts';
  writeFileSync(outside, "export const secret = 'OUTSIDE_SECRET';\n");
  writeFileSync(join(root, '.env'), 'SECRET=PROTECTED_SECRET\n');
  writeFileSync(join(root, 'external.ts'), '// EXTERNAL\n');
  writeFileSync(join(root, 'protected.ts'), '// PROTECTED\n');
  writeFileSync(join(root, 'space name.ts'), 'export const spaced = 1;\n');
  const registry = createLspTools({
    workspace: root,
    servers: [fixtureServer({
      LSP_FIXTURE_EXTERNAL_FILE: outside,
      LSP_FIXTURE_PROTECTED_FILE: join(root, '.env'),
    })],
  });
  try {
    await registry.connect({ path: 'space name.ts' });
    const externalResult = await invoke(registry, 'lsp_definition', { path: 'external.ts', line: 0, character: 3 });
    assert.equal(externalResult.isError, false, externalResult.content);
    assert.match(externalResult.content, /outside workspace; content not read/);
    assert.match(externalResult.content, /outside\.ts/);
    assert.equal(externalResult.content.includes('OUTSIDE_SECRET'), false);
    const protectedResult = await invoke(registry, 'lsp_definition', { path: 'protected.ts', line: 0, character: 3 });
    assert.equal(protectedResult.isError, false, protectedResult.content);
    assert.match(protectedResult.content, /protected; content not read/);
    assert.equal(protectedResult.content.includes('PROTECTED_SECRET'), false);
    const spaced = await invoke(registry, 'lsp_definition', { path: 'space name.ts', line: 0, character: 13 });
    assert.equal(spaced.isError, false, spaced.content);
    assert.match(spaced.content, /space name\.ts:1:1/);
    assert.match(spaced.content, /export const spaced = 1/);
  } finally {
    await registry.close();
  }
});
test('close is idempotent and releases the language server process', { timeout: 30_000 }, async () => {
  const root = workspace();
  writeFileSync(join(root, 'normal.ts'), 'export const value = 1;\n');
  const registry = createLspTools({ workspace: root, servers: [fixtureServer()] });
  const status = await registry.connect({ path: 'normal.ts' });
  const pid = status[0]?.pid ?? null;
  assert.equal(alive(pid), true);
  await registry.close();
  await registry.close();
  assert.equal(alive(pid), false);
  assert.equal(registry.status()[0]?.state, 'closed');
  await assert.rejects(registry.connect({ path: 'normal.ts' }), /closed/);
});
