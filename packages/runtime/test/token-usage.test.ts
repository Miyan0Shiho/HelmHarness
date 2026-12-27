import { describe, expect, it } from 'vitest';
import type { TraceFields } from '@helmharness/contracts';
import type { TokenUsage } from '../src/domain/messages.js';
import type { Provider } from '../src/ports/provider.js';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedTools } from './support/scripted-tools.js';

const basic = { promptTokens: 640, completionTokens: 5, totalTokens: 645 };
const hit = { ...basic, cachedPromptTokens: 110 };
const miss = { ...basic, cacheMissPromptTokens: 530 };
const reasoning = { ...basic, reasoningTokens: 3 };
const combined = { ...hit, ...miss, ...reasoning };
const reply = { role: 'assistant' as const, content: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop' as const };

async function run(stream: readonly TokenUsage[], terminal: TokenUsage | null, trace: boolean) {
  const provider: Provider = {
    id: 'mock',
    async *stream() {
      for (const usage of stream) yield { type: 'usage', usage };
      yield { type: 'turn', message: reply, usage: terminal };
    },
  };
  const store = new MemoryStore();
  let finish: TraceFields | undefined;
  const runtime = createRuntime({
    store, provider, tools: new ScriptedTools(),
    ...(trace ? { diagnostics: { record(_scope, kind, fields) {
      if (kind === 'provider.finished') finish = fields({
        text: () => ({}), ref: () => 'ref', model: () => 'model', tool: () => 'tool',
      });
    } } } : {}),
  });
  try {
    const outcome = await (await runtime.submit({ sessionId: 's', requestId: 'r', text: 'test' })).done;
    expect(outcome.status).toBe('completed');
    const messages = store.eventsOfType('message.assistant');
    expect(messages).toHaveLength(1);
    expect(messages[0]?.message).toEqual(reply);
    return { usage: messages[0]?.usage, finish };
  } finally { await runtime.close(); }
}

describe('cumulative provider usage', () => {
  it.each([
    { kind: 'duplicate totals', stream: [basic, basic], terminal: basic, expected: basic },
    { kind: 'disjoint compatible fields', stream: [hit, reasoning], terminal: miss, expected: combined },
    { kind: 'omitted terminal usage', stream: [combined, basic], terminal: null, expected: combined },
    { kind: 'explicit zero cache hits', stream: [{ ...basic, cachedPromptTokens: 0 }], terminal: basic,
      expected: { ...basic, cachedPromptTokens: 0 } },
  ])('preserves $kind without losing details or counting twice', async ({ stream, terminal, expected }) => {
    const { usage, finish } = await run(stream, terminal, true);
    expect(usage).toEqual(expected);
    expect(finish).toMatchObject({ validTerminal: true, usageState: 'settled', usage: expected });
    expect((await run(stream, terminal, false)).usage).toEqual(expected);
  });

  it.each([
    { kind: 'inconsistent total', stream: [], terminal: { ...basic, totalTokens: 644 } },
    { kind: 'negative counts', stream: [{ ...basic, reasoningTokens: -1 }], terminal: basic },
    { kind: 'invalid reasoning', stream: [], terminal: { ...basic, reasoningTokens: 6 } },
    { kind: 'contradictory cache split', stream: [hit], terminal: { ...miss, cacheMissPromptTokens: 531 } },
    { kind: 'non-adjacent contradiction', stream: [hit, basic], terminal: { ...hit, cachedPromptTokens: 120 } },
    { kind: 'changing totals', stream: [basic, { ...basic, completionTokens: 6, totalTokens: 646 }], terminal: basic },
  ])('keeps the answer but withholds $kind from the journal and diagnostics', async ({ stream, terminal }) => {
    const { usage, finish } = await run(stream, terminal, true);
    expect(finish).toMatchObject({ validTerminal: true, usageState: 'conflicting', usage: null });
    expect(usage).toBeNull();
    expect((await run(stream, terminal, false)).usage).toBeNull();
  });

  it('copies only recognized numeric fields at the time of the report', async () => {
    const callerOwned = { ...basic, extra: 'not-token-telemetry' };
    const result = await run([callerOwned], null, false);
    callerOwned.promptTokens = 999;
    expect(result.usage).toStrictEqual(basic);
  });
});
