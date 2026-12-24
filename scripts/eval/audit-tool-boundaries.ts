/** Offline mixed-approval regression. Verification counters are kept outside the product export. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRuntime } from '../../packages/runtime/dist/index.js';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { fixture } from './run-case.ts';
import { fixtureReview, saveTrace } from './trace-fixtures.ts';

async function scenario(ask: number, decision: 'approve' | 'deny') {
  const dir = fixture({ id: 'audit', prompt: 'read', files: {}, replay: [], answer: '' });
  try {
    const db = await openHarnessStore({ dataDir: dir.dataDir });
    const { sessionId } = await db.store.createSession({ cwd: dir.workspace });
    const labels = ['ONE-11', 'TWO-22', 'THREE-33'];
    const traces = new TraceStore(dir.dataDir, fixtureReview(sessionId, labels));
    traces.record({ sessionId }, 'session.opened', () => ({ origin: 'fixture' }));
    const calls = labels.map(label => ({ id: randomUUID(), name: 'read_file', argumentsJson: JSON.stringify({ label }) }));
    const hooks: number[] = [], policies: number[] = [], prepares: number[] = [], executions: number[] = [];
    let step = 0;
    const index = (id: string) => calls.findIndex(c => c.id === id);
    const runtime = createRuntime({
      store: db.store, diagnostics: traces, config: { model: 'offline', maxSteps: 2, maxProviderRetries: 0 },
      provider: { id: 'controlled', async *stream() {
        const first = step++ === 0;
        yield { type: 'turn', usage: null, message: {
          role: 'assistant', reasoning: '', content: first ? '' : 'done', toolCalls: first ? calls : [],
          finishReason: first ? 'tool_calls' : 'stop',
        } };
      } },
      hooks: { async beforeToolUse(ctx) {
        const id = index(ctx.toolCallId);
        hooks.push(id);
        return { decision: 'allow', updatedInput: { label: labels[id]!, pass: hooks.length } };
      } },
      permissions: { evaluate(ctx) {
        const id = index(ctx.toolCallId);
        policies.push(id);
        return { kind: id === ask ? 'ask' : 'allow' };
      } },
      tools: {
        list: () => [{ name: 'read_file', inputSchema: { type: 'object' }, requiresApproval: false,
          description: 'Read record', concurrency: 'read_only_parallel' }],
        async prepare(call, input) { prepares.push(index(call.id)); return { call, input }; },
        async execute({ call }) {
          executions.push(index(call.id));
          return { content: 'ok', isError: false };
        },
      },
    });
    runtime.subscribe(({ event }) => {
      if (event.type === 'approval.requested') void runtime.resolveApproval({ approvalId: event.approvalId, decision });
    });
    try {
      const outcome = await (await runtime.submit({ sessionId, requestId: randomUUID(), text: 'read' })).done;
      assert.equal(outcome.status, 'completed');
      const oracle = { ask, decision, hooks, policies, prepares, executions };
      saveTrace('mixed-' + ask + '-' + decision, traces.export({ sessionId }, await db.store.lastEventSeq(sessionId)), oracle);
      return oracle;
    } finally { await runtime.close(); traces.close(); db.close(); }
  } finally { dir.dispose(); }
}

const previous = globalThis.fetch;
try {
  globalThis.fetch = async () => { throw new Error('Network disabled'); };
  const results = [];
  for (const ask of [0, 1, 2, -1]) results.push(await scenario(ask, 'approve'), await scenario(ask, 'deny'));
  console.log(JSON.stringify(results));
} finally { globalThis.fetch = previous; }
