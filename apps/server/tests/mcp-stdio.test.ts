import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';
import type { JsonObject, ToolExecutionContext, ToolResult } from '@helmharness/runtime';
import { ToolInputError, validateToolCalls } from '@helmharness/runtime';
import {
  McpServerConnection,
  McpToolRegistry,
  renderMcpToolResult,
  type McpServerConfig,
} from '../src/mcp/index.ts';

const FIXTURE = fileURLToPath(new URL('./mcp-fixtures/stdio-server.mjs', import.meta.url));
const directories: string[] = [];

interface FixturePaths {
  readonly root: string;
  readonly startLog: string;
  readonly pidFile: string;
  readonly counter: string;
  readonly cancelLog: string;
}

function fixturePaths(): FixturePaths {
  const root = mkdtempSync(join(tmpdir(), 'helmharness-mcp-stdio-'));
  directories.push(root);
  return {
    root,
    startLog: join(root, 'start.log'),
    pidFile: join(root, 'pid'),
    counter: join(root, 'counter.log'),
    cancelLog: join(root, 'cancel.log'),
  };
}

function config(paths: FixturePaths, overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: 'fixture',
    trusted: true,
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [FIXTURE],
      env: {
        MCP_FIXTURE_START_LOG: paths.startLog,
        MCP_FIXTURE_PID_FILE: paths.pidFile,
        MCP_FIXTURE_COUNTER: paths.counter,
        MCP_FIXTURE_CANCEL_LOG: paths.cancelLog,
      },
    },
    ...overrides,
  } as McpServerConfig;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function context(id: string, signal: AbortSignal = new AbortController().signal): ToolExecutionContext {
  return { runId: 'run_1', sessionId: 'session_1', toolCallId: id, signal };
}

let callSequence = 0;

async function invoke(
  registry: McpToolRegistry,
  name: string,
  args: JsonObject,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const id = 'call_' + String(++callSequence);
  const call = { id, name, argumentsJson: JSON.stringify(args) };
  const prepared = await registry.prepare(call, args);
  return registry.execute(prepared, context(id, signal));
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('condition was not met within ' + String(timeoutMs) + 'ms');
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('stdio discovery, approval, prepare isolation and tool execution', { timeout: 30_000 }, async () => {
  const paths = fixturePaths();
  const registry = new McpToolRegistry([config(paths)]);
  try {
    assert.equal(existsSync(paths.startLog), false);
    await registry.connect();
    assert.equal(readFileSync(paths.startLog, 'utf8').trim().split('\n').length, 1);

    const definitions = registry.list();
    const echo = definitions.find(definition => definition.name === 'mcp__fixture__echo');
    assert.ok(echo !== undefined);
    assert.equal(echo.requiresApproval, true);
    assert.match(echo.description, /^\[MCP fixture\]/);
    assert.deepEqual(echo.inputSchema.required, ['text']);
    assert.equal(definitions.every(definition => definition.requiresApproval), true);

    const validCall = validateToolCalls(
      [{ id: 'runtime_valid', name: 'mcp__fixture__echo', argumentsJson: '{"text":"from runtime"}' }],
      registry.list(),
      new Set(),
    );
    assert.equal(validCall.fatal, null);
    assert.equal(validCall.valid.length, 1);
    const invalidCall = validateToolCalls(
      [{ id: 'runtime_invalid', name: 'mcp__fixture__echo', argumentsJson: '{}' }],
      registry.list(),
      new Set(),
    );
    assert.equal(invalidCall.valid.length, 0);
    assert.match(invalidCall.invalid.get('runtime_invalid') ?? '', /schema/);

    const status = registry.status('fixture');
    assert.equal(status.state, 'ready');
    assert.equal(status.serverName, 'fixture-stdio');
    assert.equal(status.toolCount, definitions.length);

    const callId = 'prepared_boom';
    const prepared = await registry.prepare(
      { id: callId, name: 'mcp__fixture__boom', argumentsJson: '{}' },
      {},
    );
    assert.equal(existsSync(paths.counter), false);
    const boom = await registry.execute(prepared, context(callId));
    assert.equal(boom.isError, true);
    assert.match(boom.content, /fixture boom after side effect/);
    assert.equal(readFileSync(paths.counter, 'utf8').trim().split('\n').length, 1);

    const echoResult = await invoke(registry, 'mcp__fixture__echo', { text: 'hello' });
    assert.equal(echoResult.isError, false);
    assert.equal(echoResult.content, 'echo: hello');

    const imageResult = await invoke(registry, 'mcp__fixture__image', {});
    assert.equal(imageResult.isError, false);
    assert.match(imageResult.content, /image follows/);
    assert.match(imageResult.content, /\[image image\/png, \d+ bytes\]/);
    assert.doesNotMatch(imageResult.content, /iVBORw0KGgo/);
    const imageBlock = imageResult.contentBlocks?.find(block => block.type === 'image');
    assert.ok(imageBlock !== undefined && imageBlock.type === 'image');
    assert.match(imageBlock.data, /^iVBORw0KGgo/);

    const structuredResult = await invoke(registry, 'mcp__fixture__structured', {});
    assert.equal(structuredResult.isError, false);
    assert.deepEqual(structuredResult.structuredContent, { ok: true, value: 42 });
    assert.match(structuredResult.content, /"value":42/);

    await assert.rejects(
      registry.prepare({ id: 'unknown', name: 'mcp__fixture__missing', argumentsJson: '{}' }, {}),
      ToolInputError,
    );
    await assert.rejects(
      registry.prepare({ id: 'not_prepared', name: 'mcp__fixture__echo', argumentsJson: '{}' }, {}).then(
        preparedEcho => registry.execute({ ...preparedEcho, call: { ...preparedEcho.call, name: 'mcp__fixture__boom' } }, context('not_prepared')),
      ),
      ToolInputError,
    );
  } finally {
    await registry.close();
  }
});

test('stdio resources, templates and prompts are listed and read', { timeout: 20_000 }, async () => {
  const paths = fixturePaths();
  const registry = new McpToolRegistry([config(paths)]);
  try {
    await registry.connect();
    const resources = await registry.listResources('fixture');
    assert.equal(resources[0]?.uri, 'fixture://greeting');
    const templates = await registry.listResourceTemplates('fixture');
    assert.equal(templates[0]?.uriTemplate, 'fixture://greeting/{name}');
    const read = await registry.readResource('fixture', 'fixture://greeting');
    const readContent = read.contents[0];
    assert.ok(readContent !== undefined && 'text' in readContent);
    assert.equal(readContent.text, 'hello from fixture');
    const templated = await registry.readResource('fixture', 'fixture://greeting/Ada');
    const templatedContent = templated.contents[0];
    assert.ok(templatedContent !== undefined && 'text' in templatedContent);
    assert.equal(templatedContent.text, 'hello, Ada!');
    const prompts = await registry.listPrompts('fixture');
    assert.equal(prompts[0]?.name, 'summarize');
    const prompt = await registry.getPrompt('fixture', 'summarize', { topic: 'MCP' });
    assert.equal(prompt.messages[0]?.content.type, 'text');
    if (prompt.messages[0]?.content.type === 'text') assert.match(prompt.messages[0].content.text, /Summarize MCP/);
  } finally {
    await registry.close();
  }
});

test('raw MCP content blocks are retained beside the text fallback', { timeout: 20_000 }, async () => {
  const paths = fixturePaths();
  const connection = new McpServerConnection(config(paths));
  try {
    await connection.connect();
    const outcome = await connection.callTool('image', {});
    assert.equal(outcome.content.length, 2);
    assert.equal(outcome.content[1]?.type, 'image');
    assert.equal(outcome.isError, false);
    const fallback = renderMcpToolResult(outcome);
    assert.match(fallback, /binary content is not shown/);
  } finally {
    await connection.close();
  }
});

test('a tool timeout returns promptly and sends cancellation', { timeout: 20_000 }, async () => {
  const paths = fixturePaths();
  const registry = new McpToolRegistry([config(paths, { toolTimeoutMs: 150 })]);
  try {
    await registry.connect();
    const started = Date.now();
    const timeout = await invoke(registry, 'mcp__fixture__slow', { ms: 5_000 });
    const elapsed = Date.now() - started;
    assert.equal(timeout.isError, true);
    assert.match(timeout.content, /timed out/);
    assert.ok(elapsed < 3_000, 'timeout should return promptly, took ' + String(elapsed));
    await waitFor(() => existsSync(paths.cancelLog));
  } finally {
    await registry.close();
  }
});

test('an aborted tool call sends cancellation to the server exactly once', { timeout: 20_000 }, async () => {
  const paths = fixturePaths();
  const registry = new McpToolRegistry([config(paths, { toolTimeoutMs: 10_000 })]);
  try {
    await registry.connect();
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('test cancellation')), 50);
    const cancelled = await invoke(registry, 'mcp__fixture__slow', { ms: 5_000 }, controller.signal);
    assert.equal(cancelled.isError, true);
    assert.match(cancelled.content, /cancelled/);
    await waitFor(() => existsSync(paths.cancelLog));
    await new Promise(resolve => setTimeout(resolve, 100));
    const cancelLines = readFileSync(paths.cancelLog, 'utf8').trim().split('\n');
    assert.deepEqual(cancelLines, ['cancelled']);
  } finally {
    await registry.close();
  }
});

test('an unexpected disconnect reconnects lazily and never replays a side effect', { timeout: 30_000 }, async () => {
  const paths = fixturePaths();
  const registry = new McpToolRegistry([config(paths)]);
  try {
    await registry.connect();
    const boom = await invoke(registry, 'mcp__fixture__boom', {});
    assert.equal(boom.isError, true);
    assert.equal(readFileSync(paths.counter, 'utf8').trim().split('\n').length, 1);
    const firstPid = Number(readFileSync(paths.pidFile, 'utf8'));
    assert.ok(firstPid > 0);

    process.kill(firstPid, 'SIGKILL');
    await waitFor(() => registry.status('fixture').state === 'disconnected');

    const echo = await invoke(registry, 'mcp__fixture__echo', { text: 'after reconnect' });
    assert.equal(echo.isError, false);
    assert.equal(echo.content, 'echo: after reconnect');
    const startLines = readFileSync(paths.startLog, 'utf8').trim().split('\n');
    assert.equal(startLines.length, 2);
    assert.equal(readFileSync(paths.counter, 'utf8').trim().split('\n').length, 1);

    const secondPid = Number(readFileSync(paths.pidFile, 'utf8'));
    assert.notEqual(secondPid, firstPid);
    await registry.close();
    await waitFor(() => !processAlive(secondPid));
  } finally {
    await registry.close();
  }
});

test('a list_changed schema change stays pending until an explicit turn boundary', { timeout: 30_000 }, async () => {
  const paths = fixturePaths();
  const registry = new McpToolRegistry([config(paths)]);
  try {
    await registry.connect();
    const firstList = registry.list();
    const firstEcho = firstList.find(definition => definition.name === 'mcp__fixture__echo');
    assert.ok(firstEcho !== undefined);
    assert.deepEqual(firstEcho.inputSchema.required, ['text']);
    assert.equal(firstList.some(definition => definition.name === 'mcp__fixture__dynamic_echo'), false);

    const oldPrepared = await registry.prepare(
      { id: 'old_turn_call', name: 'mcp__fixture__echo', argumentsJson: '{"text":"old"}' },
      { text: 'old' },
    );
    const oldPreparedAcrossBoundary = await registry.prepare(
      { id: 'old_turn_call_2', name: 'mcp__fixture__echo', argumentsJson: '{"text":"across"}' },
      { text: 'across' },
    );

    assert.equal((await invoke(registry, 'mcp__fixture__mutate_schema', {})).isError, false);
    assert.equal((await invoke(registry, 'mcp__fixture__add_dynamic', {})).isError, false);
    await registry.stageToolRefresh();

    // The old turn keeps its published schema and bindings even though the
    // server already changed its list and the discovery result is staged.
    assert.equal(registry.hasPendingToolUpdate, true);
    assert.equal(registry.status('fixture').pendingToolUpdate, true);
    assert.deepEqual(registry.list().map(definition => definition.name), firstList.map(definition => definition.name));
    const stillOldEcho = registry.list().find(definition => definition.name === 'mcp__fixture__echo');
    assert.ok(stillOldEcho !== undefined);
    assert.deepEqual(stillOldEcho.inputSchema.required, ['text']);
    assert.equal(registry.list().some(definition => definition.name === 'mcp__fixture__dynamic_echo'), false);

    const oldValidation = validateToolCalls(
      [{ id: 'old_schema', name: 'mcp__fixture__echo', argumentsJson: '{"text":"ok"}' }],
      registry.list(),
      new Set(),
    );
    assert.equal(oldValidation.valid.length, 1);

    // A prepare that happens after the old turn's list() and after the server
    // changed its schema still binds the old published definition.
    const lateOldTurn = await registry.prepare(
      { id: 'old_turn_late_call', name: 'mcp__fixture__echo', argumentsJson: '{"text":"late"}' },
      { text: 'late' },
    );

    const executed = await registry.execute(oldPrepared, context('old_turn_call'));
    assert.equal(executed.isError, false);
    assert.equal(executed.content, 'echo: old');

    // A new turn publishes the pending discovery result in one step.
    await registry.beginTurn();
    const secondList = registry.list();
    const newEcho = secondList.find(definition => definition.name === 'mcp__fixture__echo');
    assert.ok(newEcho !== undefined);
    assert.deepEqual(newEcho.inputSchema.required, ['text', 'tone']);
    const dynamic = secondList.find(definition => definition.name === 'mcp__fixture__dynamic_echo');
    assert.ok(dynamic !== undefined);
    assert.equal(dynamic.requiresApproval, true);
    assert.equal(registry.hasPendingToolUpdate, false);
    assert.equal(registry.status('fixture').pendingToolUpdate, false);

    const oldSchemaRejected = validateToolCalls(
      [{ id: 'new_schema_old_args', name: 'mcp__fixture__echo', argumentsJson: '{"text":"missing tone"}' }],
      secondList,
      new Set(),
    );
    assert.equal(oldSchemaRejected.valid.length, 0);
    const newSchemaAccepted = validateToolCalls(
      [{ id: 'new_schema_new_args', name: 'mcp__fixture__echo', argumentsJson: '{"text":"ok","tone":"warm"}' }],
      secondList,
      new Set(),
    );
    assert.equal(newSchemaAccepted.valid.length, 1);

    // A call prepared inside the old turn still uses its captured binding; it
    // is neither rebound to the new definition nor rejected by the new schema.
    const across = await registry.execute(oldPreparedAcrossBoundary, context('old_turn_call_2'));
    assert.equal(across.isError, false);
    assert.equal(across.content, 'echo: across');
    const late = await registry.execute(lateOldTurn, context('old_turn_late_call'));
    assert.equal(late.isError, false);
    assert.equal(late.content, 'echo: late');

    const fromNewTurn = await invoke(registry, 'mcp__fixture__echo', { text: 'new', tone: 'warm' });
    assert.equal(fromNewTurn.isError, false);
    assert.equal(fromNewTurn.content, 'echo: new');
  } finally {
    await registry.close();
  }
});

test('explicit close is terminal and stops the child process', { timeout: 20_000 }, async () => {
  const paths = fixturePaths();
  const registry = new McpToolRegistry([config(paths)]);
  await registry.connect();
  const pid = Number(readFileSync(paths.pidFile, 'utf8'));
  assert.ok(processAlive(pid));
  await registry.close();
  await waitFor(() => !processAlive(pid));
  assert.equal(registry.status('fixture').state, 'closed');
  await assert.rejects(invoke(registry, 'mcp__fixture__echo', { text: 'after close' }), ToolInputError);
  await registry.close();
});