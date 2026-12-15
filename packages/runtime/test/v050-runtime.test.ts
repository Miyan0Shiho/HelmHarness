import { describe, expect, it } from 'vitest';
import {
  ProviderError,
  createDeepSeekProvider,
  createRuntime,
  type Provider,
  type ProviderRequest,
  type ToolDefinition,
  type ToolRegistry,
} from '../src/index.js';
import { MemoryStore } from './support/memory-store.js';
import { contentChunk, finishChunk, startChatFixture } from './support/chat-fixture.js';

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('v0.5.0 runtime upgrades', () => {
  it('sends user-role multimodal image_url parts directly to DeepSeek Vision models and falls back to text on non-vision models', async () => {
    const fixture = await startChatFixture();
    try {
      const provider = createDeepSeekProvider({
        apiKey: 'test-key',
        baseURL: fixture.baseURL,
      });

      // Vision-capable model: deepseek-flash
      fixture.enqueue({ chunks: [contentChunk('I see a 1x1 pixel.'), finishChunk('stop')] });
      const visionEvents = [];
      for await (const evt of provider.stream({
        model: 'deepseek-flash',
        instructions: 'You are helpful.',
        messages: [{
          role: 'user',
          content: 'What is in this screenshot?',
          contentBlocks: [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64, name: 'shot.png' }],
        }],
        tools: [],
      }, { signal: new AbortController().signal })) {
        visionEvents.push(evt);
      }
      expect(visionEvents.some(e => e.type === 'turn')).toBe(true);
      const reqMessages = fixture.requests[0]?.body['messages'] as Array<{ role: string; content: unknown }>;
      const userMsg = reqMessages.find(m => m.role === 'user');
      expect(Array.isArray(userMsg?.content)).toBe(true);
      const parts = userMsg?.content as Array<{ type: string; image_url?: { url: string } }>;
      expect(parts.some(p => p.type === 'image_url' && p.image_url?.url.startsWith('data:image/png;base64,'))).toBe(true);

      // Non-vision model: deepseek-chat (falls back to text, never sends raw base64)
      fixture.enqueue({ chunks: [contentChunk('text fallback'), finishChunk('stop')] });
      for await (const _evt of provider.stream({
        model: 'deepseek-chat',
        instructions: 'You are helpful.',
        messages: [{
          role: 'user',
          content: 'Describe this.',
          contentBlocks: [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64, name: 'shot.png' }],
        }],
        tools: [],
      }, { signal: new AbortController().signal })) { /* consume */ }
      const chatMessages = fixture.requests[1]?.body['messages'] as Array<{ role: string; content: unknown }>;
      const chatUser = chatMessages.find(m => m.role === 'user');
      expect(typeof chatUser?.content).toBe('string');
      expect(String(chatUser?.content)).not.toContain(TINY_PNG_BASE64);
    } finally {
      await fixture.close();
    }
  });

  it('executes consecutive read_only_parallel tool calls concurrently while preserving result order', async () => {
    const store = new MemoryStore();
    let inFlight = 0;
    let peakInFlight = 0;
    const toolsDef: ToolDefinition[] = [
      {
        name: 'fast_read',
        description: 'Read item',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        requiresApproval: false,
        concurrency: 'read_only_parallel',
      },
    ];
    const tools: ToolRegistry = {
      list: () => toolsDef,
      async prepare(call, input) { return { call, input }; },
      async execute(prepared) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise(r => setTimeout(r, 30));
        inFlight -= 1;
        const id = (prepared.input as { id: string }).id;
        return { content: `result:${id}`, isError: false };
      },
    };
    let step = 0;
    const provider: Provider = {
      id: 'scripted',
      async *stream() {
        step += 1;
        if (step === 1) {
          yield {
            type: 'turn',
            usage: null,
            message: {
              role: 'assistant',
              content: '',
              reasoning: '',
              finishReason: 'tool_calls',
              toolCalls: [
                { id: 'c1', name: 'fast_read', argumentsJson: '{"id":"A"}' },
                { id: 'c2', name: 'fast_read', argumentsJson: '{"id":"B"}' },
                { id: 'c3', name: 'fast_read', argumentsJson: '{"id":"C"}' },
              ],
            },
          };
          return;
        }
        yield {
          type: 'turn',
          usage: null,
          message: { role: 'assistant', content: 'all read', reasoning: '', finishReason: 'stop', toolCalls: [] },
        };
      },
    };
    const runtime = createRuntime({ store, provider, tools });
    const handle = await runtime.submit({ sessionId: 's1', requestId: 'r1', text: 'read 3' });
    const outcome = await handle.done;
    expect(outcome.status).toBe('completed');
    expect(peakInFlight).toBeGreaterThanOrEqual(2);
    const snap = await store.loadSession('s1');
    const toolMsgs = snap.messages.filter(m => m.role === 'tool');
    expect(toolMsgs.map(m => m.content)).toEqual(['result:A', 'result:B', 'result:C']);
  });

  it('retries transient retriable ProviderError with provider.retrying event and succeeds', async () => {
    const store = new MemoryStore();
    let calls = 0;
    const provider: Provider = {
      id: 'flaky',
      async *stream() {
        calls += 1;
        if (calls === 1) {
          throw new ProviderError('provider_rate_limit', 'Rate limited', { status: 429, retriable: true });
        }
        yield { type: 'content', delta: 'recovered' };
        yield {
          type: 'turn',
          usage: null,
          message: { role: 'assistant', content: 'recovered', reasoning: '', finishReason: 'stop', toolCalls: [] },
        };
      },
    };
    const tools: ToolRegistry = {
      list: () => [],
      async prepare(call, input) { return { call, input }; },
      async execute() { return { content: '', isError: false }; },
    };
    const seenTypes: string[] = [];
    const runtime = createRuntime({ store, provider, tools, config: { maxProviderRetries: 2 } });
    runtime.subscribe(e => seenTypes.push(e.event.type));
    const handle = await runtime.submit({ sessionId: 's2', requestId: 'r2', text: 'hello' });
    const outcome = await handle.done;
    expect(outcome.status).toBe('completed');
    expect(calls).toBe(2);
    expect(seenTypes).toContain('provider.retrying');
  });

  it('honors PermissionGatePort allow/deny decisions and compactionModel routing', async () => {
    const store = new MemoryStore();
    const seenModels: string[] = [];
    const toolsDef: ToolDefinition[] = [
      {
        name: 'write_file',
        description: 'Write file',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        requiresApproval: true,
      },
    ];
    let executed = false;
    const tools: ToolRegistry = {
      list: () => toolsDef,
      async prepare(call, input) { return { call, input }; },
      async execute() { executed = true; return { content: 'ok', isError: false }; },
    };
    let step = 0;
    const provider: Provider = {
      id: 'perm-test',
      async *stream(req: ProviderRequest) {
        seenModels.push(req.model);
        step += 1;
        if (step === 1) {
          yield {
            type: 'turn',
            usage: null,
            message: {
              role: 'assistant',
              content: '',
              reasoning: '',
              finishReason: 'tool_calls',
              toolCalls: [{ id: 'w1', name: 'write_file', argumentsJson: '{"path":"a.txt"}' }],
            },
          };
          return;
        }
        yield {
          type: 'turn',
          usage: null,
          message: { role: 'assistant', content: 'denied as expected', reasoning: '', finishReason: 'stop', toolCalls: [] },
        };
      },
    };
    const runtime = createRuntime({
      store,
      provider,
      tools,
      permissions: {
        evaluate: () => ({ kind: 'deny', reason: 'Plan mode is read-only' }),
      },
      config: { model: 'deepseek-reasoner', compactionModel: 'deepseek-chat' },
    });
    const handle = await runtime.submit({ sessionId: 's3', requestId: 'r3', text: 'write a file' });
    const outcome = await handle.done;
    expect(outcome.status).toBe('completed');
    expect(executed).toBe(false);
    expect(seenModels[0]).toBe('deepseek-reasoner');
    const snap = await store.loadSession('s3');
    const toolMsg = snap.messages.find(m => m.role === 'tool');
    expect(toolMsg?.isError).toBe(true);
    expect(toolMsg?.content).toContain('Plan mode is read-only');
  });
});
