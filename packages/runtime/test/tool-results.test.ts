import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_IMAGE_INPUT_TOKENS,
  RuntimeError,
  TOOL_CONTENT_LIMITS,
  buildModelMessages,
  estimateMessageTokens,
  normalizeToolResult,
  providerImageTokensPerImage,
  renderToolContentText,
  type ToolMessage,
} from '../src/index.js';
import type { HistoryMessage } from '../src/domain/messages.js';
import { renderSummaryInput, DEFAULT_COMPACTION_CONFIG } from '../src/context/compaction.js';
import { createRuntime, type RuntimeConfigOverrides } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function setup(config: RuntimeConfigOverrides = {}) {
  const store = new MemoryStore();
  const provider = new ScriptedProvider();
  const tools = new ScriptedTools();
  const runtime = createRuntime({
    store,
    provider,
    tools,
    config: { model: 'fixture-model', cancelTimeoutMs: 200, ...config },
  });
  cleanups.push(async () => {
    await runtime.close();
  });
  return { store, provider, tools, runtime };
}

function screenshotData(size = 32): string {
  return Buffer.alloc(size, 7).toString('base64');
}

describe('rich tool results', () => {
  it.each([NaN, Infinity, -1024, 1.5, Number.MAX_SAFE_INTEGER, 2 ** 53])(
    'refuses invalid or overflowing image budgets before provider dispatch (%s)', async imageTokensPerImage => {
      const { provider, runtime } = setup({ contextWindowTokens: 512, reservedOutputTokens: 64, contextSafetyMarginTokens: 32 });
      provider.capabilities = { imageInputModels: ['fixture-model'], imageTokensPerImage };
      provider.enqueueEvents(textEvents('must not run'));
      const result = await (await runtime.submit({
        sessionId: 's', requestId: 'r', text: 'inspect',
        contentBlocks: [{ type: 'image', mimeType: 'image/png', data: screenshotData() }],
      })).done;
      expect(result).toMatchObject({ status: 'failed', error: { code: 'INVALID_INPUT' } });
      expect(provider.requests).toHaveLength(0);
      expect(providerImageTokensPerImage(provider.capabilities, 'text-only')).toBe(0);
      expect(providerImageTokensPerImage({ imageInput: true }, 'fixture-model')).toBe(DEFAULT_IMAGE_INPUT_TOKENS);
    });

  it('keeps a text fallback, typed blocks and structured content through the run and history', async () => {
    const { store, provider, tools, runtime } = setup();
    const data = screenshotData(64);
    tools.add('screenshot', {
      run: () => ({
        content: 'captured the page',
        isError: false,
        contentBlocks: [
          { type: 'text', text: 'captured the page' },
          { type: 'image', mimeType: 'image/png', data, name: 'page.png' },
          { type: 'resource', uri: 'https://example.test/report', mimeType: 'text/plain', text: 'report body' },
        ],
        structuredContent: { viewport: { width: 390, height: 844 }, ok: true },
      }),
    });
    provider.enqueueEvents(toolEvents([toolCall('call-1', 'screenshot', {})]));
    provider.enqueueEvents(textEvents('done'));

    const handle = await runtime.submit({ sessionId: 's1', requestId: 'r1', text: 'take a screenshot' });
    const outcome = await handle.done;
    expect(outcome.status).toBe('completed');

    const finished = store.eventsOfType('tool.finished');
    expect(finished).toHaveLength(1);
    const message = finished[0]!.message;
    expect(message.role).toBe('tool');
    expect(message.content).toBe('captured the page');
    expect(message.contentBlocks).toHaveLength(3);
    expect(message.contentBlocks?.[1]).toMatchObject({ type: 'image', mimeType: 'image/png', data });
    expect(message.structuredContent).toEqual({ viewport: { width: 390, height: 844 }, ok: true });

    const stored = store.messagesOf('s1').find(candidate => candidate.role === 'tool');
    expect(stored).toMatchObject({
      role: 'tool',
      toolCallId: 'call-1',
      contentBlocks: message.contentBlocks,
      structuredContent: message.structuredContent,
    });

    // The next provider request sees the same durable message, not a
    // re-serialised approximation.
    provider.enqueueEvents(textEvents('continued'));
    const second = await runtime.submit({ sessionId: 's1', requestId: 'r2', text: 'continue' });
    await second.done;
    const sentTool = provider.requests.at(-1)?.messages.find(item => item.role === 'tool');
    expect(sentTool).toMatchObject({
      role: 'tool',
      content: 'captured the page',
      contentBlocks: message.contentBlocks,
      structuredContent: message.structuredContent,
    });
  });

  it('derives a text fallback and removes embedded image base64 from it', () => {
    const data = screenshotData(48);
    const derived = normalizeToolResult('browser_screenshot', {
      content: '',
      isError: false,
      contentBlocks: [{ type: 'image', mimeType: 'image/png', data, alt: 'homepage' }],
    });
    expect(derived.content).toContain('[image image/png, 48 bytes, alt: homepage]');
    expect(derived.content).not.toContain(data);

    const embedded = normalizeToolResult('browser_screenshot', {
      content: 'result: ' + data,
      isError: false,
      contentBlocks: [{ type: 'image', mimeType: 'image/png', data }],
    });
    expect(embedded.content).not.toContain(data);
    expect(embedded.content).toContain('[image image/png data omitted]');
  });

  it('rejects invalid, oversized or unbounded rich content as a tool error', async () => {
    const { store, provider, tools, runtime } = setup();
    tools.add('bad_image', {
      run: () => ({
        content: '',
        isError: false,
        contentBlocks: [{ type: 'image', mimeType: 'image/png', data: 'not base64!' }],
      }),
    });
    provider.enqueueEvents(toolEvents([toolCall('bad-1', 'bad_image', {})]));
    provider.enqueueEvents(textEvents('recovered'));
    await runtime.submit({ sessionId: 's1', requestId: 'r1', text: 'go' }).then(handle => handle.done);

    const finished = store.eventsOfType('tool.finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]!.message.isError).toBe(true);
    expect(finished[0]!.message.content).toContain('invalid result');
    expect(finished[0]!.message.contentBlocks).toBeUndefined();

    expect(() => normalizeToolResult('mcp', {
      content: '',
      isError: false,
      contentBlocks: [{
        type: 'image',
        mimeType: 'image/png',
        data: 'A'.repeat(Math.ceil(TOOL_CONTENT_LIMITS.maxImageBytes * 4 / 3) + 8),
      }],
    })).toThrow(RuntimeError);

    const threeMegabytes = 'A'.repeat(3 * 1024 * 1024 * 4 / 3);
    expect(() => normalizeToolResult('mcp', {
      content: '',
      isError: false,
      contentBlocks: [1, 2, 3].map(() => ({
        type: 'image' as const,
        mimeType: 'image/png' as const,
        data: threeMegabytes,
      })),
    })).toThrow(/total limit/u);

    expect(() => normalizeToolResult('mcp', {
      content: '',
      isError: false,
      contentBlocks: [1, 2, 3].map(() => ({ type: 'text' as const, text: 'x'.repeat(1_000_000) })),
    })).toThrow(/characters/u);
  });

  it('budgets rich content by its textual projection, never image base64', () => {
    const data = 'A'.repeat(1_000_000);
    const message: ToolMessage = {
      role: 'tool',
      toolCallId: 'call-1',
      content: '[image image/png, 750000 bytes]',
      isError: false,
      contentBlocks: [{ type: 'image', mimeType: 'image/png', data }],
      structuredContent: { ok: true },
    };
    const tokens = estimateMessageTokens(message);
    expect(tokens).toBeLessThan(100);
    expect(
      estimateMessageTokens(message, { imageTokensPerImage: DEFAULT_IMAGE_INPUT_TOKENS }),
    ).toBe(tokens + DEFAULT_IMAGE_INPUT_TOKENS);
    expect(renderToolContentText(message.contentBlocks ?? [])).not.toContain(data);

    // Text blocks and structured content are real request data and must not be
    // missed just because the fallback is short.
    const richText: ToolMessage = {
      role: 'tool',
      toolCallId: 'call-2',
      content: 'ok',
      isError: false,
      contentBlocks: [{ type: 'text', text: 'x'.repeat(4_000) }],
      structuredContent: { payload: 'y'.repeat(4_000) },
    };
    const plain: ToolMessage = { role: 'tool', toolCallId: 'call-2', content: 'ok', isError: false };
    expect(estimateMessageTokens(richText)).toBeGreaterThan(estimateMessageTokens(plain) + 500);
  });

  it('charges provider-declared image tokens against the runtime context budget', async () => {
    const { store, provider, runtime } = setup({
      contextWindowTokens: 1_000,
      reservedOutputTokens: 100,
      contextSafetyMarginTokens: 50,
    });
    provider.capabilities = {
      imageInput: true,
      imageTokensPerImage: DEFAULT_IMAGE_INPUT_TOKENS,
    };
    store.seed('s1', [
      { role: 'user', content: 'look' },
      {
        role: 'tool',
        toolCallId: 'call-image',
        content: 'tiny image',
        isError: false,
        contentBlocks: [{
          type: 'image',
          mimeType: 'image/png',
          data: Buffer.alloc(16, 5).toString('base64'),
        }],
      },
    ]);
    provider.enqueueEvents(textEvents('should not be sent'));
    const outcome = await runtime
      .submit({ sessionId: 's1', requestId: 'r1', text: 'continue' })
      .then(handle => handle.done);
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('CONTEXT_BUDGET_EXCEEDED');
    expect(provider.requests).toHaveLength(0);
  });

  it('keeps image base64 out of compaction summaries while preserving blocks for rich providers', () => {
    const data = screenshotData(128);
    const tool: ToolMessage = {
      role: 'tool',
      toolCallId: 'call-1',
      content: '[image image/png, 128 bytes]',
      isError: false,
      contentBlocks: [{ type: 'image', mimeType: 'image/png', data }],
    };
    const history: HistoryMessage[] = [
      { role: 'user', content: 'look' },
      {
        role: 'assistant',
        content: '',
        reasoning: '',
        toolCalls: [{ id: 'call-1', name: 'screenshot', argumentsJson: '{}' }],
        finishReason: 'tool_calls',
      },
      tool,
    ];
    const summaryInput = renderSummaryInput(history, null, DEFAULT_COMPACTION_CONFIG);
    expect(summaryInput).not.toContain(data);
    expect(summaryInput).toContain('[image image/png, 128 bytes]');
    // Blocks stay available to a rich provider; the DeepSeek adapter has
    // model-specific projection tests for both text fallback and image parts.
    const projection = buildModelMessages(history, null);
    expect(projection.at(-1)).toMatchObject({
      role: 'tool',
      content: '[image image/png, 128 bytes]',
      contentBlocks: [{ type: 'image', mimeType: 'image/png', data }],
    });
  });
});
