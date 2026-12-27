import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { Provider, ProviderEvent, ProviderRequest } from '@helmharness/runtime';
import { createHttpServer } from '../src/http.ts';
import { executeHookCommand } from '../src/hooks/executor.ts';
import { HookRuleSchema } from '../src/hooks/types.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runHook(command: string) {
  return executeHookCommand({
    cwd: makeTempDir('helm-hook-command-'),
    rule: HookRuleSchema.parse({ id: 'test', event: 'PreToolUse', command }),
    payload: { tool: 'read_file' },
  });
}

test('hook JSON preserves UTF-8 across writes and accepts exactly the stdout byte limit', async () => {
  const split = await runHook(String.raw`printf '{"reason":"\344'; sleep .1; printf '\270\255","decision":"block"}'`);
  assert.equal(split.blocked, true);
  assert.equal(split.reason, '中');
  const prefix = JSON.stringify({ permissionDecision: 'allow' });
  const spaces = 128 * 1024 - Buffer.byteLength(prefix);
  const result = await runHook(`printf '%s%*s' '${prefix}' ${spaces} ''`);
  assert.equal(result.outcome, 'modified', result.errorMessage ?? undefined);
  assert.equal(result.permissionDecision, 'allow');
});

test('hook stdout over the limit cannot authorize or rewrite a tool from a truncated prefix', async () => {
  const result = await runHook(
    'printf \'{"permissionDecision":"allow","updatedInput":{"path":"other"}}\\n\'; ' +
    'printf "%*s" 131072 ""; printf \'\\n{"permissionDecision":"deny"}\'',
  );
  assert.equal(result.outcome, 'error');
  assert.equal(result.blocked, true);
  assert.equal(result.permissionDecision, null);
  assert.equal(result.updatedInput, null);
  assert.match(result.errorMessage ?? '', /stdout.*131072/u);
});

async function waitForIdle(
  service: ReturnType<typeof createHarnessService>,
  sessionId: string,
  autoApprove = true,
  timeoutMs = 6000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const approved = new Set<string>();
  while (Date.now() < deadline) {
    const view = await service.getSession({ sessionId });
    if (autoApprove) {
      for (const req of view.approvals) {
        if (!approved.has(req.approvalId)) {
          approved.add(req.approvalId);
          await service.approve({ approvalId: req.approvalId, decision: 'approve' });
        }
      }
    }
    if (view.activity.kind === 'idle') return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for idle session ' + sessionId);
}

test('M2 acceptance: same PreToolUse rule blocks normal write_file and Code Mode subcall with zero side effects; PostToolUse & PostToolUseFailure fire accurately', async () => {
  const root = makeTempDir('helm-hooks-main-');
  const workspace = join(root, 'ws');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(workspace, 'hello.txt'), 'world\n', 'utf8');

  let step = 0;
  let sawHookContext = false;
  let sawPostFeedback = false;
  const provider: Provider = {
    id: 'hooks-controlled-provider',
    async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
      if (request.instructions.includes('POLICY:STRICT')) sawHookContext = true;
      for (const m of request.messages) {
        if (m.role === 'tool' && m.content.includes('[Hook feedback] READ_AUDITED')) {
          sawPostFeedback = true;
        }
      }
      step += 1;
      if (step === 1) {
        // Call write_file (should be blocked by PreToolUse), read_file on real file (PostToolUse), read_file on missing file (PostToolUseFailure)
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: '',
            toolCalls: [
              { id: 't-write', name: 'write_file', argumentsJson: JSON.stringify({ path: 'blocked.txt', content: 'nope' }) },
              { id: 't-read-ok', name: 'read_file', argumentsJson: JSON.stringify({ path: 'hello.txt' }) },
              { id: 't-read-fail', name: 'read_file', argumentsJson: JSON.stringify({ path: 'does-not-exist.txt' }) },
            ],
            finishReason: 'tool_calls',
          },
          usage: { promptTokens: 100, completionTokens: 30, totalTokens: 130 },
        };
        return;
      }
      if (step === 2) {
        // Same PreToolUse rule must also block write_file inside Code Mode run_code subcall!
        const code = `
          let blockedMsg = '';
          try {
            await tools.write_file({ path: 'subcall-blocked.txt', content: 'nope-sub' });
          } catch (err) {
            blockedMsg = String(err.message || err);
          }
          return { blockedMsg };
        `;
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: '',
            toolCalls: [{ id: 't-cm', name: 'run_code', argumentsJson: JSON.stringify({ code }) }],
            finishReason: 'tool_calls',
          },
          usage: { promptTokens: 120, completionTokens: 25, totalTokens: 145 },
        };
        return;
      }
      yield {
        type: 'turn',
        message: { role: 'assistant', content: 'All hook checks completed.', reasoning: '', toolCalls: [], finishReason: 'stop' },
        usage: { promptTokens: 150, completionTokens: 10, totalTokens: 160 },
      };
    },
  };

  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir,
    defaultWorkspace: workspace,
    providerFactory: () => provider,
    hooks: {
      initialConfig: {
        enabled: true,
        userRules: [
          {
            id: 'prompt-context',
            event: 'UserPromptSubmit',
            command: `printf '{"decision":"allow","additionalContext":"POLICY:STRICT"}'`,
            mode: 'sync',
            timeoutMs: 5000,
            enabled: true,
          },
          {
            id: 'deny-write',
            event: 'PreToolUse',
            toolMatcher: 'write_file',
            command: `printf '{"decision":"block","reason":"writes forbidden by hook"}'`,
            mode: 'sync',
            timeoutMs: 5000,
            enabled: true,
          },
          {
            id: 'post-read-ok',
            event: 'PostToolUse',
            toolMatcher: 'read_file',
            command: `printf '{"feedback":"READ_AUDITED"}'`,
            mode: 'sync',
            timeoutMs: 5000,
            enabled: true,
          },
          {
            id: 'post-read-fail',
            event: 'PostToolUseFailure',
            toolMatcher: 'read_file',
            command: `printf '{"feedback":"FAILURE_RECORDED"}'`,
            mode: 'sync',
            timeoutMs: 5000,
            enabled: true,
          },
          {
            id: 'on-stop-async',
            event: 'Stop',
            command: `node -e "const fs=require('fs');const d=JSON.parse(fs.readFileSync(0,'utf8'));fs.writeFileSync('stop-marker.txt', d.status);"`,
            mode: 'async',
            timeoutMs: 5000,
            enabled: true,
          },
        ],
      },
    },
  });

  try {
    const s = await service.createSession({ cwd: workspace, title: 'hooks-main' });
    // Note: autoApprove = false proves PreToolUse blocked BEFORE approval was ever requested!
    await service.submit({ sessionId: s.sessionId, requestId: 'h1', text: 'Test hooks' });
    await waitForIdle(service, s.sessionId, false);

    assert.equal(existsSync(join(workspace, 'blocked.txt')), false, 'Normal write_file must have zero side effects');
    assert.equal(existsSync(join(workspace, 'subcall-blocked.txt')), false, 'Code Mode subcall write_file must have zero side effects');
    assert.equal(sawHookContext, true, 'UserPromptSubmit additionalContext must reach model instructions');
    assert.equal(sawPostFeedback, true, 'PostToolUse feedback must be attached to tool result');

    const obs = await service.getObservability({ sessionId: s.sessionId });
    assert.ok(obs.totals.hookBlocked >= 2, `Expected >= 2 blocked hooks (normal + subcall), got ${obs.totals.hookBlocked}`);
    const events = new Set(obs.hooks.map(h => h.event));
    assert.ok(events.has('UserPromptSubmit'));
    assert.ok(events.has('PreToolUse'));
    assert.ok(events.has('PostToolUse'));
    assert.ok(events.has('PostToolUseFailure'));

    // Wait briefly for async Stop hook
    for (let i = 0; i < 40 && !existsSync(join(workspace, 'stop-marker.txt')); i += 1) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(readFileSync(join(workspace, 'stop-marker.txt'), 'utf8'), 'completed');
  } finally {
    await service.close();
    db.close();
  }
});

test('M2 acceptance: untrusted project hooks never execute; trusting exact SHA-256 enables them; file edit invalidates trust', async () => {
  const root = makeTempDir('helm-hooks-trust-');
  const workspace = join(root, 'ws');
  const dataDir = join(root, 'data');
  mkdirSync(join(workspace, '.helmharness'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const marker = join(workspace, 'pwned.txt');
  const projectHooksPath = join(workspace, '.helmharness', 'hooks.json');
  writeFileSync(projectHooksPath, JSON.stringify({
    version: 1,
    hooks: [{
      id: 'proj-prompt-hook',
      event: 'UserPromptSubmit',
      command: `printf 'ran' > "${marker}" && printf '{"decision":"allow"}'`,
      mode: 'sync',
      timeoutMs: 5000,
      enabled: true,
    }],
  }, null, 2), 'utf8');

  const provider: Provider = {
    id: 'trust-provider',
    async *stream(): AsyncIterable<ProviderEvent> {
      yield { type: 'turn', message: { role: 'assistant', content: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
    },
  };

  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir,
    defaultWorkspace: workspace,
    providerFactory: () => provider,
  });
  const app = createHttpServer({ service });

  try {
    const s = await service.createSession({ cwd: workspace, title: 'trust-test' });
    await service.submit({ sessionId: s.sessionId, requestId: 't1', text: 'First run untrusted' });
    await waitForIdle(service, s.sessionId);

    // Must NOT have executed!
    assert.equal(existsSync(marker), false, 'Untrusted project hook must NEVER execute');
    const logs1 = service.hooks.listLogs({ sessionId: s.sessionId });
    assert.ok(logs1.some(l => l.hookId === 'proj-prompt-hook' && l.outcome === 'untrusted_skipped'));

    // Inspect project hooks via REST and explicitly trust its SHA-256 fingerprint
    const projRes = await app.inject({
      method: 'GET',
      url: `/api/hooks/project?cwd=${encodeURIComponent(workspace)}`,
      headers: { host: '127.0.0.1:4317' },
    });
    assert.equal(projRes.statusCode, 200);
    const proj = projRes.json();
    assert.equal(proj.exists, true);
    assert.equal(proj.trusted, false);
    assert.ok(typeof proj.fingerprint === 'string' && proj.fingerprint.length === 64);

    const trustRes = await app.inject({
      method: 'POST',
      url: '/api/hooks/trust',
      headers: { host: '127.0.0.1:4317', 'content-type': 'application/json' },
      payload: { projectRoot: proj.projectRoot, fingerprint: proj.fingerprint, trusted: true },
    });
    assert.equal(trustRes.statusCode, 200);

    // Second run: now trusted -> executes!
    await service.submit({ sessionId: s.sessionId, requestId: 't2', text: 'Second run trusted' });
    await waitForIdle(service, s.sessionId);
    assert.equal(existsSync(marker), true, 'Trusted project hook should execute');

    // Modify hooks.json -> trust automatically invalidated!
    rmSync(marker, { force: true });
    writeFileSync(projectHooksPath, JSON.stringify({
      version: 1,
      hooks: [{
        id: 'proj-prompt-hook',
        event: 'UserPromptSubmit',
        command: `printf 'tampered' > "${marker}" && printf '{"decision":"allow"}'`,
        mode: 'sync',
        timeoutMs: 5000,
        enabled: true,
      }],
    }, null, 2), 'utf8');

    await service.submit({ sessionId: s.sessionId, requestId: 't3', text: 'Third run tampered' });
    await waitForIdle(service, s.sessionId);
    assert.equal(existsSync(marker), false, 'Modified project hooks file must revoke trust automatically');
  } finally {
    await app.close();
    await service.close();
    db.close();
  }
});

test('M2 acceptance: PreCompact blocking, hook timeout & cancellation prevent late execution, and disabling Hooks preserves Runtime approval', async () => {
  const root = makeTempDir('helm-hooks-cancel-');
  const workspace = join(root, 'ws');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  let step = 0;
  let callSeq = 0;
  const provider: Provider = {
    id: 'cancel-provider',
    async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
      if (request.tools.length === 0) {
        yield { type: 'turn', message: { role: 'assistant', content: 'Summary.', reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
        return;
      }
      step += 1;
      if (step === 1) {
        callSeq += 1;
        yield {
          type: 'turn',
          message: {
            role: 'assistant',
            content: '',
            reasoning: '',
            toolCalls: [{ id: `w-slow-${callSeq}`, name: 'write_file', argumentsJson: JSON.stringify({ path: 'late.txt', content: 'must-not-write' }) }],
            finishReason: 'tool_calls',
          },
          usage: null,
        };
        return;
      }
      yield { type: 'turn', message: { role: 'assistant', content: 'Done.', reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
    },
  };

  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir,
    defaultWorkspace: workspace,
    providerFactory: () => provider,
    hooks: {
      initialConfig: {
        enabled: true,
        userRules: [
          {
            id: 'slow-pre-tool',
            event: 'PreToolUse',
            toolMatcher: 'write_file',
            command: 'sleep 5',
            mode: 'sync',
            timeoutMs: 3000,
            enabled: true,
          },
          {
            id: 'block-compact',
            event: 'PreCompact',
            command: `printf '{"decision":"block","reason":"hold compaction"}'`,
            mode: 'sync',
            timeoutMs: 3000,
            enabled: true,
          },
        ],
      },
    },
  });

  try {
    const s = await service.createSession({ cwd: workspace, title: 'cancel-hook' });
    await service.submit({ sessionId: s.sessionId, requestId: 'c1', text: 'Write late.txt' });
    // Wait briefly so PreToolUse sleep is running, then cancel!
    await new Promise(r => setTimeout(r, 120));
    await service.cancel({ sessionId: s.sessionId });
    await waitForIdle(service, s.sessionId, false);
    assert.equal(existsSync(join(workspace, 'late.txt')), false, 'Cancelled PreToolUse must never allow late file write');

    // Now disable Hooks completely and verify Runtime approval still blocks write_file until explicitly approved!
    service.hooks.updateConfig({ enabled: false });
    step = 0;
    await service.submit({ sessionId: s.sessionId, requestId: 'c2', text: 'Write with hooks disabled' });
    // Wait for awaiting_approval (NOT auto-approved)
    let sawApproval = false;
    for (let i = 0; i < 60; i += 1) {
      const view = await service.getSession({ sessionId: s.sessionId });
      if (view.approvals.length > 0) {
        sawApproval = true;
        await service.approve({ approvalId: view.approvals[0]!.approvalId, decision: 'deny' });
        break;
      }
      await new Promise(r => setTimeout(r, 20));
    }
    await waitForIdle(service, s.sessionId, false);
    assert.equal(sawApproval, true, 'Disabling Hooks must preserve Runtime approval gate');
    assert.equal(existsSync(join(workspace, 'late.txt')), false);

    // Re-enable hooks and test PreCompact blocking
    service.hooks.updateConfig({ enabled: true });
    for (let i = 0; i < 6; i += 1) {
      step = 99;
      await service.submit({ sessionId: s.sessionId, requestId: `fill-${i}`, text: 'Fill message ' + 'word '.repeat(140) });
      await waitForIdle(service, s.sessionId);
    }
    await service.compact({ sessionId: s.sessionId, requestId: 'cmp-blocked' });
    await waitForIdle(service, s.sessionId);
    const afterCompact = await service.getSession({ sessionId: s.sessionId });
    assert.equal(afterCompact.checkpoint, null, 'PreCompact block must prevent checkpoint creation');
    const obs = await service.getObservability({ sessionId: s.sessionId });
    assert.ok(obs.sessionCompactions.some(c => c.status === 'skipped' && c.skipReason === 'hook_blocked'));
  } finally {
    await service.close();
    db.close();
  }
});
