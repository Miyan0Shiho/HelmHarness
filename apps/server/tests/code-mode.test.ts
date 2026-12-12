import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ToolExecutionContext, ToolResult } from '@helmharness/runtime';
import { createCodeModeTools } from '../src/code-mode/index.ts';

async function execute(code: string, options: { timeoutMs?: number; context?: Partial<ToolExecutionContext> } = {}) {
  const registry = createCodeModeTools();
  const input = { code, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) };
  const call = { id: 'program', name: 'run_code', argumentsJson: JSON.stringify(input) };
  return registry.execute(await registry.prepare(call, input), {
    runId: 'run', sessionId: 'session', toolCallId: 'program', signal: new AbortController().signal,
    invokeTool: async () => ({ content: 'tool result', isError: false }), ...options.context,
  });
}

test('JavaScript async calls batch, filter and emit selected data without intermediate results', async () => {
  let concurrent = 0;
  let maximum = 0;
  const result = await execute(`
    const values = await Promise.all([1,2,3].map(id => tools.lookup({id})));
    console.log('selected');
    return values.map(x => x.structuredContent.id).filter(id => id > 1);
  `, { context: { invokeTool: async (_name, input) => {
    concurrent += 1; maximum = Math.max(concurrent, maximum);
    await delay(15); concurrent -= 1;
    return { content: 'SECRET LARGE INTERMEDIATE BODY', isError: false, structuredContent: input };
  } } });
  assert.equal(result.isError, false, result.content);
  assert.equal(result.content, 'selected\n[2,3]');
  assert.equal(maximum, 3);
  assert.doesNotMatch(result.content, /SECRET/);
});

test('QuickJS has no Node, filesystem, network or host Function constructor capabilities', async () => {
  const result = await execute(`return [typeof process, typeof require, typeof fetch,
    typeof WebSocket, typeof Function('return this')().process];`);
  assert.equal(result.isError, false, result.content);
  assert.equal(result.content, '["undefined","undefined","undefined","undefined","undefined"]');
  const imported = await execute(`return import('node:fs')`);
  assert.equal(imported.isError, true);
  const first = await execute('globalThis.saved = 42; return saved');
  const second = await execute('return typeof saved');
  assert.equal(first.content, '42');
  assert.equal(second.content, '"undefined"');
});

test('infinite CPU loops, infinite microtasks, unresolvable promises and output overflow terminate', async () => {
  for (const code of ['while (true) {}', 'await new Promise(() => {})',
    'await (async function again() { await Promise.resolve(); return again(); })()']) {
    const start = Date.now();
    const result = await execute(code, { timeoutMs: 40 });
    assert.equal(result.isError, true, code);
    assert.ok(Date.now() - start < 2000, result.content);
  }
  const overflow = await execute(`console.log('x'.repeat(70000))`);
  assert.equal(overflow.isError, true);
  assert.match(overflow.content, /64 KiB/);
});

test('recursive calls and call budgets reject, and tool errors may be caught as ToolCallError', async () => {
  const recursive = await execute(`await tools.run_code({code:'return 1'})`);
  assert.equal(recursive.isError, true);
  assert.match(recursive.content, /Recursive/);
  const budget = await execute(`await Promise.all(Array.from({length:65}, () => tools.echo({})))`);
  assert.equal(budget.isError, true);
  assert.match(budget.content, /limit exceeded/);
  const denied = await execute(`try { await tools.write_file({}); } catch(e) { return [e.name,e.toolResult.isError]; }`, {
    context: { invokeTool: async () => ({ content: 'denied', isError: true }) },
  });
  assert.equal(denied.isError, false, denied.content);
  assert.equal(denied.content, '["ToolCallError",true]');
});

test('unawaited admitted calls drain before return; cancellation propagates to in-flight calls', async () => {
  let settled = false;
  const result = await execute(`tools.slow({}); return 'done'`, { context: { invokeTool: async () => {
    await delay(20); settled = true; return { content: 'saved', isError: false };
  } } });
  assert.equal(result.isError, false, result.content);
  assert.equal(settled, true);
  const controller = new AbortController();
  let receivedSignal = false;
  const execution = execute(`await tools.wait({})`, { context: {
    signal: controller.signal,
    invokeTool: async (_name, _input, options): Promise<ToolResult> => {
      await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => {
        receivedSignal = true; resolve();
      }, { once: true }));
      return { content: 'cancelled', isError: true };
    },
  } });
  await delay(20); controller.abort();
  const cancelled = await execution;
  assert.equal(cancelled.isError, true);
  assert.equal(receivedSignal, true);
  assert.match(cancelled.content, /cancelled/);
});

test('JSON boundary rejects lossy values and excessive arguments', async () => {
  for (const code of ['return NaN', 'return {x:undefined}', 'return 1n',
    `await tools.echo({x:'x'.repeat(1100000)})`]) {
    const result = await execute(code);
    assert.equal(result.isError, true, code);
  }
  const memory = await execute(`return 'x'.repeat(60000000)`);
  assert.equal(memory.isError, true);
  assert.match(memory.content, /memory/i);
  const boundedDiagnostic = await execute(`throw 'x'.repeat(100000)`);
  assert.equal(boundedDiagnostic.isError, true);
  assert.ok(boundedDiagnostic.content.length <= 4200);
});
