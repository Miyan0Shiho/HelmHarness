import { describe, expect, it } from 'vitest';
import type { JsonValue } from '../src/domain/json.js';
import type { HookGateDecision } from '../src/ports/hooks.js';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';

const original = { path: 'original.txt' };

async function exercise(
  entry: 'write' | 'run_code',
  rewrite: (input: JsonValue) => HookGateDecision,
  decision: 'ask' | 'deny' = 'ask',
) {
  const provider = new ScriptedProvider();
  const store = new MemoryStore();
  const tools = new ScriptedTools();
  const evaluated: JsonValue[] = [];
  tools.add('write', {
    requiresApproval: true,
    inputSchema: {
      type: 'object', properties: { path: { type: 'string' }, metadata: {} },
      required: ['path'], additionalProperties: false,
    },
    run: () => ({ content: 'done', isError: false }),
  });
  tools.add('run_code', { run: (_, ctx) => ctx.invokeTool!('write', original) });
  provider.enqueueEvents(toolEvents([toolCall('proposal', entry, original)]));
  provider.enqueueEvents(textEvents('acknowledged'));
  const runtime = createRuntime({
    store, provider, tools,
    hooks: {
      async beforeToolUse(ctx) {
        return ctx.toolName === 'write' ? rewrite(ctx.input) : { decision: 'allow' };
      },
    },
    permissions: {
      evaluate(ctx) {
        if (ctx.toolName !== 'write') return { kind: 'allow' };
        evaluated.push(ctx.input);
        return decision === 'deny' ? { kind: 'deny', reason: 'blocked by policy' } : { kind: 'ask' };
      },
    },
  });
  runtime.subscribe(({ event }) => {
    if (event.type === 'approval.requested') void runtime.resolveApproval({ approvalId: event.approvalId, decision: 'approve' });
  });
  try {
    const run = await runtime.submit({ sessionId: 's', requestId: 'q', text: 'write' });
    expect((await run.done).status).toBe('completed');
    const receipts = entry === 'write' ? store.eventsOfType('tool.finished') : store.eventsOfType('tool.subcall.finished');
    expect(receipts).toHaveLength(1);
    expect(store.eventsOfType('message.assistant')[0]?.message.toolCalls[0]?.argumentsJson).toBe(JSON.stringify(original));
    return { evaluated, tools, store, receipt: receipts[0]!.message };
  } finally { await runtime.close(); }
}

describe.each(['write', 'run_code'] as const)('effective tool inputs via %s', entry => {
  it.each([
    { updatedInput: { path: 42 }, permissionDecision: 'allow' },
    { updatedInput: { path: 'invalid', extra: true }, permissionDecision: 'ask' },
    { updatedInput: { path: 'invalid', metadata: Infinity }, permissionDecision: undefined },
  ] as const)('rejects invalid hook rewrites before admission ($permissionDecision)', async gate => {
    const { evaluated, tools, store, receipt } = await exercise(entry, () => ({ decision: 'allow', ...gate }));
    expect(receipt.isError).toBe(true);
    expect(receipt.content).toMatch(/hook.*(schema|json)/i);
    expect(evaluated).toEqual([]);
    expect(tools.trace).not.toContain('prepare:write');
    expect(tools.trace).not.toContain('execute:write');
    expect(store.eventsOfType('approval.requested')).toEqual([]);
  });

  it('makes the validated replacement visible to policy, approval and execution', async () => {
    const replacement = { path: 'allowed.txt' };
    const { evaluated, tools, store, receipt } = await exercise(entry, () => ({ decision: 'allow', updatedInput: replacement }));
    expect(receipt.isError).toBe(false);
    expect(evaluated).toEqual([replacement]);
    expect(store.eventsOfType('approval.requested').map(event => event.input)).toEqual([replacement]);
    expect(tools.executions.at(-1)).toEqual({ name: 'write', input: replacement });
  });

  it('requires an explicit rewrite and leaves the checked input isolated from hook mutations', async () => {
    const { evaluated, tools } = await exercise(entry, input => {
      Object.assign(input as object, { path: 'implicit.txt' });
      return { decision: 'allow' };
    });
    expect(evaluated).toEqual([original]);
    expect(tools.executions.at(-1)).toEqual({ name: 'write', input: original });
  });

  it('rejects a policy denial before adapter preparation', async () => {
    const { tools, receipt } = await exercise(entry, () => ({ decision: 'allow' }), 'deny');
    expect(receipt.isError).toBe(true);
    expect(tools.trace).not.toContain('prepare:write');
  });

  it.each(['allow', 'ask'] as const)('keeps policy denial authoritative over a hook %s', async permissionDecision => {
    const rewrite = { path: 'forbidden.txt' };
    const { evaluated, tools, store, receipt } = await exercise(
      entry, () => ({ decision: 'allow', updatedInput: rewrite, permissionDecision }), 'deny',
    );
    expect(evaluated).toEqual([rewrite]);
    expect(receipt).toMatchObject({ isError: true, content: expect.stringContaining('blocked by policy') });
    expect(tools.trace).not.toContain('prepare:write');
    expect(store.eventsOfType('approval.requested')).toHaveLength(0);
  });

  it('keeps an explicit hook allow when policy would only prompt', async () => {
    const { evaluated, tools, store, receipt } = await exercise(
      entry, () => ({ decision: 'allow', permissionDecision: 'allow' }),
    );
    expect(evaluated).toEqual([original]);
    expect(receipt.isError).toBe(false);
    expect(tools.trace).toContain('execute:write');
    expect(store.eventsOfType('approval.requested')).toHaveLength(0);
  });
});
