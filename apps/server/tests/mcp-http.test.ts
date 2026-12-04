import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JsonObject, ToolExecutionContext } from '@helmharness/runtime';
import { McpToolRegistry, type McpServerConfig } from '../src/mcp/index.ts';
import { startHttpMcpFixture } from './mcp-fixtures/http-server.ts';

function context(id: string): ToolExecutionContext {
  return { runId: 'run_http', sessionId: 'session_http', toolCallId: id, signal: new AbortController().signal };
}

const FIXTURES: Array<{ close(): Promise<void> }> = [];

async function cleanup(): Promise<void> {
  for (const fixture of FIXTURES.splice(0)) await fixture.close().catch(() => undefined);
}

let callSequence = 0;

async function invoke(registry: McpToolRegistry, name: string, args: JsonObject): Promise<{ content: string; isError: boolean }> {
  const id = 'http_call_' + String(++callSequence);
  const prepared = await registry.prepare({ id, name, argumentsJson: JSON.stringify(args) }, args);
  return registry.execute(prepared, context(id));
}

test('loopback Streamable HTTP: tools, resources, errors and credential metadata', { timeout: 30_000 }, async () => {
  const fixture = await startHttpMcpFixture();
  FIXTURES.push(fixture);
  const config: McpServerConfig = {
    id: 'httpfixture',
    trusted: true,
    transport: {
      type: 'http',
      url: fixture.url,
      headers: { Authorization: 'Bearer http-test-secret', 'X-MCP-Test': 'yes' },
    },
  };
  const registry = new McpToolRegistry([config]);
  try {
    await registry.connect();
    const echo = registry.list().find(definition => definition.name === 'mcp__httpfixture__echo');
    assert.ok(echo !== undefined);
    assert.equal(echo.requiresApproval, true);
    assert.match(echo.description, /^\[MCP httpfixture\]/);

    const result = await invoke(registry, 'mcp__httpfixture__echo', { text: 'over http' });
    assert.equal(result.isError, false);
    assert.equal(result.content, 'http echo: over http');

    const failure = await invoke(registry, 'mcp__httpfixture__fail', {});
    assert.equal(failure.isError, true);
    assert.match(failure.content, /http fixture failure/);

    const resources = await registry.listResources('httpfixture');
    assert.equal(resources[0]?.uri, 'httpfixture://value');
    const read = await registry.readResource('httpfixture', 'httpfixture://value');
    const readContent = read.contents[0];
    assert.ok(readContent !== undefined && 'text' in readContent);
    assert.equal(readContent.text, 'http resource value');

    const mcpRequests = fixture.requests.filter(request => request.path === '/mcp');
    assert.ok(mcpRequests.length >= 2);
    assert.ok(mcpRequests.every(request => request.authorization === 'Bearer http-test-secret'));
    const serialized = JSON.stringify(registry.statuses());
    assert.doesNotMatch(serialized, /http-test-secret|Authorization|X-MCP-Test/);
    assert.match(serialized, /http:\/\/127\.0\.0\.1:\d+/);
  } finally {
    await registry.close();
    await cleanup();
  }
});

test('a credentialed cross-origin redirect is rejected without contacting the target', { timeout: 20_000 }, async () => {
  const target = await startHttpMcpFixture();
  FIXTURES.push(target);
  const source = await startHttpMcpFixture({ redirectTo: target.url });
  FIXTURES.push(source);
  const config: McpServerConfig = {
    id: 'redirected',
    trusted: true,
    transport: {
      type: 'http',
      url: 'http://127.0.0.1:' + String(source.port) + '/redirect',
      headers: { Authorization: 'Bearer redirect-secret' },
    },
  };
  const registry = new McpToolRegistry([config]);
  try {
    await assert.rejects(registry.connect(), /origin|redirect/i);
    assert.equal(target.requests.length, 0);
    assert.ok(source.requests.some(request => request.path === '/redirect'));
    assert.equal(registry.status('redirected').state, 'failed');
  } finally {
    await registry.close();
    await cleanup();
  }
});

test('a same-origin redirect keeps the credential within the configured origin', { timeout: 20_000 }, async () => {
  const fixture = await startHttpMcpFixture();
  FIXTURES.push(fixture);
  const config: McpServerConfig = {
    id: 'sameorigin',
    trusted: true,
    transport: {
      type: 'http',
      url: 'http://127.0.0.1:' + String(fixture.port) + '/same-origin-redirect',
      headers: { Authorization: 'Bearer same-origin-secret' },
    },
  };
  const registry = new McpToolRegistry([config]);
  try {
    await registry.connect();
    const result = await invoke(registry, 'mcp__sameorigin__echo', { text: 'redirected' });
    assert.equal(result.isError, false);
    assert.equal(result.content, 'http echo: redirected');
    const mcpRequests = fixture.requests.filter(request => request.path === '/mcp');
    assert.ok(mcpRequests.length > 0);
    assert.ok(mcpRequests.every(request => request.authorization === 'Bearer same-origin-secret'));
  } finally {
    await registry.close();
    await cleanup();
  }
});

test('HTTP reconnect after the server restarts on the same origin', { timeout: 30_000 }, async () => {
  const first = await startHttpMcpFixture();
  const port = first.port;
  const config: McpServerConfig = {
    id: 'restart',
    trusted: true,
    transport: { type: 'http', url: first.url },
    requestTimeoutMs: 1000,
    toolTimeoutMs: 2000,
  };
  const registry = new McpToolRegistry([config]);
  let restarted: Awaited<ReturnType<typeof startHttpMcpFixture>> | undefined;
  try {
    await registry.connect();
    assert.equal((await invoke(registry, 'mcp__restart__echo', { text: 'first' })).content, 'http echo: first');
    await first.close();
    const failed = await invoke(registry, 'mcp__restart__echo', { text: 'while down' });
    assert.equal(failed.isError, true);
    assert.equal(registry.status('restart').state, 'disconnected');

    restarted = await startHttpMcpFixture({ port });
    FIXTURES.push(restarted);
    const recovered = await invoke(registry, 'mcp__restart__echo', { text: 'second' });
    assert.equal(recovered.isError, false);
    assert.equal(recovered.content, 'http echo: second');
  } finally {
    await registry.close();
    if (restarted !== undefined) await restarted.close().catch(() => undefined);
    await cleanup();
  }
});