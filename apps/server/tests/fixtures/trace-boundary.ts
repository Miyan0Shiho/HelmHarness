/** Called only by the metadata boundary test in a new, disposable directory. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeSync } from 'node:fs';
import { basename } from 'node:path';
import { observeModel, type DiagnosticPort, type Provider } from '@helmharness/runtime';
import { TraceStore } from '../../src/observability/trace-store.ts';

const [dir, target] = process.argv.slice(2);
assert.ok(dir && basename(dir).startsWith('helm-metadata-exit-') && target);
const trace = new TraceStore(dir);
const diagnostics: DiagnosticPort = { record(scope, kind, factory) {
  trace.record(scope, kind, factory);
  if (scope.step === 1 && kind === target) {
    writeSync(1, '1');
    // Stop at the synchronous return, before another event, read or graceful close.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
    process.exit(87);
  }
} };
const sessionId = 'test-session';
const runId = randomUUID();
const user = { role: 'user' as const, content: 'private-inventory-query' };
const reasoning = 'private-inventory-reasoning';
const call = { id: 'action-1', name: 'read_file', argumentsJson: '{"path":"private-inventory-input"}' };
const tail = Array.from({ length: 94 }, (_, i) =>
  ({ role: 'user' as const, content: 'private-inventory-'.repeat(10) + i }));
const request = { model: 'deepseek-flash', instructions: '', tools: [], messages: [
  user, { role: 'assistant' as const, content: '', reasoning, toolCalls: [call], finishReason: 'tool_calls' as const },
  { role: 'tool' as const, toolCallId: call.id, content: 'private-inventory-return', isError: false }, ...tail,
] };
const body = JSON.stringify({ model: request.model, messages: [
  user, { role: 'assistant', content: null, reasoning_content: reasoning,
    tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: call.argumentsJson } }] },
  { role: 'tool', tool_call_id: call.id, content: 'private-inventory-return' }, ...tail,
] });
const usage = { promptTokens: 10, completionTokens: 1, totalTokens: 11 };
const provider: Provider = { id: 'offline', async *stream(_, { observer }) {
  observer!.dispatch(body, 'custom');
  observer!.forwarded!(body, 'replay', 'unchanged');
  observer!.headers(200);
  yield { type: 'usage', usage };
  yield { type: 'turn', usage, message: {
    role: 'assistant', content: 'done', reasoning: '', toolCalls: [], finishReason: 'stop',
  } };
} };
trace.record({ sessionId }, 'session.opened', () => ({}));
for (const step of [0, 1]) {
  const scope = { sessionId, runId, step, modelCallId: randomUUID(), purpose: 'answer' as const };
  for await (const _ of observeModel(diagnostics, scope, provider, request, new AbortController().signal)) { /* drain */ }
}
assert.fail('Missed stop point');
