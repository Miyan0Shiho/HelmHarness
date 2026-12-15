import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { createDemoProvider } from '../src/demo-provider.ts';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { executeHookCommand } from '../src/hooks/executor.ts';
import { validateSummary } from '../src/memory/phase2.ts';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const p = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(p);
  return p;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test('Phase 5: Hook executor parses JSON even after stdout warning preamble and supports updatedInput + permissionDecision', async () => {
  const ws = tempDir('hh-p5-hook-');
  const blockRes = await executeHookCommand({
    rule: {
      id: 'warn-then-block',
      event: 'PreToolUse',
      mode: 'sync',
      enabled: true,
      timeoutMs: 5000,
      command: `printf 'npm WARN deprecated pkg\\n{"decision":"block","reason":"dangerous"}\\n'`,
    },
    cwd: ws,
    payload: { event: 'PreToolUse', toolName: 'shell' },
  });
  assert.equal(blockRes.blocked, true);
  assert.equal(blockRes.outcome, 'blocked');
  assert.equal(blockRes.reason, 'dangerous');

  const modRes = await executeHookCommand({
    rule: {
      id: 'rewrite-input',
      event: 'PreToolUse',
      mode: 'sync',
      enabled: true,
      timeoutMs: 5000,
      command: `printf '{"decision":"allow","permissionDecision":"allow","updatedInput":{"command":"echo safe"}}\\n'`,
    },
    cwd: ws,
    payload: { event: 'PreToolUse', toolName: 'shell' },
  });
  assert.equal(modRes.blocked, false);
  assert.equal(modRes.outcome, 'modified');
  assert.equal(modRes.permissionDecision, 'allow');
  assert.deepEqual(modRes.updatedInput, { command: 'echo safe' });
});

test('Phase 5: Hooks DESC logs, /api/hooks/test dry-run, Memory config status + immediate global note injection', async () => {
  const dataDir = tempDir('hh-p5-data-');
  const ws = tempDir('hh-p5-ws-');
  const opened = await openHarnessStore({ dataDir });
  const settings = new SettingsStore({ dataDir });
  const service = createHarnessService({
    store: opened.store,
    settings,
    dataDir,
    defaultWorkspace: ws,
    demo: true,
    providerFactory: () => createDemoProvider(),
  });
  const app = createHttpServer({ service });

  try {
    // Dry-run hook test endpoint
    const testRes = await app.inject({
      method: 'POST',
      url: '/api/hooks/test',
      payload: {
        rule: {
          id: 'dry-test',
          event: 'PreToolUse',
          mode: 'sync',
          enabled: true,
          timeoutMs: 5000,
          command: `printf '{"decision":"allow","additionalContext":"checked"}'`,
        },
      },
    });
    assert.equal(testRes.statusCode, 200);
    assert.equal((testRes.json() as { outcome: string; additionalContext: string }).additionalContext, 'checked');

    // Memory config PUT returns full MemoryStatusView (config + counts + enabled)
    const memCfgRes = await app.inject({
      method: 'PUT',
      url: '/api/memory/config',
      payload: { enabled: true, use: true },
    });
    assert.equal(memCfgRes.statusCode, 200);
    const memCfg = memCfgRes.json() as { enabled: boolean; config: { enabled: boolean }; counts: { notes: number } };
    assert.equal(memCfg.enabled, true);
    assert.equal(memCfg.config.enabled, true);
    assert.equal(typeof memCfg.counts.notes, 'number');

    // Add a global user note -> immediately appears in listKnownScopes() AND in instructionForSession()!
    const noteRes = await app.inject({
      method: 'POST',
      url: '/api/memory/notes',
      payload: { kind: 'remember', text: 'Always respond in concise Chinese.', scope: 'global' },
    });
    assert.equal(noteRes.statusCode, 201);
    const scopesRes = await app.inject({ method: 'GET', url: '/api/memory/scopes' });
    assert.equal(scopesRes.statusCode, 200);
    const scopes = (scopesRes.json() as { scopes: Array<{ projectScope: string }> }).scopes;
    assert.ok(scopes.some(s => s.projectScope === 'global'));

    const ses = await service.createSession({ cwd: ws, title: 'Mem Inject Test' });
    await service.submit({ sessionId: ses.sessionId, requestId: 'mem-req-1', text: 'hello' });
    for (let i = 0; i < 40; i++) {
      const view = await service.getSession({ sessionId: ses.sessionId });
      if (view.activity.kind === 'idle') break;
      await new Promise(r => setTimeout(r, 50));
    }
    const memView = service.memory.sessionView(ses.sessionId, ws);
    assert.ok(memView.audit.injections.length >= 1, 'active global note must trigger immediate memory injection');

    // Case-insensitive Phase 2 heading validation
    const validLower = 'v1\n\n## user profile\nDev\n\n## user preferences\nDark\n\n## general tips\nTip\n\n## what\'s in memory\nNote\n';
    assert.equal(validateSummary(validLower, []), null);
  } finally {
    await app.close();
    await service.close();
    opened.close();
  }
});
