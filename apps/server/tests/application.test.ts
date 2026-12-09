import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('../../web', import.meta.url));
const mcpFixture = fileURLToPath(new URL('./mcp-fixtures/stdio-server.mjs', import.meta.url));

test('application shutdown cancels a live HTTP MCP connect before waiting for HTTP drain', async t => {
  if (!existsSync(join(webRoot, 'node_modules/ws'))) {
    t.skip('frontend transport dependencies must be installed with pnpm bootstrap');
    return;
  }
  const { createApplication } = await import('../src/application.ts');
  const { createDshBackend } = await import('../src/dsh/index.ts');
  const directory = mkdtempSync('/tmp/hh-app-close-');
  const workspace = join(directory, 'workspace');
  mkdirSync(workspace);
  const application = await createApplication({
    workspace, dataDir: join(directory, 'data'), webRoot, demo: true, environment: {},
    backendFactory: service => createDshBackend(service, { approvalTransport: 'waterfall' }),
  });
  const pidFile = join(directory, 'child.pid');
  const rpcLog = join(directory, 'rpc.log');
  const startLog = join(directory, 'starts.log');
  const abort = new AbortController();
  const phases: string[] = [];
  const closeService = application.service.close.bind(application.service);
  application.service.close = async () => {
    phases.push('service-closing');
    await closeService();
    phases.push('service-closed');
  };
  application.app.addHook('preClose', async () => { phases.push('http-draining'); });
  application.app.addHook('onClose', async () => { phases.push('http-closed'); });
  application.app.addHook('onResponse', async request => { phases.push('response:' + request.url); });
  let childPid: number | undefined;
  let deadline: NodeJS.Timeout | undefined;
  try {
    const { sessionId } = await application.service.createSession({});
    const configured = await application.service.mcp.createServer({ id: 'slow', requestTimeoutMs: 20000, transport: {
      type: 'stdio', command: process.execPath, args: [mcpFixture], env: {
        MCP_FIXTURE_PID_FILE: pidFile, MCP_FIXTURE_RPC_LOG: rpcLog, MCP_FIXTURE_START_LOG: startLog,
        MCP_FIXTURE_RECORD_TOOLS: '1', MCP_FIXTURE_FIRST_LIST_DELAY_MS: '15000',
      },
    } });
    const config = configured.servers[0]; assert.ok(config);
    await application.service.mcp.setTrust(config.id, true, config.fingerprint);
    const origin = await application.listen(0);
    const request = fetch(`${origin}/api/sessions/${sessionId}/mcp/slow/connect`, {
      method: 'POST', signal: abort.signal,
    }).then(async response => {
      phases.push('response-status:' + response.status);
      await response.text(); phases.push('response-read'); return response.status;
    }, () => 'cancelled');
    const started = Date.now();
    while (!existsSync(rpcLog) || !readFileSync(rpcLog, 'utf8').includes('tools/list')) {
      assert.ok(Date.now() - started < 5000, 'fixture must enter its delayed tools/list request');
      await delay(10);
    }
    childPid = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0);
    const closingAt = Date.now();
    const timeout = new Promise<'timeout'>(resolve => { deadline = setTimeout(() => resolve('timeout'), 6000); });
    assert.equal(await Promise.race([application.close().then(() => 'closed'), timeout]), 'closed', JSON.stringify(phases));
    assert.ok(Date.now() - closingAt < 6000, 'close must cancel the 15-second remote wait');
    const deadAt = Date.now();
    for (;;) {
      try { process.kill(childPid, 0); }
      catch (error) {
        assert.ok(error instanceof Error && 'code' in error);
        assert.equal(error.code, 'ESRCH');
        break;
      }
      assert.ok(Date.now() - deadAt < 1000, 'shutdown must reap its MCP child');
      await delay(10);
    }
    assert.notEqual(await Promise.race([request, timeout]), 'timeout');
    assert.equal(readFileSync(startLog, 'utf8').trim().split('\n').length, 1);
    await application.close();
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    abort.abort();
    application.app.server.closeAllConnections();
    // Also releases the fixture when proving the old sequential close fails.
    await application.service.close();
    await application.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
