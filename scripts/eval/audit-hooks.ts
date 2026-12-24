/** Local lifecycle probes. Fixed commands only. No user configuration and no network. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Provider } from '../../packages/runtime/dist/index.js';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { fixture } from './run-case.ts';
import { fixtureReview, saveTrace } from './trace-fixtures.ts';

const modes = ['off', 'unmatched', 'untrusted', 'async', 'error', 'denied'] as const;
const task = { id: 'core' as const, files: {}, prompt: 'Store one test receipt.', replay: [], answer: 'end' };
const memo = { path: 'memo.txt', content: 'LOCAL-RECEIPT' };
const args = JSON.stringify(memo);
const sentinel = 'HIDDEN_HOOK_STIMULUS';
globalThis.fetch = async () => { throw new Error('Offline test'); };

async function exercise(mode: typeof modes[number]) {
  const dir = fixture(task);
  const { workspace, dataDir } = dir;
  const sessionId = randomUUID();
  const rule = {
    id: 'audit-receipt', event: 'PreToolUse' as const, mode: mode === 'async' ? 'async' as const : 'sync' as const,
    command: `printf '${sentinel}' >&2; exit 1`, timeoutMs: 3000, enabled: true,
    toolMatcher: mode === 'unmatched' ? 'read_file' : 'write_file',
  };
  if (mode === 'untrusted') {
    mkdirSync(join(workspace, '.helmharness'));
    writeFileSync(join(workspace, '.helmharness', 'hooks.json'), JSON.stringify({ version: 1, hooks: [rule] }));
  }
  const db = await openHarnessStore({ dataDir });
  try {
    let calls = 0;
    const provider: Provider = {
      id: 'hook-control',
      async *stream() {
        const first = ++calls === 1;
        yield { type: 'turn', message: { role: 'assistant', reasoning: '', content: first ? '' : task.answer,
          finishReason: first ? 'tool_calls' : 'stop',
          toolCalls: first ? [{ name: 'write_file', id: 'receipt', argumentsJson: args }] : [] },
          usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 } };
      },
    };
    const service = createHarnessService({
      store: db.store, dataDir, defaultWorkspace: workspace, providerFactory: () => provider,
      settings: new SettingsStore({ dataDir, environment: {} }), toolAllowlist: ['write_file'],
      runtimeConfig: { maxSteps: 2, maxProviderRetries: 0 },
      instructions: { userInstructionFiles: [], userSkillDirectories: [] },
      memory: { initialConfig: { enabled: false }, environment: {}, modelFactory: () => null },
      trace: fixtureReview(sessionId, [memo.path, memo.content], [args, memo.path, task.prompt, task.answer]),
      hooks: { initialConfig: { enabled: mode !== 'off', userRules: mode === 'untrusted' ? [] : [rule] } },
    });
    const file = join(workspace, memo.path);
    try {
      await service.createSession({ cwd: workspace, sessionId });
      await service.submit({ sessionId, requestId: 'receipt-test', text: task.prompt });
      const deadline = Date.now() + 12000;
      let asked = 0;
      const decision = mode === 'denied' ? 'deny' : 'approve';
      const expected = !['off', 'unmatched'].includes(mode);
      for (;;) {
        const view = await service.getSession({ sessionId });
        if (view.activity.kind === 'idle' && (!expected || service.hooks.listLogs({ sessionId }).length)) break;
        assert.ok(Date.now() < deadline, 'Timed out awaiting hook and tool');
        for (const a of view.approvals) {
          assert.equal(a.toolName, 'write_file');
          assert.ok(a.input && typeof a.input === 'object' && !Array.isArray(a.input));
          assert.equal(a.input['path'], memo.path);
          assert.equal(a.input['content'], memo.content);
          assert.equal(++asked, 1);
          assert.equal(existsSync(file), false);
          await service.approve({ approvalId: a.approvalId, decision });
        }
        await delay(5);
      }
      const logs = service.hooks.listLogs({ sessionId });
      const written = existsSync(file);
      if (written) assert.equal(readFileSync(file, 'utf8'), memo.content);
      assert.equal(written, decision === 'approve');
      assert.equal(calls, 2);
      assert.equal(asked, 1);
      assert.equal(logs.length, Number(expected));
      const outcome = logs[0]?.outcome ?? null;
      if (expected) assert.equal(outcome, mode === 'untrusted' ? 'untrusted_skipped' : 'error');
      const error = logs[0]?.errorMessage ?? '';
      const errorClass = outcome !== 'error' ? null : error.includes('ENOENT') ? 'spawn_missing'
        : error === sentinel ? 'nonzero_exit' : /EACCES|EPERM/.test(error) ? 'spawn_denied' : 'process_error';
      const control = { mode, calls, decision, asked, written, outcome, errorClass, status: 'completed' };
      const bundle = await service.exportTrace({ sessionId });
      assert.ok(!JSON.stringify(bundle).includes(sentinel));
      saveTrace('hook-' + mode, bundle, control);
      console.log(JSON.stringify(control));
    } finally { await service.close(); }
  } finally { db.close(); dir.dispose(); }
}
for (const mode of modes) await exercise(mode);
