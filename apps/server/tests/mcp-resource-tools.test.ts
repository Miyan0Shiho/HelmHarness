import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';
import type { JsonObject, ToolExecutionContext } from '@helmharness/runtime';
import { ToolInputError } from '@helmharness/runtime';
import type { ToolResult } from '@helmharness/runtime';
import {
  createMcpModelToolRegistry,
  McpResourceToolRegistry,
  McpToolRegistry,
  type McpServerConfig,
} from '../src/mcp/index.ts';

const FIXTURE = fileURLToPath(new URL('./mcp-fixtures/stdio-server.mjs', import.meta.url));
const directories: string[] = [];

interface Paths {
  readonly startLog: string;
  readonly rpcLog: string;
  readonly cancelLog: string;
}

function paths(): Paths {
  const root = mkdtempSync(join(tmpdir(), 'helmharness-mcp-resources-'));
  directories.push(root);
  return {
    startLog: join(root, 'start.log'),
    rpcLog: join(root, 'rpc.log'),
    cancelLog: join(root, 'cancel.log'),
  };
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('condition was not met within ' + String(timeoutMs) + 'ms');
}

function config(files: Paths): McpServerConfig {
  return {
    id: 'fixture',
    trusted: true,
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [FIXTURE],
      env: {
        MCP_FIXTURE_RESOURCE_ONLY: '1',
        MCP_FIXTURE_START_LOG: files.startLog,
        MCP_FIXTURE_RPC_LOG: files.rpcLog,
        MCP_FIXTURE_CANCEL_LOG: files.cancelLog,
      },
    },
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

let sequence = 0;

function structuredOf(result: ToolResult): JsonObject {
  const value = result.structuredContent;
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as JsonObject;
}

function context(id: string, signal: AbortSignal = new AbortController().signal): ToolExecutionContext {
  return { runId: 'run_resources', sessionId: 'session_resources', toolCallId: id, signal };
}

async function runTool(
  registry: McpResourceToolRegistry | ReturnType<typeof createMcpModelToolRegistry>,
  name: string,
  args: JsonObject,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const id = 'resource_call_' + String(++sequence);
  const prepared = await registry.prepare({ id, name, argumentsJson: JSON.stringify(args) }, args);
  return await registry.execute(prepared, context(id, signal));
}

test('a resource-only server exposes MCP list/read/prompt tools to the model', { timeout: 30_000 }, async () => {
  const files = paths();
  const mcp = new McpToolRegistry([config(files)]);
  try {
    await mcp.connect();
    assert.deepEqual(mcp.list(), []);
    assert.equal(existsSync(files.rpcLog), false);

    const model = createMcpModelToolRegistry(mcp);
    const definitions = model.list();
    const names = definitions.map(definition => definition.name);
    for (const expected of [
      'list_mcp_resources',
      'list_mcp_resource_templates',
      'read_mcp_resource',
      'list_mcp_prompts',
      'get_mcp_prompt',
    ]) assert.ok(names.includes(expected), 'missing ' + expected);
    assert.equal(definitions.every(definition => definition.requiresApproval), true);

    // prepare() is inert: no resource RPC happens until execute().
    const prepared = await model.prepare(
      { id: 'inert', name: 'list_mcp_resources', argumentsJson: '{"server":"fixture"}' },
      { server: 'fixture' },
    );
    assert.equal(existsSync(files.rpcLog), false);
    const listed = await model.execute(prepared, context('inert'));
    assert.equal(listed.isError, false);
    assert.match(listed.content, /fixture:\/\/greeting/);
    assert.match(listed.content, /binary-blob/);
    assert.doesNotMatch(listed.content, /aGVsbG8=/);
    const listedItems = structuredOf(listed).items;
    assert.ok(Array.isArray(listedItems));
    assert.equal(listedItems.length, 3);
    assert.match(readFileSync(files.rpcLog, 'utf8'), /listResources/);

    const templates = await runTool(model, 'list_mcp_resource_templates', { server: 'fixture' });
    assert.match(templates.content, /fixture:\/\/notes\/\{id\}/);

    const textRead = await runTool(model, 'read_mcp_resource', { server: 'fixture', uri: 'fixture://greeting' });
    assert.equal(textRead.isError, false);
    assert.match(textRead.content, /hello from fixture/);

    const binaryRead = await runTool(model, 'read_mcp_resource', { server: 'fixture', uri: 'fixture://binary' });
    assert.equal(binaryRead.isError, false);
    assert.match(binaryRead.content, /binary resource fixture:\/\/binary/);
    assert.match(binaryRead.content, /base64 omitted/);
    assert.doesNotMatch(binaryRead.content, /aGVsbG8=/);
    assert.doesNotMatch(JSON.stringify(binaryRead), /aGVsbG8=/);
    const contents = structuredOf(binaryRead).contents;
    assert.ok(Array.isArray(contents));
    assert.deepEqual(contents[0], {
      uri: 'fixture://binary',
      mimeType: 'application/octet-stream',
      kind: 'binary',
      bytes: 5,
    });
    const binaryBlock = binaryRead.contentBlocks?.find(block => block.type === 'resource');
    assert.ok(binaryBlock !== undefined && binaryBlock.type === 'resource');
    assert.equal(binaryBlock.uri, 'fixture://binary');

    const prompts = await runTool(model, 'list_mcp_prompts', { server: 'fixture' });
    assert.match(prompts.content, /review/);
    assert.match(prompts.content, /summarize/);
    const prompt = await runTool(model, 'get_mcp_prompt', {
      server: 'fixture',
      name: 'review',
      arguments: { target: 'the MCP adapter' },
    });
    assert.equal(prompt.isError, false);
    assert.match(prompt.content, /user: Review the MCP adapter\./);
  } finally {
    await mcp.close();
  }
});

test('resource reads forward AbortSignal to the SDK request', { timeout: 20_000 }, async () => {
  const files = paths();
  const mcp = new McpToolRegistry([config(files)]);
  const tools = new McpResourceToolRegistry(mcp);
  try {
    await mcp.connect();
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('test resource cancellation')), 50);
    const result = await runTool(tools, 'read_mcp_resource', { server: 'fixture', uri: 'fixture://slow' }, controller.signal);
    assert.equal(result.isError, true);
    assert.match(result.content, /cancelled/);
    await waitFor(() => existsSync(files.cancelLog));
    assert.match(readFileSync(files.cancelLog, 'utf8'), /resource-cancelled/);
  } finally {
    await mcp.close();
  }
});

test('resource listings are bounded and pass opaque cursors across calls', { timeout: 20_000 }, async () => {
  const files = paths();
  const mcp = new McpToolRegistry([config(files)]);
  const tools = new McpResourceToolRegistry(mcp);
  try {
    await mcp.connect();
    const first = await runTool(tools, 'list_mcp_resources', { server: 'fixture', limit: 1 });
    const firstItems = structuredOf(first).items as Array<{ uri: string }>;
    assert.equal(firstItems.length, 1);
    assert.equal(firstItems[0]?.uri, 'fixture://greeting');
    const cursor = structuredOf(first).nextCursor;
    assert.equal(typeof cursor, 'string');
    assert.match(first.content, /nextCursor: /);

    const second = await runTool(tools, 'list_mcp_resources', { server: 'fixture', limit: 1, cursor: cursor as string });
    const secondItems = structuredOf(second).items as Array<{ uri: string }>;
    assert.equal(secondItems.length, 1);
    assert.notEqual(secondItems[0]?.uri, firstItems[0]?.uri);

    const rest = await runTool(tools, 'list_mcp_resources', {
      server: 'fixture',
      limit: 5,
      cursor: structuredOf(second).nextCursor as string,
    });
    assert.equal((structuredOf(rest).items as unknown[]).length, 1);
    assert.equal(structuredOf(rest).nextCursor, undefined);

    const promptPage = await runTool(tools, 'list_mcp_prompts', { server: 'fixture', limit: 1 });
    assert.equal((structuredOf(promptPage).items as unknown[]).length, 1);
    assert.equal(typeof structuredOf(promptPage).nextCursor, 'string');
  } finally {
    await mcp.close();
  }
});

test('resource tools never start a never-connected server', { timeout: 20_000 }, async () => {
  const files = paths();
  const mcp = new McpToolRegistry([config(files)]);
  const tools = new McpResourceToolRegistry(mcp);
  try {
    await assert.rejects(
      tools.prepare({ id: 'no_connect', name: 'list_mcp_resources', argumentsJson: '{}' }, {}),
      ToolInputError,
    );
    assert.equal(existsSync(files.startLog), false);
    assert.equal(existsSync(files.rpcLog), false);
    assert.ok(tools.list().some(definition => definition.name === 'list_mcp_resources'));
  } finally {
    await mcp.close();
  }
});

test('invalid URIs, unknown servers and foreign cursors fail before any RPC', { timeout: 20_000 }, async () => {
  const files = paths();
  const mcp = new McpToolRegistry([config(files)]);
  const tools = new McpResourceToolRegistry(mcp);
  try {
    await mcp.connect();
    await assert.rejects(
      tools.prepare({ id: 'bad_uri', name: 'read_mcp_resource', argumentsJson: '{}' }, { server: 'fixture', uri: 'not-a-uri' }),
      ToolInputError,
    );
    await assert.rejects(
      tools.prepare({ id: 'unknown', name: 'list_mcp_resources', argumentsJson: '{}' }, { server: 'missing' }),
      ToolInputError,
    );
    await assert.rejects(
      tools.prepare({ id: 'bad_cursor', name: 'list_mcp_resources', argumentsJson: '{}' }, { server: 'fixture', cursor: 'not-a-cursor' }),
      ToolInputError,
    );
    assert.equal(existsSync(files.rpcLog), false);

    const first = await runTool(tools, 'list_mcp_resources', { server: 'fixture', limit: 1 });
    await assert.rejects(
      tools.prepare(
        { id: 'wrong_kind', name: 'list_mcp_resource_templates', argumentsJson: '{}' },
        { server: 'fixture', cursor: structuredOf(first).nextCursor as string },
      ),
      ToolInputError,
    );
  } finally {
    await mcp.close();
  }
});