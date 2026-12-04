import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';
import {
  McpConfigError,
  McpToolRegistry,
  McpTrustError,
  allocateMcpToolNames,
  mcpServerMetadata,
  stdioEnvironment,
  validateMcpServerConfigs,
  type McpServerConfig,
} from '../src/mcp/index.ts';

const FIXTURE = fileURLToPath(new URL('./mcp-fixtures/stdio-server.mjs', import.meta.url));
const directories: string[] = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-mcp-config-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function stdioConfig(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: 'fixture',
    trusted: true,
    transport: { type: 'stdio', command: process.execPath, args: [FIXTURE] },
    ...overrides,
  } as McpServerConfig;
}

test('an untrusted config never starts a process', async () => {
  const directory = tempDirectory();
  const marker = join(directory, 'started.log');
  const config = stdioConfig({
    trusted: false,
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [FIXTURE],
      env: { MCP_FIXTURE_START_LOG: marker },
    },
  });
  const registry = new McpToolRegistry([config]);
  assert.deepEqual(registry.list(), []);
  await assert.rejects(registry.connect('fixture'), McpTrustError);
  assert.equal(existsSync(marker), false);
  await registry.close();
});

test('tool names avoid collisions and stay provider-safe', () => {
  const identities = [
    { serverId: 'alpha', serverToolName: 'a.b' },
    { serverId: 'alpha', serverToolName: 'a b' },
    { serverId: 'beta', serverToolName: 'a.b' },
    { serverId: 'beta', serverToolName: 'x'.repeat(120) },
  ];
  const names = allocateMcpToolNames(identities);
  const values = [...names.values()];
  assert.equal(new Set(values).size, identities.length);
  for (const name of values) {
    assert.match(name, /^[A-Za-z0-9_-]{1,64}$/);
    assert.ok(name.startsWith('mcp__'));
  }
  assert.notEqual(names.get('alpha\0a.b'), names.get('alpha\0a b'));
  assert.notEqual(names.get('alpha\0a.b'), names.get('beta\0a.b'));
  assert.ok(values.includes('mcp__alpha__a_b'));
});

test('metadata never exposes env, headers, arguments or credentials', () => {
  const configs: McpServerConfig[] = [
    stdioConfig({
      id: 'stdio-server',
      transport: {
        type: 'stdio',
        command: '/usr/bin/example-server',
        args: ['--token', 'command-line-secret'],
        env: { PRIVATE_TOKEN: 'env-secret' },
      },
    }),
    {
      id: 'http-server',
      trusted: true,
      transport: {
        type: 'http',
        url: 'https://example.test/mcp',
        headers: { Authorization: 'Bearer header-secret' },
      },
    },
  ];
  const registry = new McpToolRegistry(configs);
  const serialized = JSON.stringify(registry.statuses());
  assert.doesNotMatch(serialized, /env-secret|header-secret|command-line-secret/);
  assert.doesNotMatch(serialized, /PRIVATE_TOKEN|Authorization|--token/);
  assert.match(serialized, /https:\/\/example\.test/);
  assert.equal(mcpServerMetadata(configs[1]!).endpointOrigin, 'https://example.test');
});

test('stdio environment inherits only PATH unless explicitly allowed', () => {
  const previous = process.env.HELMHARNESS_TEST_MODEL_KEY;
  process.env.HELMHARNESS_TEST_MODEL_KEY = 'must-not-leak';
  try {
    const environment = stdioEnvironment({ FIXTURE_MODE: '1' });
    const keys = Object.keys(environment).sort();
    assert.deepEqual(keys, ['FIXTURE_MODE', 'PATH'].filter(key => key === 'FIXTURE_MODE' || process.env.PATH !== undefined).sort());
    assert.equal(environment.HELMHARNESS_TEST_MODEL_KEY, undefined);
    assert.equal(environment.FIXTURE_MODE, '1');
  } finally {
    if (previous === undefined) delete process.env.HELMHARNESS_TEST_MODEL_KEY;
    else process.env.HELMHARNESS_TEST_MODEL_KEY = previous;
  }
});

test('config validation rejects unsafe or ambiguous settings', () => {
  assert.throws(() => validateMcpServerConfigs([stdioConfig({ id: 'bad id' })]), McpConfigError);
  assert.throws(() => validateMcpServerConfigs([stdioConfig({ id: 'a' }), stdioConfig({ id: 'a' })]), McpConfigError);
  assert.throws(() => validateMcpServerConfigs([stdioConfig({ requestTimeoutMs: 10 })]), McpConfigError);
  assert.throws(
    () => validateMcpServerConfigs([{
      id: 'http',
      trusted: true,
      transport: { type: 'http', url: 'https://user:pass@example.test/mcp' },
    }]),
    McpConfigError,
  );
  assert.throws(
    () => validateMcpServerConfigs([{
      id: 'http',
      trusted: true,
      transport: { type: 'http', url: 'https://example.test/mcp', headers: { 'X-Test': 'line\nbreak' } },
    }]),
    McpConfigError,
  );
  assert.throws(() => validateMcpServerConfigs([stdioConfig({ trusted: 'yes' as unknown as boolean })]), McpConfigError);
});
