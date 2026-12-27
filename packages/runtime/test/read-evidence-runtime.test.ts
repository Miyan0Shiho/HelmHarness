import { createHash } from 'node:crypto';
import { it, expect, describe } from 'vitest';
import { ReadIndex } from '../src/context/read-index.js';
import { ProviderError } from '../src/domain/errors.js';
import { estimateMessagesTokens, estimateTokens, estimateToolDefinitionsTokens } from '../src/internal/estimate.js';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const earlier = 'Data: r34 paused';
const files: Record<string, string> = {
  'earlier.tsv': 'unrelated\n'.repeat(42) + earlier + '\n',
  'new.txt': 'recheck r34 now\n',
};
const sessionId = 'run';
type Scenario = 'ok' | 'redirect' | 'feedback' | 'hook-permission' | 'revoked' | 'steering' | 'retry' | 'write' | 'other';
async function run(test: Scenario) {
  const provider = new ScriptedProvider(), tools = new ScriptedTools();
  const store = new MemoryStore(), index = new ReadIndex(sessionId);
  const read = (id: string, path: string) => toolEvents([toolCall(id, 'read_file', { path })]);
  let permit = true;
  const runtime = createRuntime({
    provider, store, tools,
    config: { maxProviderRetries: 2, readLoopPolicy: 'off',
      compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 0 } },
    readEvidence: {
      index,
      authorize: v => permit && v.sessionId === sessionId && v.sha256 === digest(files[v.path]!),
    },
    hooks: {
      async beforeToolUse(c) {
        if (test === 'redirect' && c.toolCallId === 'first')
          return { decision: 'allow', updatedInput: { path: 'earlier.tsv' } };
        if (test === 'hook-permission' && c.toolCallId === 'first')
          return { decision: 'allow', permissionDecision: 'allow' };
        return { decision: 'allow' };
      },
      async afterToolUse(c) {
        if (test === 'feedback' && c.toolCallId === 'first') return { feedback: 'extra material' };
        return {};
      },
    },
  });
  tools.add('read_file', {
    async run(input, c) {
      const path = (input as { path: string }).path;
      const body = files[path]!, lines = body.split('\n').length;
      if (c.toolCallId === 'second') {
        if (test === 'revoked') permit = false;
        if (test === 'steering') await runtime.steer({ sessionId, runId: c.runId, requestId: 'r3', text: 'Cancel the lookup.' });
      }
      c.onFileRead?.({ relativePath: path, start: 0, end: lines, headerMode: 'physical', physicalLines: lines - 1,
        lines, exactUtf8: true, selectedChars: body.length, returnedChars: body.length, bytes: Buffer.byteLength(body),
        sha256: digest(body) });
      return { content: path + ' — lines 1-' + (lines - 1) + ' of ' + (lines - 1) + '\n' + body, isError: false };
    },
  });
  tools.add('write_file', { run() { return { content: 'r34', isError: false }; } });
  const submit = async (id: string, text: string) =>
    (await runtime.submit({ sessionId, requestId: id, text })).done;
  try {
    provider.enqueueEvents(read('first', 'earlier.tsv'));
    provider.enqueueEvents(textEvents('Initial conclusion.', { reasoning: 'OLD-INTERNAL-TEXT' }));
    expect((await submit('r1', 'Check initial files.')).status).toBe('completed');
    provider.enqueueEvents(textEvents('Incomplete note.'));
    expect((await (await runtime.compact({ sessionId, requestId: 'summary' })).done).status).toBe('compacted');

    if (test === 'write') provider.enqueueEvents(toolEvents([toolCall('second','write_file',{ path:'output' })]));
    else provider.enqueueEvents(read('second', 'new.txt'));
    if (test === 'retry') provider.enqueue({ kind: 'error',
      error: new ProviderError('provider_network','network',{ retriable:true }) });
    provider.enqueueEvents(textEvents('Final.'));
    const status = await submit('r2', test === 'other' ? 'r34' : 'Follow the amendment.');
    return { status, requests: provider.requests, store, executions: tools.executions };
  } finally { await runtime.close(); }
}

describe('source projection without diagnostics or the progress guard', () => {
  it('keeps all durable messages unchanged and charges the exact new projection', async () => {
    const { status, requests, store, executions } = await run('ok');
    expect(status.status).toBe('completed');
    const q = requests.at(-1)!;
    expect(q.messages.at(-1)?.role).toBe('tool');
    expect(q.messages.at(-1)?.content).toContain(earlier);
    expect(JSON.stringify(q)).not.toContain('OLD-INTERNAL-TEXT');
    expect(executions).toHaveLength(2);
    expect(store.eventsOfType('tool.finished')[1]!.message.content).not.toContain(earlier);
    const projectionTokens = estimateMessagesTokens(q.messages, { includeAllReasoning: true });
    const budget = store.eventsOfType('message.assistant').at(-1)!.budget;
    expect(budget).toMatchObject({ projectionTokens,
      inputTokens: projectionTokens + estimateTokens(q.instructions) + estimateToolDefinitionsTokens(q.tools) });
  });

  it.each(['redirect','feedback','hook-permission','revoked','steering','write'] as const)('does not recover using %s', async variant => {
    const { status, requests, executions } = await run(variant);
    expect(status.status).toBe('completed');
    expect(JSON.stringify(requests.at(-1))).not.toContain(earlier);
    expect(executions).toHaveLength(2);
  });

  it('does not retry an authorization-scoped request, even if the provider can retry', async () => {
    const { status, requests, store } = await run('retry');
    expect(status.status).toBe('failed');
    expect(requests.at(-1)!.messages.at(-1)?.content).toContain(earlier);
    expect(store.eventsOfType('provider.retrying')).toHaveLength(0);
  });

  it('rechecks the query after a new user submission', async () => {
    const { requests } = await run('other');
    const first = requests.at(-2)!;
    expect(first.messages.at(-1)).toMatchObject({ role: 'system' });
    expect(first.messages.at(-1)?.content).toContain('["earlier.tsv",43]');
    expect(JSON.stringify(first)).not.toContain(earlier);
  });
});
