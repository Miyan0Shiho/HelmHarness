import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { assertPrivateFile } from './file-permissions.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';
import Fastify from 'fastify';
import type { ToolCall } from '@helmharness/runtime';
import {
  McpConfigStore,
  McpManagement,
  McpManagementError,
  registerMcpManagementRoutes,
} from '../src/mcp-management/index.ts';

const FIXTURE = fileURLToPath(new URL('./mcp-fixtures/stdio-server.mjs', import.meta.url));
const directories: string[] = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-mcp-management-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function storeIn(directory: string): McpConfigStore {
  return new McpConfigStore({ dataDir: join(directory, 'data') });
}

function stdioInput(marker: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'fixture',
    label: 'Fixture server',
    transport: {
      type: 'stdio' as const,
      command: process.execPath,
      args: [FIXTURE],
      env: { MCP_FIXTURE_START_LOG: marker },
    },
    ...overrides,
  };
}

function namedStdio(id: string, marker: string, extraEnv: Record<string, string> = {}) {
  return {
    id,
    label: id,
    transport: {
      type: 'stdio' as const,
      command: process.execPath,
      args: [FIXTURE],
      env: { MCP_FIXTURE_START_LOG: marker, ...extraEnv },
    },
  };
}

function startCount(file: string): number {
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function trusted(manager: McpManagement): Promise<string> {
  const view = manager.serversView();
  const server = view.servers[0];
  assert.ok(server);
  await manager.setTrust(server.id, true, server.fingerprint);
  return server.fingerprint;
}

test('store is 0600, persists atomically, and never exposes secret values', () => {
  const directory = tempDirectory();
  const store = storeIn(directory);
  const created = store.create({
    id: 'http-one',
    label: 'HTTP one',
    transport: {
      type: 'http',
      url: 'https://mcp.example.test/rpc',
      headers: { Authorization: 'Bearer header-secret', 'X-Trace': 'trace-value' },
    },
  });
  assert.equal(created.trusted, false);
  const file = store.path;
  assertPrivateFile(file);
  const serialized = JSON.stringify(store.list());
  assert.match(serialized, /header-secret/);
  const publicView = store.publicView(created);
  const publicJson = JSON.stringify(publicView);
  assert.doesNotMatch(publicJson, /header-secret|trace-value/);
  assert.deepEqual(publicView.transport.type, 'http');
  assert.deepEqual(publicView.transport.type === 'http' ? publicView.transport.headerKeys : [], ['Authorization', 'X-Trace']);
  assert.equal(publicView.trust, 'untrusted');

  // Omitted values survive; only an explicit clear removes one.
  const updated = store.update('http-one', {
    transport: {
      type: 'http',
      url: 'https://mcp.example.test/rpc',
      headers: { 'X-Trace': 'replaced' },
      clearHeaders: ['X-Trace'],
    },
  });
  assert.equal(updated.substantive, true);
  const after = store.get('http-one');
  assert.equal(after?.transport.type, 'http');
  assert.equal(after?.transport.type === 'http' ? after.transport.headers.Authorization : undefined, 'Bearer header-secret');
  assert.equal(after?.transport.type === 'http' ? after.transport.headers['X-Trace'] : undefined, undefined);
  assert.equal(store.publicView(after!).trust, 'stale');

  const reloaded = new McpConfigStore({ dataDir: join(directory, 'data') });
  assert.equal(reloaded.list().length, 1);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 1);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).servers.length, 1);
});

test('configuration, trust, connection and close are inert until explicit actions', async (t) => {
  const directory = tempDirectory();
  const marker = join(directory, 'started.log');
  const store = storeIn(directory);
  const manager = new McpManagement({
    store,
    isSessionIdle: () => true,
    sessionExists: () => true,
  });
  t.after(() => manager.close());
  await manager.createServer(stdioInput(marker));
  assert.equal(existsSync(marker), false);
  const view = await manager.sessionView('session-a');
  assert.equal(view.servers[0]?.status.state, 'idle');
  assert.equal(view.servers[0]?.status.toolCount, 0);
  assert.equal(existsSync(marker), false);
  const tools = manager.toolsForSession('session-a');
  assert.equal(tools.list().filter(tool => tool.name.startsWith('mcp__')).length, 0);
  assert.ok(tools.list().some(tool => tool.name === 'list_mcp_resources'));
  assert.equal(existsSync(marker), false);

  await assert.rejects(
    manager.connect('session-a', 'fixture'),
    (error: unknown) => error instanceof McpManagementError && error.code === 'MCP_TRUST_REQUIRED',
  );
  assert.equal(existsSync(marker), false);

  const fingerprint = await trusted(manager);
  assert.equal(fingerprint.startsWith('sha256:'), true);
  const connected = await manager.connect('session-a', 'fixture');
  assert.equal(connected.servers[0]?.status.state, 'ready');
  assert.equal(connected.servers[0]?.status.toolCount, 11);
  const mcpTools = tools.list().filter(tool => tool.name.startsWith('mcp__'));
  assert.equal(mcpTools.length, 11);
  assert.equal(mcpTools.every(tool => tool.requiresApproval), true);
  assert.equal(existsSync(marker), true);
  assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, 1);

  // A status read must not publish a new catalog and must not reconnect.
  const before = readFileSync(marker, 'utf8').trim().split('\n').length;
  await manager.sessionView('session-a');
  assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, before);

  await manager.disconnect('session-a', 'fixture');
  const disconnected = await manager.sessionView('session-a');
  assert.equal(disconnected.servers[0]?.status.state, 'idle');
  assert.equal(disconnected.servers[0]?.status.toolCount, 0);
  assert.equal(manager.toolsForSession('session-a').list().filter(tool => tool.name.startsWith('mcp__')).length, 0);

  await manager.close();
  await assert.rejects(manager.sessionView('session-a'), (error: unknown) =>
    error instanceof McpManagementError && error.code === 'MCP_CLOSED');
});

test('substantive configuration change invalidates trust; busy sessions are refused', async (t) => {
  const directory = tempDirectory();
  const marker = join(directory, 'started.log');
  const store = storeIn(directory);
  let idle = true;
  const manager = new McpManagement({ store, isSessionIdle: () => idle, sessionExists: () => true });
  t.after(() => manager.close());
  await manager.createServer(stdioInput(marker));
  await trusted(manager);
  await manager.connect('session-a', 'fixture');

  const original = manager.serversView().servers[0]!;
  idle = false;
  await assert.rejects(manager.updateServer('fixture', {
    transport: { type: 'stdio', command: process.execPath, args: [FIXTURE] },
  }), (error: unknown) => error instanceof McpManagementError && error.code === 'MCP_SESSION_BUSY');
  await assert.rejects(manager.disconnect('session-a', 'fixture'), (error: unknown) =>
    error instanceof McpManagementError && error.code === 'MCP_SESSION_BUSY');
  await assert.rejects(manager.setTrust('fixture', false, original.fingerprint), (error: unknown) =>
    error instanceof McpManagementError && error.code === 'MCP_SESSION_BUSY');
  idle = true;

  await manager.updateServer('fixture', {
    transport: { type: 'stdio', command: process.execPath, args: [FIXTURE, '--changed'] },
    label: 'Changed command',
  });
  const stale = manager.serversView().servers[0]!;
  assert.equal(stale.trust, 'stale');
  assert.notEqual(stale.fingerprint, original.fingerprint);
  await assert.rejects(manager.connect('session-a', 'fixture'), (error: unknown) =>
    error instanceof McpManagementError && error.code === 'MCP_TRUST_REQUIRED');
  // The old trust cannot be replayed against the new fingerprint.
  await assert.rejects(manager.setTrust('fixture', true, original.fingerprint), (error: unknown) =>
    error instanceof McpManagementError && error.code === 'MCP_CONFIG_CHANGED');
  await manager.setTrust('fixture', true, stale.fingerprint);
  const reconnected = await manager.connect('session-a', 'fixture');
  assert.equal(reconnected.servers[0]?.status.state, 'ready');
  await manager.close();
});

test('sessions are isolated; disconnect and reconnect do not replay a tool call', async (t) => {
  const directory = tempDirectory();
  const marker = join(directory, 'started.log');
  const counter = join(directory, 'calls.log');
  const store = storeIn(directory);
  const manager = new McpManagement({ store, isSessionIdle: () => true, sessionExists: () => true });
  t.after(() => manager.close());
  await manager.createServer(stdioInput(marker, {
    transport: {
      type: 'stdio', command: process.execPath, args: [FIXTURE],
      env: { MCP_FIXTURE_START_LOG: marker, MCP_FIXTURE_COUNTER: counter },
    },
  }));
  await trusted(manager);
  const connected = await manager.connect('session-a', 'fixture');
  assert.equal(connected.servers[0]?.status.state, 'ready');

  const other = await manager.sessionView('session-b');
  assert.equal(other.servers[0]?.status.state, 'idle');
  assert.equal(other.servers[0]?.status.toolCount, 0);

  const tools = manager.toolsForSession('session-a');
  const echo = tools.list().find(tool => tool.name.endsWith('__boom'));
  assert.ok(echo);
  const call: ToolCall = { id: 'call-1', name: echo.name, argumentsJson: '{}' };
  const prepared = await tools.prepare(call, {});
  const result = await tools.execute(prepared, {
    runId: 'run-1', sessionId: 'session-a', toolCallId: 'call-1', signal: new AbortController().signal,
  });
  assert.equal(result.isError, true);
  assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 1);

  await manager.disconnect('session-a', 'fixture');
  const reconnect = await manager.connect('session-a', 'fixture');
  assert.equal(reconnect.servers[0]?.status.state, 'ready');
  assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 1);

  await manager.closeSession('session-a');
  assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 1);
  const afterOther = await manager.sessionView('session-b');
  assert.equal(afterOther.servers[0]?.status.state, 'idle');
  await manager.close();
});

test('in-place config changes keep unrelated live connections across beginTurn', async (t) => {
  const directory = tempDirectory();
  const alphaMarker = join(directory, 'alpha.log');
  const betaMarker = join(directory, 'beta.log');
  const manager = new McpManagement({ store: storeIn(directory), isSessionIdle: () => true, sessionExists: () => true });
  t.after(() => manager.close());
  await manager.createServer(namedStdio('alpha', alphaMarker));
  await manager.createServer(namedStdio('beta', betaMarker));
  for (const server of manager.serversView().servers) {
    await manager.setTrust(server.id, true, server.fingerprint);
  }
  await manager.connect('session-a');
  let view = await manager.sessionView('session-a');
  assert.equal(view.servers.find(server => server.config.id === 'alpha')?.status.state, 'ready');
  assert.equal(view.servers.find(server => server.config.id === 'beta')?.status.state, 'ready');
  assert.equal(startCount(alphaMarker), 1);
  assert.equal(startCount(betaMarker), 1);

  // Label-only change: the fingerprint and every live connection stay valid.
  await manager.updateServer('alpha', {
    label: 'Alpha renamed',
    transport: { type: 'stdio', command: process.execPath, args: [FIXTURE] },
  });
  await manager.beginTurn('session-a');
  view = await manager.sessionView('session-a');
  assert.equal(view.servers.find(server => server.config.id === 'alpha')?.status.state, 'ready');
  assert.equal(view.servers.find(server => server.config.id === 'beta')?.status.state, 'ready');
  assert.equal(startCount(alphaMarker), 1);
  assert.equal(startCount(betaMarker), 1);

  // Create / trust / remove of a third server must also not force a rebuild
  // that disconnects alpha and beta at the next boundary.
  const gammaMarker = join(directory, 'gamma.log');
  await manager.createServer(namedStdio('gamma', gammaMarker));
  await manager.beginTurn('session-a');
  view = await manager.sessionView('session-a');
  assert.equal(view.servers.find(server => server.config.id === 'alpha')?.status.state, 'ready');
  assert.equal(view.servers.find(server => server.config.id === 'beta')?.status.state, 'ready');
  const gamma = manager.serversView().servers.find(server => server.id === 'gamma')!;
  await manager.setTrust('gamma', true, gamma.fingerprint);
  await manager.beginTurn('session-a');
  view = await manager.sessionView('session-a');
  assert.equal(view.servers.find(server => server.config.id === 'alpha')?.status.state, 'ready');
  assert.equal(view.servers.find(server => server.config.id === 'beta')?.status.state, 'ready');
  await manager.removeServer('gamma');
  await manager.beginTurn('session-a');
  view = await manager.sessionView('session-a');
  assert.equal(view.servers.find(server => server.config.id === 'alpha')?.status.state, 'ready');
  assert.equal(view.servers.find(server => server.config.id === 'beta')?.status.state, 'ready');
  assert.equal(startCount(alphaMarker), 1);
  assert.equal(startCount(betaMarker), 1);

  // Substantive change to beta only: alpha's live connection must survive the
  // next turn boundary; beta requires a fresh review/connect.
  await manager.updateServer('beta', {
    transport: { type: 'stdio', command: process.execPath, args: [FIXTURE, '--changed'] },
  });
  view = await manager.sessionView('session-a');
  assert.equal(view.servers.find(server => server.config.id === 'alpha')?.status.state, 'ready');
  assert.equal(view.servers.find(server => server.config.id === 'beta')?.status.state, 'idle');
  await manager.beginTurn('session-a');
  view = await manager.sessionView('session-a');
  assert.equal(view.servers.find(server => server.config.id === 'alpha')?.status.state, 'ready');
  assert.equal(view.servers.find(server => server.config.id === 'beta')?.status.state, 'idle');
  assert.equal(startCount(alphaMarker), 1);
  assert.equal(startCount(betaMarker), 1);

  // Re-trust and reconnect beta; alpha is still not restarted.
  const beta = manager.serversView().servers.find(server => server.id === 'beta')!;
  await manager.setTrust('beta', true, beta.fingerprint);
  await manager.connect('session-a', 'beta');
  await manager.beginTurn('session-a');
  view = await manager.sessionView('session-a');
  assert.equal(view.servers.find(server => server.config.id === 'alpha')?.status.state, 'ready');
  assert.equal(view.servers.find(server => server.config.id === 'beta')?.status.state, 'ready');
  assert.equal(startCount(alphaMarker), 1);
  assert.equal(startCount(betaMarker), 2);
});

test('publishReadyTurn publishes a complete staged snapshot without discovery or waiting', async (t) => {
  const directory = tempDirectory();
  const marker = join(directory, 'slow.log');
  const manager = new McpManagement({ store: storeIn(directory), isSessionIdle: () => true, sessionExists: () => true });
  t.after(() => manager.close());
  await manager.createServer(namedStdio('slow', marker, { MCP_FIXTURE_LIST_DELAY_MS: '400' }));
  const server = manager.serversView().servers[0]!;
  await manager.setTrust(server.id, true, server.fingerprint);
  await manager.connect('session-a', 'slow');
  const tools = manager.toolsForSession('session-a');
  assert.equal(tools.list().some(tool => tool.name.endsWith('__dynamic_echo')), false);

  // Add a tool on the server; its list_changed triggers background discovery,
  // which is held for 400ms by the fixture.
  const add = tools.list().find(tool => tool.name.endsWith('__add_dynamic'));
  assert.ok(add);
  const call: ToolCall = { id: 'call-add', name: add.name, argumentsJson: '{}' };
  const prepared = await tools.prepare(call, {});
  await tools.execute(prepared, {
    runId: 'run-add', sessionId: 'session-a', toolCallId: 'call-add', signal: new AbortController().signal,
  });
  await sleep(30);
  const started = Date.now();
  const published = manager.publishReadyTurn('session-a');
  const elapsed = Date.now() - started;
  assert.equal(published, false);
  assert.ok(elapsed < 150, 'publishReadyTurn returns without waiting for discovery, took ' + String(elapsed) + 'ms');
  assert.equal(tools.list().some(tool => tool.name.endsWith('__dynamic_echo')), false);

  // Status and prepare/list reads never publish the pending catalog.
  let view = await manager.sessionView('session-a');
  for (let attempt = 0; attempt < 50 && view.servers[0]?.status.pendingToolUpdate !== true; attempt += 1) {
    await sleep(50);
    view = await manager.sessionView('session-a');
  }
  assert.equal(view.servers[0]?.status.pendingToolUpdate, true);
  assert.equal(tools.list().some(tool => tool.name.endsWith('__dynamic_echo')), false);

  assert.equal(manager.publishReadyTurn('session-a'), true);
  assert.equal(tools.list().some(tool => tool.name.endsWith('__dynamic_echo')), true);
  assert.equal(startCount(marker), 1);
  view = await manager.sessionView('session-a');
  assert.equal(view.servers[0]?.status.toolCount, 12);
  assert.equal(view.servers[0]?.status.pendingToolUpdate, false);
});

test('REST adapter validates, redacts secrets and exposes trust / connect / disconnect', async () => {
  const directory = tempDirectory();
  const marker = join(directory, 'started.log');
  const store = storeIn(directory);
  const manager = new McpManagement({ store, isSessionIdle: () => true, sessionExists: () => true });
  const app = Fastify({ logger: false });
  registerMcpManagementRoutes(app, { manager });
  try {
    const created = await app.inject({
      method: 'POST', url: '/api/mcp/servers',
      payload: {
        id: 'fixture',
        label: 'Fixture',
        transport: {
          type: 'stdio', command: process.execPath, args: [FIXTURE],
          env: { MCP_FIXTURE_START_LOG: marker, SECRET_TOKEN: 'super-secret-value' },
        },
      },
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.includes('super-secret-value'), false);
    const config = created.json().servers[0];
    assert.deepEqual(config.transport.envKeys, ['MCP_FIXTURE_START_LOG', 'SECRET_TOKEN']);

    const denied = await app.inject({
      method: 'POST', url: '/api/sessions/session-a/mcp/fixture/connect',
    });
    assert.equal(denied.statusCode, 409);
    assert.equal(denied.json().error.code, 'MCP_TRUST_REQUIRED');

    const trustedResponse = await app.inject({
      method: 'POST', url: '/api/mcp/servers/fixture/trust',
      payload: { trusted: true, expectedFingerprint: config.fingerprint },
    });
    assert.equal(trustedResponse.statusCode, 200);

    const session = await app.inject({ method: 'GET', url: '/api/sessions/session-a/mcp' });
    assert.equal(session.statusCode, 200);
    assert.equal(session.json().servers[0].status.state, 'idle');
    assert.equal(existsSync(marker), false);

    const connected = await app.inject({ method: 'POST', url: '/api/sessions/session-a/mcp/fixture/connect' });
    assert.equal(connected.statusCode, 200);
    assert.equal(connected.json().servers[0].status.state, 'ready');

    const disconnected = await app.inject({ method: 'POST', url: '/api/sessions/session-a/mcp/fixture/disconnect' });
    assert.equal(disconnected.statusCode, 200);
    assert.equal(disconnected.json().servers[0].status.state, 'idle');

    const invalid = await app.inject({ method: 'POST', url: '/api/mcp/servers', payload: { id: 'bad id' } });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error.code, 'MCP_INPUT_INVALID');

    const removed = await app.inject({ method: 'DELETE', url: '/api/mcp/servers/fixture' });
    assert.equal(removed.statusCode, 200);
    assert.equal(removed.json().servers.length, 0);
  } finally {
    await app.close();
    await manager.close();
  }
});
