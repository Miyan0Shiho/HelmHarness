import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ReadIndex } from '../src/context/read-index.js';
import { ProviderError } from '../src/domain/errors.js';
import { estimateMessagesTokens, estimateTokens, estimateToolDefinitionsTokens } from '../src/internal/estimate.js';
import type { Provider, ProviderEvent, ProviderRequest } from '../src/ports/provider.js';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';

type Variant = 'granted' | 'legacy' | 'revoked' | 'throws' | 'unknown' | 'late' | 'retry';
async function exercise(variant: Variant, reportOnly = false) {
  const store = new MemoryStore();
  const tools = new ScriptedTools();
  const index = new ReadIndex('s');
  const files = ['left.txt', 'right.txt'];
  const content = (path: string) => 'READ_BODY_' + path + '_' + 'x'.repeat(290);
  const hash = (body: string) => createHash('sha256').update(body).digest('hex');
  const requests: ProviderRequest[] = [];
  const checks: string[] = [];
  let summarized = false;
  let retry = false;
  let lateSnapshot: (() => void) | undefined;
  store.seed('s', [{ role: 'user', content: 'old '.repeat(740) },
    { role: 'assistant', content: 'done', reasoning: '', toolCalls: [], finishReason: 'stop' }]);
  tools.add('read_file', { async run(input, ctx) {
    const { path } = input as { path: string };
    const body = content(path);
    if (variant !== 'unknown' || path !== files[0]) {
      const observe = () => ctx.onFileRead?.({
        relativePath: path, sha256: hash(body), bytes: Buffer.byteLength(body), start: 0, end: 1, lines: 1,
        headerMode: 'physical', physicalLines: 1, exactUtf8: true, selectedChars: body.length, returnedChars: body.length,
      });
      if (variant === 'late' && path === files[0]) lateSnapshot = observe;
      else observe();
    }
    return { content: path + ' — lines 1-1 of 1\n' + body, isError: false };
  } });
  const provider: Provider = {
    id: 'recent-reads',
    async *stream(request): AsyncIterable<ProviderEvent> {
      if (request.instructions === 'summarize') {
        summarized = true;
        yield* textEvents('short note');
        return;
      }
      requests.push(request);
      if (requests.length === 1) {
        yield* toolEvents(files.map(path => toolCall(path, 'read_file', { path })));
        return;
      }
      if (variant === 'retry' && !retry) {
        retry = true;
        throw new ProviderError('provider_network', 'offline', { retriable: true });
      }
      yield* textEvents('answer');
    },
  };
  const runtime = createRuntime({
    store, tools, provider,
    ...(variant === 'late' ? { hooks: { async afterToolUse() {
      lateSnapshot?.();
      lateSnapshot = undefined;
      return {};
    } } } : {}),
    config: {
      systemPrompt: 'answer', maxSteps: 2, reserveFinalReport: reportOnly, preserveRecentReads: true,
      maxProviderRetries: 1, contextWindowTokens: 1024, reservedOutputTokens: 128, contextSafetyMarginTokens: 8,
      compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 0, summaryInstructions: 'summarize' },
    },
    ...(variant === 'legacy' ? {} : { readEvidence: {
      index,
      authorize({ path, sha256, sessionId }) {
        checks.push(path);
        if (variant === 'throws' && path === files[0] && summarized) throw new Error('unavailable');
        return sessionId === 's' && sha256 === hash(content(path)) && !retry &&
          !(variant === 'revoked' && path === files[0] && summarized);
      },
    } }),
  });
  try {
    const outcome = await (await runtime.submit({ sessionId: 's', requestId: 'q', text: 'Check both' })).done;
    expect(summarized).toBe(true);
    expect(store.checkpointOf('s')?.cutIndex).toBe(6);
    expect(store.eventsOfType('tool.finished')).toHaveLength(2);
    return { store, requests, outcome, checks, last: requests.at(-1)! };
  } finally { await runtime.close(); }
}

describe.each([false, true])('recent reads across a full automatic cut (reportOnly=%s)', reportOnly => {
  it.each(['granted', 'legacy', 'revoked', 'throws', 'unknown', 'late'] as const)('projects the complete group conservatively in %s mode', async variant => {
    const { store, outcome, requests, last, checks } = await exercise(variant, reportOnly);
    expect(requests).toHaveLength(2);
    const missing = variant === 'unknown' || variant === 'late';
    expect(checks).toEqual(variant === 'legacy' ? [] : missing ? ['right.txt'] : ['left.txt', 'right.txt']);
    expect(outcome.status).toBe(reportOnly ? 'failed' : 'completed');
    if (reportOnly) expect(outcome.error?.code).toBe('TOOL_LOOP_LIMIT');
    const carried = variant === 'granted' || variant === 'legacy';
    const receipts = last.messages.filter(m => m.role === 'tool');
    expect(receipts).toHaveLength(carried ? 2 : 0);
    if (carried) expect(receipts).toEqual(store.eventsOfType('tool.finished').map(e => e.message));
    else {
      expect(last.messages.some(m => m.role === 'assistant' && m.toolCalls.length)).toBe(false);
      expect(JSON.stringify(last)).not.toContain('READ_BODY_');
      expect(JSON.stringify(last)).not.toContain('left.txt');
    }
    const projectionTokens = estimateMessagesTokens(last.messages, { includeAllReasoning: !reportOnly });
    expect(store.eventsOfType('message.assistant').at(-1)?.budget).toMatchObject({
      projectionTokens, inputTokens: projectionTokens + estimateTokens(last.instructions) + estimateToolDefinitionsTokens(last.tools),
    });
  });
});

it('does not retry a carried group once its source grant can have expired', async () => {
  const { store, requests, outcome, last } = await exercise('retry');
  expect(outcome.status).toBe('failed');
  expect(requests).toHaveLength(2);
  expect(last.messages.filter(m => m.role === 'tool')).toHaveLength(2);
  expect(store.eventsOfType('provider.retrying')).toHaveLength(0);
});
