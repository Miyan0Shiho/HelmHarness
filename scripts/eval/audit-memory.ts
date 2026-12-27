/** Real service and memory stores, fixed local answers. All data is synthetic and the workspaces are isolated. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Provider } from '../../packages/runtime/dist/index.js';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { MINIMAL_SUMMARY } from '../../apps/server/src/memory/phase2.ts';
import { fixture } from './run-case.ts';
import { fixtureReview, saveTrace } from './trace-fixtures.ts';

const modes = ['present', 'withdraw', 'during', 'erase', 'invalid', 'length', 'change', 'retained'] as const;
const task = { id: 'core' as const, files: {}, prompt: 'Acknowledge the local handover.', replay: [], answer: 'End.' };
const tag = 'VAULT-A18';
const keep = 'RETAIN-B53';
const sentinel = 'SYNTHETIC_MEMO_NEVER_EXPORT';
const summary = MINIMAL_SUMMARY.replace('## User preferences', '## User preferences\n- ' + tag + ' ' + sentinel);
globalThis.fetch = async () => { throw new Error('Offline test'); };

async function scenario(mode: typeof modes[number]) {
  const dir = fixture(task);
  const { workspace, dataDir } = dir;
  const sessionId = randomUUID();
  const db = await openHarnessStore({ dataDir });
  try {
    let phase: 'answer' | 'merge' = 'merge';
    const inputs: Array<{ tag: boolean; keep: boolean }> = [];
    let merges = 0, updated = false;
    let intervening = () => {};
    const provider: Provider = {
      id: 'synthetic-memo',
      async *stream(request) {
        const merge = phase === 'merge';
        if (merge) {
          assert.equal(request.tools.length, 0);
          assert.equal(++merges, 1);
          assert.ok(request.messages.some(m => m.content.includes(tag)));
          intervening();
        } else {
          inputs.push({ tag: request.instructions.includes(tag), keep: request.instructions.includes(keep) });
        }
        const content = !merge ? task.answer : mode === 'invalid' ? sentinel : summary;
        yield { type: 'turn', message: { role: 'assistant', reasoning: '', content,
          finishReason: merge && mode === 'length' ? 'length' : 'stop', toolCalls: [] },
          usage: { promptTokens: 20, completionTokens: 6, totalTokens: 26 } };
      },
    };
    const service = createHarnessService({
      store: db.store, dataDir, defaultWorkspace: workspace, providerFactory: () => provider,
      settings: new SettingsStore({ dataDir, environment: {} }), toolAllowlist: [],
      runtimeConfig: { maxSteps: 2, maxProviderRetries: 0 },
      instructions: { userInstructionFiles: [], userSkillDirectories: [] },
      memory: { initialConfig: { enabled: true, generate: true, use: true }, environment: {} },
      trace: fixtureReview(sessionId, [tag, keep]),
    });
    try {
      await service.createSession({ cwd: workspace, sessionId });
      const mem = service.memory;
      mem.updateSessionFlags(sessionId, { generate: false });
      const scope = mem.scopeForCwd(workspace);
      const note = mem.addNote({ sessionId, scope, kind: 'remember', text: tag + ' ' + sentinel });
      const retract = () => { assert.ok(mem.retractNote(note.noteId)); updated = true; };
      const add = () => mem.addNote({ sessionId, scope, kind: 'remember', text: keep });
      if (mode === 'retained') add();
      if (mode === 'during') intervening = retract;
      if (mode === 'erase') intervening = () => { mem.deleteAll(scope); updated = true; };
      const report = await mem.consolidate({ scope });
      assert.equal(report.claimed, 0);
      assert.equal(merges, 1);
      // Read immediately after the control change, without an intervening rebuild.
      mem.updateConfig({ generate: false });
      phase = 'answer';
      const ask = async (requestId: string) => {
        await service.submit({ sessionId, requestId, text: task.prompt });
        const deadline = Date.now() + 10000;
        while ((await service.getSession({ sessionId })).activity.kind !== 'idle') {
          assert.ok(Date.now() < deadline);
          await delay(5);
        }
      };
      await ask('first');
      if (mode === 'withdraw' || mode === 'retained') retract();
      if (mode === 'change') add();
      await ask('second');
      assert.equal(inputs.length, 2);
      const cached = mem.getSummary(scope);
      const view = mem.sessionView(sessionId, workspace);
      assert.equal(view.summaryState === 'stale', mode === 'withdraw' || mode === 'retained');
      if (view.summaryState === 'stale') assert.equal(view.summary, null);
      assert.equal(inputs[0]?.tag, !['during', 'erase'].includes(mode));
      assert.equal(inputs[1]?.tag, !['during', 'erase', 'withdraw', 'retained'].includes(mode));
      assert.equal(inputs[1]?.keep, ['retained', 'change'].includes(mode));
      assert.equal(report.scopesUpdated, Number(cached !== null));
      assert.equal(report.phase2, ['during', 'erase'].includes(mode) ? 'superseded' :
        ['length', 'invalid'].includes(mode) ? 'failed' : 'updated');
      const control = { mode, inputs, merges, report: report.phase2, updates: report.scopesUpdated,
        cached: cached !== null, stale: cached?.inputSignature.startsWith('stale:') ?? false,
        support: mem.listNotes(scope).some(n => n.text.includes(tag)), intervention: updated };
      const main = await service.exportTrace({ sessionId });
      const background = await service.exportBackgroundTrace();
      for (const b of [main, background]) {
        const text = JSON.stringify(b);
        assert.ok(!text.includes(sentinel) && !text.includes(note.noteId));
      }
      saveTrace('memo-' + mode, main, { ...control, status: 'completed' });
      saveTrace('merge-' + mode, background, control);
      console.log(JSON.stringify(control));
    } finally { await service.close(); }
  } finally { db.close(); dir.dispose(); }
}
for (const mode of modes) await scenario(mode);
