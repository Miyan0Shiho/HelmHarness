import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';
import type { JsonObject, ToolExecutionContext, ToolResult } from '@helmharness/runtime';
import { McpToolRegistry, type McpServerConfig } from '../src/mcp/index.ts';

const FIXTURE = fileURLToPath(new URL('./mcp-fixtures/stdio-server.mjs', import.meta.url));
const directories: string[] = [];

function config(): McpServerConfig {
  const root = mkdtempSync(join(tmpdir(), 'helmharness-mcp-rich-'));
  directories.push(root);
  return {
    id: 'fixture',
    trusted: true,
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [FIXTURE],
      env: { MCP_FIXTURE_RPC_LOG: join(root, 'rpc.log') },
    },
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function context(id: string): ToolExecutionContext {
  return { runId: 'run_rich', sessionId: 'session_rich', toolCallId: id, signal: new AbortController().signal };
}

let sequence = 0;

async function invoke(registry: McpToolRegistry, name: string, args: JsonObject): Promise<ToolResult> {
  const id = 'rich_' + String(++sequence);
  const prepared = await registry.prepare({ id, name, argumentsJson: JSON.stringify(args) }, args);
  return registry.execute(prepared, context(id));
}

test('real SDK image, resource, audio and structured content map to canonical results', { timeout: 30_000 }, async () => {
  const registry = new McpToolRegistry([config()]);
  try {
    await registry.connect();

    const embedded = await invoke(registry, 'mcp__fixture__resource_block', {});
    assert.equal(embedded.isError, false);
    assert.match(embedded.content, /\[resource fixture:\/\/greeting \(text\/plain\)\]/);
    assert.match(embedded.content, /embedded hello/);
    const resourceBlock = embedded.contentBlocks?.find(block => block.type === 'resource');
    assert.ok(resourceBlock !== undefined && resourceBlock.type === 'resource');
    assert.equal(resourceBlock.text, 'embedded hello');

    const binary = await invoke(registry, 'mcp__fixture__binary_resource', {});
    assert.equal(binary.isError, false);
    assert.match(binary.content, /binary resource fixture:\/\/binary/);
    assert.match(binary.content, /base64 omitted/);
    assert.doesNotMatch(JSON.stringify(binary), /aGVsbG8=/);
    const binaryBlock = binary.contentBlocks?.find(block => block.type === 'resource');
    assert.ok(binaryBlock !== undefined && binaryBlock.type === 'resource');
    assert.equal(binaryBlock.uri, 'fixture://binary');
    assert.equal(binaryBlock.text, undefined);

    const audio = await invoke(registry, 'mcp__fixture__audio', {});
    assert.equal(audio.isError, false);
    assert.match(audio.content, /audio audio\/wav/);
    assert.match(audio.content, /not supported/);
    assert.doesNotMatch(audio.content, /UklGRg==/);
    assert.equal(audio.contentBlocks?.some(block => block.type === 'image'), false);

    const image = await invoke(registry, 'mcp__fixture__image', {});
    assert.equal(image.isError, false);
    assert.doesNotMatch(image.content, /iVBORw0KGgo/);
    const imageBlock = image.contentBlocks?.find(block => block.type === 'image');
    assert.ok(imageBlock !== undefined && imageBlock.type === 'image');

    const structured = await invoke(registry, 'mcp__fixture__structured', {});
    assert.equal(structured.isError, false);
    assert.deepEqual(structured.structuredContent, { ok: true, value: 42 });

    const tooLarge = await invoke(registry, 'mcp__fixture__huge_structured', {});
    assert.equal(tooLarge.isError, true);
    assert.match(tooLarge.content, /normalization|structuredContent|exceeds/i);
    assert.equal(tooLarge.structuredContent, undefined);
  } finally {
    await registry.close();
  }
});
