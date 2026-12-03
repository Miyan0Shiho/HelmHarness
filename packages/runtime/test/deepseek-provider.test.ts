import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProviderError } from '../src/domain/errors.js';
import type { ModelMessage } from '../src/domain/messages.js';
import type { ProviderEvent, ProviderRequest } from '../src/ports/provider.js';
import type { ToolDefinition } from '../src/ports/tools.js';
import { createDeepSeekProvider } from '../src/provider/deepseek.js';
import {
  type ChatFixture,
  contentChunk,
  finishChunk,
  reasoningChunk,
  startChatFixture,
  toolDeltaChunk,
  usageChunk,
} from './support/chat-fixture.js';

let fixture: ChatFixture;

beforeEach(async () => {
  fixture = await startChatFixture();
});

afterEach(async () => {
  await fixture.close();
});

function provider() {
  return createDeepSeekProvider({
    apiKey: 'fixture-key',
    baseURL: fixture.baseURL,
    maxRetries: 0,
    timeoutMs: 5_000,
  });
}

const tools: ToolDefinition[] = [
  {
    name: 'write_file',
    description: 'Write a file',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    requiresApproval: true,
  },
];

const history: ModelMessage[] = [
  { role: 'user', content: 'write it' },
  {
    role: 'assistant',
    content: 'writing now',
    reasoning: 'the user asked for a file',
    toolCalls: [{ id: 'call_1', name: 'write_file', argumentsJson: '{"path":"a.txt"}' }],
    finishReason: 'tool_calls',
  },
  { role: 'tool', toolCallId: 'call_1', content: 'wrote 3 bytes', isError: false },
  {
    role: 'assistant',
    content: 'done',
    reasoning: 'internal note that must not be replayed',
    toolCalls: [],
    finishReason: 'stop',
  },
];

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: 'deepseek-chat',
    instructions: 'You are a fixture assistant.',
    messages: history,
    tools,
    ...overrides,
  };
}

async function collect(
  instance: ReturnType<typeof provider>,
  providerRequest: ProviderRequest,
  signal?: AbortSignal,
): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  const controller = signal === undefined ? new AbortController() : null;
  for await (const event of instance.stream(providerRequest, {
    signal: signal ?? controller!.signal,
  })) {
    events.push(event);
  }
  return events;
}

describe('DeepSeek Chat Completions adapter', () => {
  it('streams content, reasoning and usage into one complete assistant turn', async () => {
    fixture.enqueue({
      chunks: [
        reasoningChunk('think '),
        reasoningChunk('first'),
        contentChunk('Hel'),
        contentChunk('lo'),
        usageChunk(20, 7),
        finishChunk('stop'),
      ],
    });

    const events = await collect(provider(), request());
    const content = events.filter((event) => event.type === 'content').map((event) => event.delta);
    const reasoning = events
      .filter((event) => event.type === 'reasoning')
      .map((event) => event.delta);

    expect(content).toEqual(['Hel', 'lo']);
    expect(reasoning).toEqual(['think ', 'first']);
    const turns = events.filter((event) => event.type === 'turn');
    expect(turns).toHaveLength(1);
    const turn = turns[0];
    expect(turn).toMatchObject({
      type: 'turn',
      message: {
        role: 'assistant',
        content: 'Hello',
        reasoning: 'think first',
        toolCalls: [],
        finishReason: 'stop',
      },
      usage: { promptTokens: 20, completionTokens: 7, totalTokens: 27 },
    });

    const sent = fixture.requests[0];
    expect(sent).toBeDefined();
    expect(sent!.method).toBe('POST');
    expect(sent!.url).toBe('/v1/chat/completions');
    expect(sent!.body['model']).toBe('deepseek-chat');
    expect(sent!.body['stream']).toBe(true);
    expect(sent!.body['stream_options']).toEqual({ include_usage: true });
    expect(Array.isArray(sent!.body['tools'])).toBe(true);
    expect(sent!.headers['authorization']).toBe('Bearer fixture-key');
  });

  it('accumulates tool arguments split across chunks and pairs them with finish_reason', async () => {
    fixture.enqueue({
      chunks: [
        toolDeltaChunk(0, { id: 'call_9', name: 'write_file', arguments: '{"path":' }),
        toolDeltaChunk(0, { arguments: '"notes.md"}' }),
        finishChunk('tool_calls'),
      ],
    });

    const events = await collect(provider(), request({ messages: [{ role: 'user', content: 'go' }] }));
    const turn = events.find((event) => event.type === 'turn');
    expect(turn).toMatchObject({
      message: {
        finishReason: 'tool_calls',
        toolCalls: [
          { id: 'call_9', name: 'write_file', argumentsJson: '{"path":"notes.md"}' },
        ],
      },
    });
  });

  it('replays reasoning_content only for assistant messages that contain tool calls', async () => {
    fixture.enqueue({ chunks: [contentChunk('ok'), finishChunk('stop')] });
    await collect(provider(), request());

    const body = fixture.requests[0]!.body;
    const messages = body['messages'];
    expect(Array.isArray(messages)).toBe(true);
    const list = messages as Array<Record<string, unknown>>;

    expect(list[0]).toEqual({ role: 'system', content: 'You are a fixture assistant.' });
    expect(list[1]).toEqual({ role: 'user', content: 'write it' });
    expect(list[2]).toMatchObject({
      role: 'assistant',
      content: 'writing now',
      reasoning_content: 'the user asked for a file',
    });
    expect(list[2]!['tool_calls']).toEqual([
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'write_file', arguments: '{"path":"a.txt"}' },
      },
    ]);
    expect(list[3]).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      content: 'wrote 3 bytes',
    });
    expect(list[4]).toMatchObject({ role: 'assistant', content: 'done' });
    expect(list[4]!['reasoning_content']).toBeUndefined();
  });

  it('maps authentication and quota HTTP failures to distinct provider errors', async () => {
    fixture.enqueue({
      status: 401,
      errorBody: { error: { message: 'invalid key', type: 'authentication_error' } },
    });
    await expect(collect(provider(), request())).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'provider_auth',
      status: 401,
    });

    fixture.enqueue({
      status: 403,
      errorBody: {
        error: {
          message: 'insufficient quota',
          type: 'insufficient_quota',
          code: 'insufficient_user_quota',
        },
      },
    });
    await expect(collect(provider(), request())).rejects.toMatchObject({
      code: 'provider_quota',
      status: 403,
    });
  });

  it('rejects a malformed stream chunk instead of trusting extra fields', async () => {
    fixture.enqueue({
      rawSse: ['{"choices":[{"index":0,"delta":{"content":42},"finish_reason":null}]}'],
    });
    await expect(collect(provider(), request())).rejects.toBeInstanceOf(ProviderError);
    await expect(collectAfter(() => fixture.enqueue({ rawSse: ['{"choices":[]}'] }))).rejects.toMatchObject({
      code: 'provider_protocol',
    });
  });

  it('requires terminal finish evidence and complete tool arguments', async () => {
    fixture.enqueue({ chunks: [contentChunk('partial')] });
    await expect(collect(provider(), request())).rejects.toMatchObject({
      code: 'provider_protocol',
    });

    fixture.enqueue({
      chunks: [
        toolDeltaChunk(0, { id: 'call_x', name: 'write_file', arguments: '{"path":' }),
        finishChunk('tool_calls'),
      ],
    });
    await expect(collect(provider(), request())).rejects.toMatchObject({
      code: 'provider_protocol',
    });

    fixture.enqueue({
      chunks: [
        toolDeltaChunk(0, { id: 'call_y', name: 'write_file', arguments: '{}' }),
        finishChunk('stop'),
      ],
    });
    await expect(collect(provider(), request())).rejects.toMatchObject({
      code: 'provider_protocol',
    });
  });

  it('honours abort and reports provider_aborted', async () => {
    fixture.enqueue({ chunks: [contentChunk('first')], delayMs: 500 });
    const controller = new AbortController();
    const iterator = provider()
      .stream(request({ messages: [{ role: 'user', content: 'go' }] }), {
        signal: controller.signal,
      })
      [Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first.done).toBe(false);
    controller.abort();
    await expect(iterator.next()).rejects.toMatchObject({ code: 'provider_aborted' });
  });
});

function collectAfter(queue: () => void) {
  queue();
  return collect(provider(), request());
}
