import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  JsonValue,
  PreparedToolCall,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
  ToolRegistry,
  ToolResult,
} from '@helmharness/runtime';
import { ToolInputError } from '@helmharness/runtime';
import { createCompositeTools } from '../src/tools/composite.ts';
import { bindMutation, preparedMutation } from '../src/tools/workspace-mutation.ts';

class FakeRegistry implements ToolRegistry {
  readonly label: string;
  readonly requiresApproval: boolean;
  readonly definitions: ToolDefinition[];
  readonly prepares: string[] = [];
  readonly executions: Array<{ readonly name: string; readonly id: string; readonly aborted: boolean }> = [];

  constructor(label: string, names: readonly string[], requiresApproval = false) {
    this.label = label;
    this.requiresApproval = requiresApproval;
    this.definitions = names.map(name => ({
      name,
      description: this.label + ' ' + name,
      inputSchema: { type: 'object', additionalProperties: true },
      requiresApproval: this.requiresApproval,
    }));
  }

  list(): readonly ToolDefinition[] {
    return this.definitions;
  }

  async prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
    this.prepares.push(call.id);
    return { call, input };
  }

  async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    this.executions.push({
      name: prepared.call.name,
      id: prepared.call.id,
      aborted: context.signal.aborted,
    });
    return { content: this.label + ':' + prepared.call.name, isError: false };
  }
}

function call(id: string, name: string): ToolCall {
  return { id, name, argumentsJson: '{}' };
}

function context(id: string, signal = new AbortController().signal): ToolExecutionContext {
  return { runId: 'run-1', sessionId: 'session-1', toolCallId: id, signal };
}

test('composite registry rejects duplicate tool names from different providers', () => {
  const first = new FakeRegistry('first', ['read_file']);
  const second = new FakeRegistry('second', ['shell', 'read_file']);
  assert.throws(() => createCompositeTools([first, second]), ToolInputError);
});

test('composite routes by provider, not by reused call id', async () => {
  const files = new FakeRegistry('files', ['read_file']);
  const browser = new FakeRegistry('browser', ['browser_screenshot']);
  const composite = createCompositeTools([files, browser]);

  const fileCall = await composite.prepare(call('same-id', 'read_file'), { path: 'a.txt' });
  const browserCall = await composite.prepare(call('same-id', 'browser_screenshot'), {});
  // Execute out of prepare order to prove the route is bound per prepared
  // object rather than looked up by the shared call id.
  const browserResult = await composite.execute(browserCall, context('same-id'));
  const fileResult = await composite.execute(fileCall, context('same-id'));

  assert.equal(browserResult.content, 'browser:browser_screenshot');
  assert.equal(fileResult.content, 'files:read_file');
  assert.deepEqual(files.executions, [{ name: 'read_file', id: 'same-id', aborted: false }]);
  assert.deepEqual(browser.executions, [{ name: 'browser_screenshot', id: 'same-id', aborted: false }]);
});

test('composite preserves host write path semantics without changing the approved input', async () => {
  const host = new FakeRegistry('files', ['write_file', 'read_file'], true);
  const nested = createCompositeTools([createCompositeTools([host])]);
  const name = { path: 'a\\b', content:'x' };
  host.prepare = async (call, input) => ({ call, input, backslashSeparates:true });
  const file = await nested.prepare(call('w', 'write_file'), name);
  assert.equal(file.input, name);
  assert.equal(file.backslashSeparates, true);
  assert.equal((await nested.prepare(call('r', 'read_file'), {})).backslashSeparates, undefined);
  assert.equal((await nested.execute(file, context('w'))).content, 'files:write_file');
  host.prepare = async (call, input) => ({ call, input, get backslashSeparates(): boolean {
    return assert.fail('do not inspect optional accessors');
  } });
  assert.equal((await nested.prepare(call('w2', 'write_file'), name)).backslashSeparates, undefined);
});

test('nested composites forward private file receipts only to the exact preparation', async () => {
  const files = new FakeRegistry('files', ['write_file'], true);
  files.prepare = async (call, input) => {
    const prepared = { call, input };
    bindMutation(prepared, [{ canonical: '/private/file', digest: null, mode: null }]);
    return prepared;
  };
  files.execute = async prepared => {
    preparedMutation(prepared)!.published.set('/private/file', Buffer.from('published'));
    return { content: 'OK', isError: false };
  };
  const tools = createCompositeTools([createCompositeTools([files])]);
  const first = await tools.prepare(call('same', 'write_file'), {});
  const second = await tools.prepare(call('same', 'write_file'), {});
  await tools.execute(first, context('same'));
  assert.equal(preparedMutation(first)?.published.get('/private/file')?.toString(), 'published');
  assert.equal(preparedMutation(second)?.published.size, 0);
  assert.equal(preparedMutation({ ...first }), undefined);
  assert.equal(JSON.stringify(first), JSON.stringify({ call: first.call, input: {} }));
});

test('composite rejects forged prepared values and values from another composite', async () => {
  const registry = new FakeRegistry('files', ['read_file']);
  const composite = createCompositeTools([registry]);
  const other = createCompositeTools([registry]);
  const forged = { call: call('c1', 'read_file'), input: {} };
  await assert.rejects(() => composite.execute(forged, context('c1')), ToolInputError);

  const prepared = await composite.prepare(call('c1', 'read_file'), {});
  await assert.rejects(() => other.execute(prepared, context('c1')), ToolInputError);
  await assert.rejects(() => composite.execute(prepared, context('different-id')), ToolInputError);
});

test('composite preserves approval metadata and forwards cancellation untouched', async () => {
  const desktop = new FakeRegistry('desktop', ['click'], true);
  const composite = createCompositeTools([desktop]);
  const definitions = composite.list();
  assert.equal(definitions[0]?.requiresApproval, true);

  const controller = new AbortController();
  controller.abort();
  const prepared = await composite.prepare(call('c1', 'click'), {});
  const result = await composite.execute(prepared, context('c1', controller.signal));
  assert.equal(result.content, 'desktop:click');
  assert.equal(desktop.executions[0]?.aborted, true);
});

test('composite rejects an unknown tool name without calling any provider', async () => {
  const registry = new FakeRegistry('files', ['read_file']);
  const composite = createCompositeTools([registry]);
  await assert.rejects(
    () => composite.prepare(call('c1', 'missing_tool'), {}),
    ToolInputError,
  );
  assert.deepEqual(registry.prepares, []);
});

test('a changed provider is published only on the next explicit catalog snapshot', async () => {
  const first = new FakeRegistry('first', ['changed_tool']);
  const second = new FakeRegistry('second', []);
  const composite = createCompositeTools([first, second]);
  const published = composite.list();
  assert.equal(published[0]?.description, 'first changed_tool');
  const moved = first.definitions.pop();
  assert.ok(moved);
  second.definitions.push({ ...moved, description: 'second changed_tool' });
  const prepared = await composite.prepare(call('old-snapshot', 'changed_tool'), {});
  assert.equal((await composite.execute(prepared, context('old-snapshot'))).content, 'first:changed_tool');
  assert.equal(composite.list()[0]?.description, 'second changed_tool');
  const next = await composite.prepare(call('new-snapshot', 'changed_tool'), {});
  assert.equal((await composite.execute(next, context('new-snapshot'))).content, 'second:changed_tool');
});
