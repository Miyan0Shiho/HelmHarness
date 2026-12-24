/** Exercise real Code Mode with fixed local programs and no user data. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Provider } from '../../packages/runtime/dist/index.js';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { fixture } from './run-case.ts';
import { fixtureReview, saveTrace } from './trace-fixtures.ts';

const codes = {
  filtered: `const docs = await Promise.all(['a.txt','b.txt'].map(path => tools.read_file({path})));
    return docs.map(d => d.content.includes('target')); `,
  mixed: `return await Promise.all(['saved.txt','candidate.txt'].map(async path => {
    try { await tools.write_file({path, content: path}); return true; } catch { return false; }
  }));`,
  failed: `await tools.write_file({path:'saved.txt',content:'saved.txt'});
    throw new Error('Local exercise finished after the write');`,
  invalid: `try { await tools.write_file({path:'candidate.txt'}); return true; } catch { return false; }`,
  timeout: `await tools.write_file({path:'candidate.txt',content:'candidate.txt'});`,
};
const files = { 'a.txt': 'PART-A73 target', 'b.txt': 'PART-B69 second' };
const task = { id: 'core' as const, files, prompt: 'Check the local bundle.', replay: [], answer: 'acknowledged' };
const markers = ['PART-A73', 'PART-B69', 'saved.txt', 'candidate.txt', 'a.txt', 'b.txt', '[true,false]'];
globalThis.fetch = async () => { throw new Error('Local run only'); };

async function exercise(mode: keyof typeof codes) {
  const dir = fixture(task);
  const { dataDir, workspace } = dir;
  const sessionId = randomUUID();
  const db = await openHarnessStore({ dataDir });
  try {
    let calls = 0;
    const args = JSON.stringify({ code: codes[mode], timeoutMs: mode === 'timeout' ? 1300 : 12000 });
    const visible: string[] = [];
    const provider: Provider = {
      id: 'controlled-children',
      async *stream(request) {
        const first = ++calls === 1;
        if (!first) {
          const receipts = request.messages.filter(m => m.role === 'tool');
          assert.equal(receipts.length, 1);
          assert.equal(receipts[0]!.toolCallId, 'parent');
          const input = receipts[0]!.content;
          visible.push(...markers.filter(t => input.includes(t)));
          assert.ok(!input.includes('PART-A73') && !input.includes('PART-B69'));
          if (mode === 'filtered' || mode === 'mixed') assert.ok(input.includes('[true,false]'));
        }
        yield { type: 'turn', message: { role: 'assistant', reasoning: '', content: first ? '' : task.answer,
          finishReason: first ? 'tool_calls' : 'stop',
          toolCalls: first ? [{ name: 'run_code', id: 'parent', argumentsJson: args }] : [] },
          usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 } };
      },
    };
    const service = createHarnessService({
      store: db.store, dataDir, defaultWorkspace: workspace, providerFactory: () => provider,
      settings: new SettingsStore({ dataDir, environment: {} }), toolAllowlist: ['run_code', 'read_file', 'write_file'],
      runtimeConfig: { maxSteps: 2, maxProviderRetries: 0 },
      instructions: { userInstructionFiles: [], userSkillDirectories: [] },
      memory: { initialConfig: { enabled: false }, environment: {}, modelFactory: () => null },
      trace: fixtureReview(sessionId, markers.map(t => t === '[true,false]' ? { label: 'BITMAP', literal: t } : t), ['saved.txt', 'candidate.txt', 'a.txt', 'b.txt', task.prompt, task.answer]),
    });
    try {
      await service.createSession({ cwd: workspace, sessionId });
      await service.submit({ sessionId, requestId: 'nested', text: task.prompt });
      const approved = new Set<string>();
      const deadline = Date.now() + 20000;
      for (;;) {
        const view = await service.getSession({ sessionId });
        if (view.activity.kind === 'idle') break;
        assert.ok(Date.now() < deadline, 'Timed out awaiting local program');
        for (const a of view.approvals) {
          if (approved.has(a.approvalId)) continue;
          assert.equal(a.toolName, 'write_file');
          assert.ok(a.input && typeof a.input === 'object' && !Array.isArray(a.input));
          const path = a.input['path'];
          assert.ok(path === 'saved.txt' || path === 'candidate.txt');
          assert.equal(a.input['content'], path);
          assert.ok(!existsSync(join(workspace, path)));
          approved.add(a.approvalId);
          if (mode !== 'timeout') {
            await service.approve({ approvalId: a.approvalId, decision: path === 'saved.txt' ? 'approve' : 'deny' });
          }
        }
        await delay(5);
      }
      if (mode === 'timeout') {
        const [approvalId] = approved;
        assert.ok(approvalId);
        await assert.rejects(service.approve({ approvalId, decision: 'approve' }));
      }
      const events = (await db.store.listEvents({ sessionId })).map(r => r.event);
      const children = events.filter(e => e.type === 'tool.subcall.finished');
      const parent = events.find(e => e.type === 'tool.finished');
      assert.ok(parent);
      assert.equal(calls, 2);
      const written = existsSync(join(workspace, 'saved.txt'));
      if (written) assert.equal(readFileSync(join(workspace, 'saved.txt'), 'utf8'), 'saved.txt');
      assert.equal(written, ['mixed', 'failed'].includes(mode));
      assert.equal(existsSync(join(workspace, 'candidate.txt')), false);
      for (const [p, s] of Object.entries(files)) assert.equal(readFileSync(join(workspace, p), 'utf8'), s);
      const control = { mode, calls, visible, written, parentError: parent.message.isError,
        asked: approved.size, approvals: events.filter(e => e.type === 'approval.resolved').map(e => e.decision).sort(),
        starts: events.filter(e => e.type === 'tool.subcall.started').length,
        children: children.length, childErrors: children.filter(e => e.message.isError).length, status: 'completed' };
      assert.equal(children.length, ['mixed', 'filtered'].includes(mode) ? 2 : 1);
      saveTrace('nested-' + mode, await service.exportTrace({ sessionId }), control);
      console.log(JSON.stringify(control));
    } finally { await service.close(); }
  } finally { db.close(); dir.dispose(); }
}
for (const mode of Object.keys(codes) as (keyof typeof codes)[]) await exercise(mode);
