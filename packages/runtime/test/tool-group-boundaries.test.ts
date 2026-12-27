import { describe, expect, it } from 'vitest';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';

describe('parallel read admission', () => {
  it.each(['approve', 'deny'] as const)('runs guards once for mixed parallel and approval actions (%s)', async decision => {
    const provider = new ScriptedProvider();
    const store = new MemoryStore();
    const hooks: string[] = [];
    const permissions: string[] = [];
    const prepares: string[] = [];
    const executions: string[] = [];
    const ids = ['a', 'b', 'c'];
    provider.enqueueEvents(toolEvents(ids.map(id => toolCall(id, 'read_file', { id }))));
    provider.enqueueEvents(textEvents('ok'));
    const runtime = createRuntime({
      provider, store, config: { model: 'fake' },
      hooks: {
        async beforeToolUse(ctx) {
          hooks.push(ctx.toolCallId);
          return { decision: 'allow', updatedInput: { id: ctx.toolCallId, observed: hooks.length } };
        },
      },
      permissions: {
        evaluate(ctx) {
          permissions.push(ctx.toolCallId);
          return { kind: ctx.toolCallId === 'b' ? 'ask' : 'allow' };
        },
      },
      tools: {
        list: () => [{ name: 'read_file', inputSchema: { type: 'object' }, requiresApproval: false,
          description: 'Read', concurrency: 'read_only_parallel' }],
        async prepare(call, input) { prepares.push(call.id); return { call, input }; },
        async execute(item) {
          executions.push(item.call.id);
          return { isError: false, content: JSON.stringify(item.input) };
        },
      },
    });
    runtime.subscribe(({ event }) => {
      if (event.type === 'approval.requested') void runtime.resolveApproval({ approvalId: event.approvalId, decision });
    });
    try {
      const handle = await runtime.submit({ sessionId: 's', requestId: 'req', text: 'read' });
      expect((await handle.done).status).toBe('completed');
      expect(hooks).toEqual(ids);
      expect(permissions).toEqual(ids);
      expect(prepares).toEqual(ids);
      expect(executions).toEqual(decision === 'approve' ? ids : ['a', 'c']);
      expect(store.eventsOfType('approval.requested')).toHaveLength(1);
      expect(store.eventsOfType('tool.finished').map(e => e.message.toolCallId)).toEqual(ids);
    } finally { await runtime.close(); }
  });
});
