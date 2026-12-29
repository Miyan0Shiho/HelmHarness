import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProviderError } from '../src/domain/errors.js';
import type { ModelMessage } from '../src/domain/messages.js';
import type { ProviderEvent, ProviderRequest } from '../src/ports/provider.js';
import type { ToolDefinition } from '../src/ports/tools.js';
import {
  DEEPSEEK_VISION_MODELS,
  createDeepSeekProvider,
  type DeepSeekProviderConfig,
} from '../src/provider/deepseek.js';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedTools } from './support/scripted-tools.js';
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

function providerWith(overrides: Partial<DeepSeekProviderConfig> = {}) {
  return createDeepSeekProvider({
    apiKey: 'fixture-key',
    baseURL: fixture.baseURL,
    maxRetries: 0,
    timeoutMs: 5_000,
    ...overrides,
  });
}

function provider() {
  return providerWith();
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
    reasoning: 'reasoning from a normal answer turn',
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
  it.each([false, true])('sends only explicit Chat Completions headers to injected fetch (traced: %s)', async traced => {
    const sent: Headers[] = [];
    const instance = providerWith({ fetch: async (input, init) => {
      sent.push(new Headers(init?.headers));
      return fetch(input, init);
    } });
    fixture.enqueue({ chunks: [contentChunk('ok'), finishChunk('stop')] });
    const observer = { dispatch() {}, headers() {}, failed() {}, frame() {}, finish() {}, issue() {} };
    const stream = instance.stream(request(), { signal: AbortSignal.timeout(5_000), ...(traced ? { observer } : {}) });
    for await (const _event of stream) { /* drain the SSE response */ }
    expect(sent).toHaveLength(1);
    expect([...sent[0]!.keys()].sort()).toEqual(['accept', 'authorization', 'content-type']);
    expect(sent[0]!.get('authorization') === 'Bearer fixture-key').toBe(true);
    expect(sent[0]!.get('content-type')).toBe('application/json');
  });

  it('sends full automation content without projecting its display metadata into the model wire', async () => {
    fixture.enqueue({ chunks: [contentChunk('ok'), finishChunk('stop')] });
    await collect(provider(), request({ messages: [{ role: 'user', content: 'CANARY_RETAIN_FULL_PROMPT',
      origin: { kind: 'automation', label: 'short display label' } }], tools: [] }));
    expect(fixture.requests[0]?.body['messages']).toContainEqual({ role: 'user', content: 'CANARY_RETAIN_FULL_PROMPT' });
    expect(JSON.stringify(fixture.requests[0]?.body['messages'])).not.toContain('short display label');
    expect(JSON.stringify(fixture.requests[0]?.body['messages'])).not.toContain('"origin"');
  });

  it('does not mark a custom model as vision-capable by default', () => {
    expect(provider().capabilities).toMatchObject({
      imageInputModels: DEEPSEEK_VISION_MODELS,
    });
    expect(DEEPSEEK_VISION_MODELS).not.toContain('custom-vision-model');
  });

  it('sends documented image_url parts in deepseek-flash tool messages', async () => {
    fixture.enqueue({ chunks: [contentChunk('ok'), finishChunk('stop')] });
    const data = Buffer.alloc(64, 7).toString('base64');
    const richHistory: ModelMessage[] = [
      { role: 'user', content: 'inspect the page' },
      {
        role: 'assistant',
        content: '',
        reasoning: '',
        toolCalls: [{ id: 'call_img', name: 'browser_screenshot', argumentsJson: '{}' }],
        finishReason: 'tool_calls',
      },
      {
        role: 'tool',
        toolCallId: 'call_img',
        content: 'captured',
        isError: false,
        contentBlocks: [
          { type: 'text', text: 'captured' },
          { type: 'image', mimeType: 'image/png', data, name: 'shot.png' },
        ],
      },
    ];
    await collect(provider(), request({ model: 'deepseek-flash', messages: richHistory, tools: [] }));
    const sent = fixture.requests[0]!;
    const wireMessages = sent.body['messages'] as Array<Record<string, unknown>>;
    const assistant = wireMessages.find(message => message['role'] === 'assistant');
    expect(assistant).toBeDefined();
    expect(assistant!['content']).toBeNull();
    expect(JSON.stringify(assistant)).not.toContain('image_url');
    const tool = wireMessages.find(message => message['role'] === 'tool');
    expect(tool).toBeDefined();
    expect(tool!['tool_call_id']).toBe('call_img');
    expect(tool!['content']).toEqual([
      { type: 'text', text: 'captured' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + data } },
    ]);
    expect(JSON.stringify(sent.body)).toContain(data);
  });

  it('rejects an inline image over the configured image byte limit before HTTP', async () => {
    const limited = providerWith({ imageSupport: 'enabled', maxImageBytes: 16 });
    const data = Buffer.alloc(32, 1).toString('base64');
    const richHistory: ModelMessage[] = [
      { role: 'user', content: 'look' },
      {
        role: 'tool',
        toolCallId: 'call_img',
        content: 'image',
        isError: false,
        contentBlocks: [{ type: 'image', mimeType: 'image/png', data }],
      },
    ];
    await expect(collect(limited, request({
      model: 'custom-vision-model', messages: richHistory, tools: [],
    }))).rejects.toMatchObject({
      code: 'provider_bad_request',
      details: { limitBytes: 16 },
    });
    expect(fixture.requests).toHaveLength(0);
  });

  it('rejects a request body over the configured byte limit before HTTP', async () => {
    const limited = providerWith({ imageSupport: 'enabled', maxRequestBytes: 600 });
    const data = Buffer.alloc(512, 2).toString('base64');
    const richHistory: ModelMessage[] = [
      { role: 'user', content: 'look' },
      {
        role: 'tool',
        toolCallId: 'call_img',
        content: 'image',
        isError: false,
        contentBlocks: [{ type: 'image', mimeType: 'image/png', data }],
      },
    ];
    await expect(collect(limited, request({
      model: 'custom-vision-model', messages: richHistory, tools: [],
    }))).rejects.toMatchObject({
      code: 'provider_bad_request',
      details: { limitBytes: 600 },
    });
    expect(fixture.requests).toHaveLength(0);
  });

  it('projects rich tool blocks to text when the selected model is not vision-capable', async () => {
    fixture.enqueue({ chunks: [contentChunk('ok'), finishChunk('stop')] });
    const data = 'A'.repeat(4_000);
    const richTool: ModelMessage = {
      role: 'tool',
      toolCallId: 'call_1',
      content: '[image image/png, 3000 bytes]',
      isError: false,
      contentBlocks: [{ type: 'image', mimeType: 'image/png', data }],
      structuredContent: { ok: true },
    };
    await collect(provider(), request({
      messages: [{ role: 'user', content: 'look' }, richTool],
      tools: [],
    }));
    const sent = fixture.requests[0]!;
    const messages = sent.body['messages'] as Array<Record<string, unknown>>;
    const tool = messages.find(message => message['role'] === 'tool');
    expect(tool).toBeDefined();
    expect(tool!['content']).toBe('[image image/png, 3000 bytes]');
    expect(tool!['image_url']).toBeUndefined();
    expect(JSON.stringify(sent.body)).not.toContain(data);
  });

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

  it('keeps conflicting usage reports observable without assigning the last count to the turn', async () => {
    fixture.enqueue({ chunks: [contentChunk('answer'), finishChunk('stop'), usageChunk(20, 7), usageChunk(20, 9)] });
    const events = await collect(provider(), request());
    expect(events.filter(e => e.type === 'usage').map(e => e.usage.totalTokens)).toEqual([27, 29]);
    expect(events.at(-1)).toMatchObject({ type: 'turn', message: { content: 'answer' }, usage: null });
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

  it('never splices a tool name from one alternative with arguments from another', async () => {
    const continuation = toolDeltaChunk(0, { arguments: '{"path":"other.txt"}' });
    const choices = continuation['choices'] as Array<{ index: number }>;
    choices[0]!.index = 1;
    fixture.enqueue({
      chunks: [
        toolDeltaChunk(0, { id: 'call_9', name: 'write_file', arguments: '' }),
        continuation,
        finishChunk('tool_calls'),
      ],
    });
    await expect(collect(provider(), request())).rejects.toMatchObject({ code: 'provider_protocol' });
  });

  it('replays reasoning_content for every previous assistant turn when tools are present', async () => {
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
    expect(list[4]).toMatchObject({
      role: 'assistant',
      content: 'done',
      reasoning_content: 'reasoning from a normal answer turn',
    });
  });

  it('replays consecutive normal assistant reasoning before a tool request', async () => {
    fixture.enqueue({ chunks: [contentChunk('ok'), finishChunk('stop')] });
    await collect(
      provider(),
      request({
        messages: [
          { role: 'user', content: 'question 1' },
          {
            role: 'assistant',
            content: 'answer 1',
            reasoning: 'thought 1',
            toolCalls: [],
            finishReason: 'stop',
          },
          { role: 'user', content: 'question 2' },
          {
            role: 'assistant',
            content: 'answer 2',
            reasoning: 'thought 2',
            toolCalls: [],
            finishReason: 'stop',
          },
          { role: 'user', content: 'question 3' },
          {
            role: 'assistant',
            content: 'checking now',
            reasoning: 'thought 3',
            toolCalls: [
              { id: 'call_3', name: 'write_file', argumentsJson: '{"path":"x.txt"}' },
            ],
            finishReason: 'tool_calls',
          },
          { role: 'tool', toolCallId: 'call_3', content: 'wrote x.txt', isError: false },
        ],
      }),
    );

    const messages = fixture.requests[0]!.body['messages'];
    expect(Array.isArray(messages)).toBe(true);
    const assistants = (messages as Array<Record<string, unknown>>).filter(
      (message) => message['role'] === 'assistant',
    );
    expect(assistants.map((message) => message['reasoning_content'])).toEqual([
      'thought 1',
      'thought 2',
      'thought 3',
    ]);
  });

  it('does not replay reasoning_content when the request has no tools', async () => {
    fixture.enqueue({ chunks: [contentChunk('ok'), finishChunk('stop')] });
    await collect(provider(), request({ tools: [] }));

    const messages = fixture.requests[0]!.body['messages'];
    const assistants = (messages as Array<Record<string, unknown>>).filter(
      (message) => message['role'] === 'assistant',
    );
    expect(assistants.length).toBeGreaterThan(0);
    expect(assistants.every((message) => message['reasoning_content'] === undefined)).toBe(true);
  });

  it('sends explicit low effort, 8192 max tokens and thinking by default, with overrides and validation', async () => {
    fixture.enqueue({ chunks: [contentChunk('ok'), finishChunk('stop')] });
    await collect(provider(), request({ messages: [{ role: 'user', content: 'hi' }], tools: [] }));
    const defaults = fixture.requests[0]!.body;
    expect(defaults['reasoning_effort']).toBe('low');
    expect(defaults['max_tokens']).toBe(8_192);
    expect(defaults['thinking']).toEqual({ type: 'enabled' });

    fixture.enqueue({ chunks: [contentChunk('ok'), finishChunk('stop')] });
    const custom = createDeepSeekProvider({
      apiKey: 'fixture-key',
      baseURL: fixture.baseURL,
      maxRetries: 0,
      reasoningEffort: 'high',
      maxOutputTokens: 4_096,
      thinking: 'disabled',
    });
    await collect(custom, request({ messages: [{ role: 'user', content: 'hi' }], tools: [] }));
    const overridden = fixture.requests[1]!.body;
    expect(overridden['reasoning_effort']).toBe('high');
    expect(overridden['max_tokens']).toBe(4_096);
    expect(overridden['thinking']).toEqual({ type: 'disabled' });

    await expect(async () => {
      createDeepSeekProvider({
        apiKey: 'fixture-key',
        baseURL: fixture.baseURL,
        // @ts-expect-error invalid effort must be rejected by the Zod boundary
        reasoningEffort: 'turbo',
      });
    }).rejects.toThrow();
    expect(() =>
      createDeepSeekProvider({ apiKey: 'fixture-key', baseURL: fixture.baseURL, maxOutputTokens: 0 }),
    ).toThrow();
    expect(() =>
      createDeepSeekProvider({ apiKey: 'fixture-key', baseURL: fixture.baseURL, maxOutputTokens: 393_216 }),
    ).not.toThrow();
    expect(() =>
      createDeepSeekProvider({ apiKey: 'fixture-key', baseURL: fixture.baseURL, maxOutputTokens: 393_217 }),
    ).toThrow();
    expect(() =>
      createDeepSeekProvider({
        apiKey: 'fixture-key',
        baseURL: fixture.baseURL,
        // @ts-expect-error invalid thinking mode must be rejected
        thinking: 'maybe',
      }),
    ).toThrow();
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

  it('does not expose unknown provider error text containing a fixture secret', async () => {
    const secret = 'fixture-secret-provider-error-7f3a';
    fixture.enqueue({
      status: 418,
      errorBody: {
        error: {
          message: `request failed with ${secret}`,
          type: 'fixture_error',
          code: 'fixture_code',
        },
      },
    });

    const caught: unknown = await collect(provider(), request()).catch((error: unknown) => error);
    if (!(caught instanceof ProviderError)) throw caught;
    expect(caught.code).toBe('provider_unknown');
    expect(caught.message).toBe('Provider returned an unrecognized error');
    expect(caught.details).toBeNull();
    expect(JSON.stringify(caught)).not.toContain(secret);
  });

  it('persists only the stable provider error when an unknown HTTP error echoes a secret', async () => {
    const secret = 'fixture-secret-run-status-9c1';
    fixture.enqueue({
      status: 418,
      errorBody: {
        error: {
          message: `upstream leaked ${secret}`,
          type: 'fixture_error',
          code: 'fixture_code',
        },
      },
    });
    const store = new MemoryStore();
    const runtime = createRuntime({
      store,
      provider: provider(),
      tools: new ScriptedTools(),
    });
    try {
      const handle = await runtime.submit({
        sessionId: 's1',
        requestId: 'r1',
        text: 'hello',
      });
      const outcome = await handle.done;
      expect(outcome.status).toBe('failed');
      expect(outcome.error).toMatchObject({
        code: 'provider_unknown',
        message: 'Provider returned an unrecognized error',
      });
      expect(
        JSON.stringify([...store.events, outcome, store.getRun(handle.runId)]),
      ).not.toContain(secret);
    } finally {
      await runtime.close();
    }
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
