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

class FakeRegistry implements ToolRegistry {
  readonly label: string;
  readonly requiresApproval: boolean;
  readonly definitions: ToolDefinition[];
  listCalls = 0;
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
    this.listCalls += 1;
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

test('prepare uses the same-round list snapshot instead of refreshing child definitions', async () => {
  const first = new FakeRegistry('first', ['read_file']);
  const second = new FakeRegistry('second', []);
  const composite = createCompositeTools([first, second]);

  // Runtime opens a turn with this list() snapshot. The returned definition
  // is what validates the tool call for the whole turn.
  const snapshot = composite.list();
  const original = snapshot[0];
  assert.ok(original !== undefined);
  const listCallsAfterSnapshot = [first.listCalls, second.listCalls];

  // A provider changes its catalog after the turn opened. This is exactly the
  // race the old prepare() refresh would have exposed.
  first.definitions.splice(0, first.definitions.length);
  second.definitions.push({ ...original, description: 'second provider version' });
  first.definitions.push({
    ...original,
    name: 'new_after_snapshot',
    description: 'registered mid-turn',
  });

  const prepared = await composite.prepare(call('same-round', 'read_file'), { path: 'a.txt' });
  const result = await composite.execute(prepared, context('same-round'));

  assert.equal(result.content, 'first:read_file');
  assert.deepEqual(second.executions, []);
  assert.deepEqual(first.executions, [
    { name: 'read_file', id: 'same-round', aborted: false },
  ]);
  // prepare() must not call child list() again.
  assert.deepEqual([first.listCalls, second.listCalls], listCallsAfterSnapshot);
  // The definition object held by the open turn still has the old schema.
  assert.equal(snapshot[0], original);
  assert.equal(snapshot[0]?.description, 'first read_file');
  await assert.rejects(
    () => composite.prepare(call('new-tool', 'new_after_snapshot'), {}),
    ToolInputError,
  );

  // A later explicit list() is the next snapshot point and may switch routes.
  const refreshed = composite.list().find(definition => definition.name === 'read_file');
  assert.equal(refreshed?.description, 'second provider version');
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
