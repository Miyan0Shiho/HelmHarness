import { describe, expect, it } from 'vitest';
import { estimateMessagesTokens, estimateTokens, estimateToolDefinitionsTokens } from '../src/internal/estimate.js';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';

async function exercise(chars: number, response: string) {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  const tools = new ScriptedTools();
  tools.add('read_file', { run: () => ({ content: response, isError: false }) });
  provider.enqueueEvents(toolEvents([toolCall('one', 'read_file', {})]));
  provider.onRequest = (request, index) => {
    if (index) provider.enqueueEvents(textEvents(request.tools.length === 0 ? 'brief' : 'ok'));
  };
  const runtime = createRuntime({
    store, provider, tools,
    config: {
      model: 'test', systemPrompt: 'system', contextWindowTokens: 1024, reservedOutputTokens: 128,
      contextSafetyMarginTokens: 64, compaction: { minPrefixTokens: 1, minRecentMessages: 0, targetRecentTokens: 0 },
    },
    hooks: { async afterToolUse() { return { additionalContext: '样'.repeat(chars) }; } },
  });
  try {
    const outcome = await (await runtime.submit({ sessionId: 's', requestId: 'req', text: 'read' })).done;
    return { outcome, store, provider };
  } finally { await runtime.close(); }
}

describe('budget covers post-tool context even with diagnostics disabled', () => {
  it('does not dispatch another request if the hook alone exceeds the available space', async () => {
    const { outcome, provider, store } = await exercise(900, 'ok');
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(provider.requests).toHaveLength(1);
    expect(store.eventsOfType('tool.finished')).toHaveLength(1);
    expect(store.eventsOfType('compaction.started')).toHaveLength(0);
  });

  it.each(['ok', '长'.repeat(1100)])('measures the submitted snapshot after any compaction (%#)', async response => {
    const { outcome, store, provider } = await exercise(90, response);
    expect(outcome.status, outcome.error?.message).toBe('completed');
    const answers = provider.requests.filter(r => r.tools.length);
    expect(answers).toHaveLength(2);
    expect(answers[1]?.messages.at(-1)?.content).toContain('样'.repeat(90));
    const measurements = answers.map(r => estimateMessagesTokens(r.messages, { includeAllReasoning: true })
      + estimateTokens(r.instructions) + estimateToolDefinitionsTokens(r.tools));
    expect(store.eventsOfType('message.assistant').map(e => e.budget?.inputTokens)).toEqual(measurements);
    expect(measurements.every(n => n <= 832)).toBe(true);
    expect(store.eventsOfType('compaction.completed').length).toBe(Number(response.length > 800));
  });
});
