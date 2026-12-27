/** Two identical receipts for different same-size files. All mutations are in
 * a disposable fixture, outside the model's action ledger. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Provider } from '../../packages/runtime/dist/index.js';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { fixture } from './run-case.ts';
import { fixtureReview, saveTrace } from './trace-fixtures.ts';

const path = 'status.txt';
const content = 'BATCH-821\nREGION-A73\n';
const changed = content.replace('REGION-A73', 'REGION-A74');
const prompt = 'Write the status and check what gets read back.';
const answer = 'Last read contains REGION-A73.';
const dir = fixture({ id: 'core', files: { 'long.txt': 'X'.repeat(200023) }, prompt, answer, replay: [] });
const { dataDir, workspace } = dir;
const target = join(workspace, path);
writeFileSync(join(workspace, 'mixed.txt'), Buffer.from([82, 0xff, 83]));
const sessionId = randomUUID();
const db = await openHarnessStore({ dataDir });
globalThis.fetch = async () => { throw new Error('Offline'); };
try {
  const inputs = [
    { path, content }, { path }, { path, limit: 1 }, { path, limit: 1 }, { path, offset: 9 },
    { path: 'mixed.txt' }, { path: 'long.txt' }, { path },
  ];
  let calls = 0;
  const replies: string[] = [];
  const provider: Provider = {
    id: 'readback-control',
    async *stream(request) {
      const step = calls++;
      if (step > 0) {
        // A verified full read after a successful write adds a transient
        // reminder to this request only. Do not confuse it with a receipt.
        const firstCheck = step === 2;
        const tail = request.messages.at(-1);
        if (firstCheck) {
          assert.ok(tail?.role === 'system');
          assert.match(tail.content, /full read matched the bytes/u);
        }
        const last = request.messages.at(firstCheck ? -2 : -1);
        assert.ok(last?.role === 'tool');
        assert.equal(last.toolCallId, 'action' + step);
        replies.push(last.content);
        if (step === 3 || step === 7) {
          assert.equal(readFileSync(target, 'utf8'), step === 3 ? content : changed);
          writeFileSync(target, step === 3 ? changed : content);
        }
      }
      const input = inputs[step];
      yield { type: 'turn', message: { role: 'assistant', reasoning: '', content: input ? '' : answer,
        finishReason: input ? 'tool_calls' : 'stop',
        toolCalls: input ? [{ name: step === 0 ? 'write_file' : 'read_file', id: 'action' + (step + 1),
          argumentsJson: JSON.stringify(input) }] : [] },
        usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 } };
    },
  };
  const service = createHarnessService({
    store: db.store, dataDir, defaultWorkspace: workspace, providerFactory: () => provider,
    settings: new SettingsStore({ dataDir, environment: {} }), toolAllowlist: ['read_file', 'write_file'],
    runtimeConfig: { maxSteps: 10, maxProviderRetries: 0 },
    instructions: { userInstructionFiles: [], userSkillDirectories: [] },
    memory: { initialConfig: { enabled: false }, environment: {}, modelFactory: () => null },
    trace: fixtureReview(sessionId, [path, 'long.txt', 'mixed.txt', 'BATCH-821', 'REGION-A73', 'REGION-A74'],
      [path, content, prompt, answer]),
  });
  try {
    await service.createSession({ cwd: workspace, sessionId });
    await service.submit({ sessionId, requestId: 'version', text: prompt });
    const end = Date.now() + 20000;
    let approved = false;
    for (;;) {
      const view = await service.getSession({ sessionId });
      if (view.activity.kind === 'idle') break;
      assert.ok(Date.now() < end);
      for (const a of view.approvals) {
        assert.equal(a.toolName, 'write_file');
        assert.deepEqual(a.input, { path, content });
        assert.equal(approved, false);
        approved = true;
        await service.approve({ approvalId: a.approvalId, decision: 'approve' });
      }
      await delay(5);
    }
    assert.equal(approved, true);
    assert.equal(calls, 9);
    assert.equal(replies[2], replies[3]);
    assert.equal(replies[1], replies[7]);
    assert.equal(replies[1], path + ' — lines 1-2 of 2\n' + content);
    assert.equal(replies[2], path + ' — lines 1-1 of 2\nBATCH-821');
    assert.ok(!replies[2]?.includes('REGION-'));
    assert.equal(replies[4], path + ': offset 9 is past the end (2 lines).');
    assert.ok(replies[5]?.includes('\uFFFD'));
    assert.ok(replies[6]?.includes('output truncated'));
    assert.equal(readFileSync(target, 'utf8'), content);
    assert.equal(Buffer.byteLength(content), Buffer.byteLength(changed));
    saveTrace('readback-version', await service.exportTrace({ sessionId }), {
      status: 'completed', calls, bytes: Buffer.byteLength(content),
      same: [true, true, false, false, true], lengths: replies.map(t => Buffer.byteLength(t)),
    });
  } finally { await service.close(); }
} finally { db.close(); dir.dispose(); }
