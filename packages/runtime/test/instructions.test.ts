import { describe, expect, it } from 'vitest';
import { createRuntime } from '../src/runtime.js';
import { BoundedProvider, assistantText, assistantToolCall } from './support/bounded-provider.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';
import { deferred, waitFor } from './support/deferred.js';

describe('host instructions at model boundaries', () => {
  it('keeps newly activated skills through automatic compaction without duplicating durable history', async () => {
    const store = new MemoryStore();
    const tools = new ScriptedTools();
    let active = false;
    tools.add('skill', { run: () => {
      active = true;
      return { content: 'Skill loaded. ' + 'past observation '.repeat(1_000), isError: false };
    } });
    const provider = new BoundedProvider({
      availableTokens: 1_104,
      summary: () => 'A skill was activated. Continue the task.',
      main: index => index === 0 ? assistantToolCall('activate', 'skill', {}) : assistantText('Continued.'),
    });
    const loadedFor: string[] = [];
    const runtime = createRuntime({ store, provider, tools,
      instructions: { async load({ sessionId, signal }) {
        expect(signal.aborted).toBe(false);
        loadedFor.push(sessionId);
        return active ? 'Project rules. ACTIVE SKILL: inspect actual results.' : 'Project rules. Skill catalog.';
      } },
      config: {
        systemPrompt: 'Stable harness instructions.', contextWindowTokens: 1_200,
        reservedOutputTokens: 64, contextSafetyMarginTokens: 32,
        compaction: { minPrefixTokens: 1, targetRecentTokens: 1, minRecentMessages: 2, maxToolResultChars: 300 },
      },
    });
    try {
      const run = await runtime.submit({ sessionId: 'project', requestId: 'first', text: 'Use the skill.' });
      expect((await run.done).status).toBe('completed');
      expect(store.checkpointOf('project')).not.toBeNull();
      const main = provider.requests.filter(request => !request.instructions.includes('compact, factual summary'));
      expect(main).toHaveLength(2);
      expect(main[0]?.instructions).toContain('Skill catalog.');
      expect(main[1]?.instructions).toContain('ACTIVE SKILL: inspect actual results.');
      expect(main[1]?.instructions).toContain('Stable harness instructions.');
      expect(provider.summaryCalls).toBeGreaterThan(0);
      expect(loadedFor).toEqual(['project', 'project']);
      expect(JSON.stringify(store.messagesOf('project'))).not.toContain('ACTIVE SKILL:');
      const next = await runtime.submit({ sessionId: 'project', requestId: 'second', text: 'Continue.' });
      expect((await next.done).status).toBe('completed');
      expect(provider.requests.at(-1)?.instructions).toContain('ACTIVE SKILL:');
    } finally { await runtime.close(); }
  });

  it('rejects an expanded instruction set before sending an oversized next request', async () => {
    const store = new MemoryStore();
    const tools = new ScriptedTools();
    const provider = new ScriptedProvider();
    let active = false;
    tools.add('skill', { run: () => { active = true; return { content: 'Activated.', isError: false }; } });
    provider.enqueueEvents(toolEvents([toolCall('activate', 'skill', {})]));
    provider.enqueueEvents(textEvents('This must never be requested.'));
    const runtime = createRuntime({ store, tools, provider,
      instructions: { async load() { return active ? 'instruction '.repeat(3_000) : 'Catalog.'; } },
      config: { systemPrompt: 'Stable.', contextWindowTokens: 1_200, reservedOutputTokens: 64, contextSafetyMarginTokens: 32 },
    });
    try {
      const handle = await runtime.submit({ sessionId: 's1', requestId: 'first', text: 'Activate.' });
      expect(await handle.done).toMatchObject({ status: 'failed', error: { code: 'CONTEXT_BUDGET_EXCEEDED' } });
      expect(provider.requests).toHaveLength(1);
      expect(store.eventsOfType('tool.finished')).toHaveLength(1);
    } finally { await runtime.close(); }
  });

  it('cannot send a late provider request when cancelled while loading host instructions', async () => {
    const provider = new ScriptedProvider();
    const gate = deferred<void>();
    let loading = false;
    const runtime = createRuntime({ store: new MemoryStore(), tools: new ScriptedTools(), provider,
      instructions: { async load({ signal }) {
        loading = true;
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => resolve(), { once: true });
          void gate.promise.then(() => resolve());
          if (signal.aborted) resolve();
        });
        return 'Late rules.';
      } },
    });
    try {
      const run = await runtime.submit({ sessionId: 's1', requestId: 'cancel', text: 'Start.' });
      await waitFor(() => loading, 'instruction load');
      await runtime.cancel(run.runId);
      gate.resolve();
      expect((await run.done).status).toBe('cancelled');
      expect(provider.requests).toHaveLength(0);
    } finally { await runtime.close(); }
  });
});
