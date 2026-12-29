import OpenAI, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from 'openai';
import { z } from 'zod';
import type {
  AssistantMessage,
  FinishReason,
  ModelMessage,
  ToolMessage,
  TokenUsage,
  ToolCall,
} from '../domain/messages.js';
import { base64DecodedBytes, renderToolContentText } from '../domain/tool-content.js';
import { UsageReports } from '../domain/token-usage.js';
import type { ProtocolIssue, TransportObserver } from '../diagnostics.js';
import { classifyTransportFailure, type ErrorBrand } from '../ports/transport-failure.js';
import { ProviderError, isAbortError } from '../domain/errors.js';
import { assertAssistantMessage } from '../domain/assistant-turn.js';
import {
  DEFAULT_IMAGE_INPUT_TOKENS,
  type Provider,
  type ProviderCapabilities,
  type ProviderEvent,
  type ProviderRequest,
} from '../ports/provider.js';

export type DeepSeekReasoningEffort = 'low' | 'medium' | 'high' | 'max';
export type DeepSeekThinkingMode = 'enabled' | 'disabled';
export type DeepSeekImageSupport = 'auto' | 'enabled' | 'disabled';

export const DEFAULT_DEEPSEEK_REASONING_EFFORT: DeepSeekReasoningEffort = 'low';
export const DEFAULT_DEEPSEEK_MAX_OUTPUT_TOKENS = 8_192;
export const DEFAULT_DEEPSEEK_THINKING: DeepSeekThinkingMode = 'enabled';

/** Models documented by DeepSeek as accepting image content in Chat Completions. */
export const DEEPSEEK_VISION_MODELS: readonly string[] = ['deepseek-flash'];
/** Documented inline image bound and request-body bound. */
export const DEEPSEEK_MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const DEEPSEEK_MAX_REQUEST_BYTES = 48 * 1024 * 1024;

export interface DeepSeekProviderConfig {
  /** Passed explicitly; the adapter never reads credentials from the environment. */
  readonly apiKey: string;
  /** Chat Completions base URL, for example https://api.deepseek.com or http://127.0.0.1:PORT/v1. */
  readonly baseURL: string;
  /** Explicit SDK-level resends for controlled transports. The default is zero. */
  readonly maxRetries?: number;
  /** Per-client transport for isolated hosts and wire-level tests. */
  readonly fetch?: typeof globalThis.fetch;
  /** Trusted host brand check, only used for diagnostics if Error.isError is absent. */
  readonly legacyErrorBrand?: ErrorBrand;
  readonly timeoutMs?: number;
  /** Explicit thinking effort; defaults to "low" instead of the provider's "high". */
  readonly reasoningEffort?: DeepSeekReasoningEffort;
  /** Bounded output; defaults to 8192 tokens. */
  readonly maxOutputTokens?: number;
  /** Explicit DeepSeek thinking toggle; defaults to "enabled". */
  readonly thinking?: DeepSeekThinkingMode;
  /**
   * Image input routing. "auto" (default) enables only documented DeepSeek
   * vision models such as deepseek-flash; "enabled" explicitly trusts a custom
   * deployment; "disabled" keeps the text fallback. A custom model is never
   * assumed to support vision.
   */
  readonly imageSupport?: DeepSeekImageSupport;
  /** Inline image byte bound; defaults to the documented 32 MiB. */
  readonly maxImageBytes?: number;
  /** Full JSON request-body byte bound; defaults to the documented 48 MiB. */
  readonly maxRequestBytes?: number;
}

const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'max']);
const ThinkingModeSchema = z.enum(['enabled', 'disabled']);
const ImageSupportSchema = z.enum(['auto', 'enabled', 'disabled']);

const ConfigSchema = z.object({
  apiKey: z.string().min(1),
  baseURL: z.url(),
  maxRetries: z.number().int().min(0).optional(),
  legacyErrorBrand: z.custom<ErrorBrand>(value => typeof value === 'function').optional(),
  fetch: z.custom<typeof globalThis.fetch>(value => typeof value === 'function').optional(),
  timeoutMs: z.number().int().positive().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  maxOutputTokens: z.number().int().positive().max(393_216).optional(),
  thinking: ThinkingModeSchema.optional(),
  imageSupport: ImageSupportSchema.optional(),
  maxImageBytes: z.number().int().positive().optional(),
  maxRequestBytes: z.number().int().positive().optional(),
});

interface WireSettings {
  readonly reasoningEffort: DeepSeekReasoningEffort;
  readonly maxOutputTokens: number;
  readonly thinking: DeepSeekThinkingMode;
  readonly imageSupport: DeepSeekImageSupport;
  readonly maxImageBytes: number;
  readonly maxRequestBytes: number;
}

const UsageSchema = z
  .object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative().nullish(),
    prompt_cache_hit_tokens: z.number().int().nonnegative().nullish(),
    prompt_cache_miss_tokens: z.number().int().nonnegative().nullish(),
    prompt_tokens_details: z
      .object({
        cached_tokens: z.number().int().nonnegative().nullish(),
      })
      .loose()
      .nullish(),
    completion_tokens_details: z
      .object({
        reasoning_tokens: z.number().int().nonnegative().nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();

const ToolCallDeltaSchema = z
  .object({
    index: z.number().int().nonnegative(),
    id: z.string().nullish(),
    type: z.string().nullish(),
    function: z
      .object({
        name: z.string().nullish(),
        arguments: z.string().nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();

/**
 * DeepSeek uses OpenAI Chat Completions plus a `reasoning_content` delta and
 * message field. The Zod boundary keeps those extra fields validated instead
 * of casting the SDK's typed chunk.
 */
const ChunkSchema = z
  .object({
    // We ask for a single completion. Additional alternatives cannot share a
    // tool accumulator, even when they arrive one at a time on different frames.
    choices: z.array(
      z
        .object({
          index: z.literal(0),
          delta: z
            .object({
              content: z.string().nullish(),
              reasoning_content: z.string().nullish(),
              tool_calls: z.array(ToolCallDeltaSchema).nullish(),
            })
            .loose(),
          finish_reason: z.string().nullish(),
        })
        .loose(),
    ).max(1),
    usage: UsageSchema.nullish(),
  })
  .loose();

interface ToolAccumulator {
  id: string | null;
  name: string | null;
  argumentsText: string;
}

function validating<T>(observer: TransportObserver | undefined, issue: ProtocolIssue, run: () => T): T {
  try { return run(); } catch (error) {
    observer?.issue(issue);
    throw error;
  }
}

// The SDK merges arbitrary OPENAI_CUSTOM_HEADERS even when defaultHeaders is
// supplied. Forward only our JSON Chat Completions headers on every dispatch,
// including traced requests, without changing the process environment.
function chatTransport(apiKey: string, send = globalThis.fetch): typeof globalThis.fetch {
  return (input, init) => send(input, {
    ...init,
    headers: new Headers({
      authorization: 'Bearer ' + apiKey,
      accept: 'application/json',
      'content-type': 'application/json',
    }),
  });
}

export function createDeepSeekProvider(config: DeepSeekProviderConfig): Provider {
  const parsedConfig = ConfigSchema.parse(config);
  const client = new OpenAI({
    apiKey: parsedConfig.apiKey,
    baseURL: parsedConfig.baseURL,
    adminAPIKey: null,
    organization: null,
    project: null,
    webhookSecret: null,
    logLevel: 'off',
    maxRetries: parsedConfig.maxRetries ?? 0,
    // 307/308 could otherwise replay a POST inside fetch, even with SDK
    // retries disabled, without a second observable dispatch.
    fetchOptions: { redirect: 'error' },
    fetch: chatTransport(parsedConfig.apiKey, parsedConfig.fetch),
    timeout: parsedConfig.timeoutMs ?? 120_000,
  });
  // Snapshot the caller's settings at construction so a later global change
  // cannot silently alter in-flight or future runs of this provider.
  const settings: WireSettings = {
    reasoningEffort: parsedConfig.reasoningEffort ?? DEFAULT_DEEPSEEK_REASONING_EFFORT,
    maxOutputTokens: parsedConfig.maxOutputTokens ?? DEFAULT_DEEPSEEK_MAX_OUTPUT_TOKENS,
    thinking: parsedConfig.thinking ?? DEFAULT_DEEPSEEK_THINKING,
    imageSupport: parsedConfig.imageSupport ?? 'auto',
    maxImageBytes: parsedConfig.maxImageBytes ?? DEEPSEEK_MAX_IMAGE_BYTES,
    maxRequestBytes: parsedConfig.maxRequestBytes ?? DEEPSEEK_MAX_REQUEST_BYTES,
  };

  return {
    id: 'deepseek-chat-completions',
    capabilities: capabilitiesFor(settings),
    async *stream(request, options): AsyncIterable<ProviderEvent> {
      const { observer } = options;
      const params = validating(observer, 'preflight', () => {
        const built = buildParams(request, settings, imageInputEnabled(request.model, settings));
        assertWireLimits(built, settings);
        return built;
      });
      let content = '';
      let reasoning = '';
      const reports = new UsageReports();
      let finish: FinishReason | null = null;
      const toolCalls = new Map<number, ToolAccumulator>();

      let stream;
      try {
        // A scoped fetch sees SDK resends as separate dispatches. Never inspect
        // auth headers, URLs, transport error text or response bodies here.
        const transport = chatTransport(parsedConfig.apiKey, parsedConfig.fetch);
        const scopedClient = !observer ? client : client.withOptions({
          fetch: async (input, init) => {
            const official = /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/iu.test(parsedConfig.baseURL);
            observer.dispatch(init?.body, official ? (parsedConfig.fetch ? 'official_injected' : 'official') : 'custom');
            try {
              const response = await transport(input, init);
              observer.headers(response.status);
              return response;
            } catch (error) {
              // The SDK also aborts its own signal on deadline. Keep that bit
              // separate from an explicit cancellation by the caller.
              try {
                observer.failed(init?.signal?.aborted === true, classifyTransportFailure(error, options.signal.aborted, parsedConfig.legacyErrorBrand));
              } catch { /* A broken observer cannot replace the fetch rejection. */ }
              throw error;
            }
          },
        });
        stream = await scopedClient.chat.completions.create(params, { signal: options.signal });
      } catch (error) {
        observer?.issue(error instanceof APIConnectionTimeoutError ? 'timeout'
          : error instanceof APIConnectionError ? 'network' : 'http');
        throw mapProviderError(error, options.signal);
      }

      try {
        for await (const raw of stream) {
          if (options.signal.aborted) {
            throw new ProviderError('provider_aborted', 'Provider request was aborted');
          }
          observer?.frame();
          const chunk = validating(observer, 'invalid_frame', () => parseChunk(raw));
          if (chunk.usage !== null && chunk.usage !== undefined) {
            const hit = chunk.usage.prompt_cache_hit_tokens;
            const detail = chunk.usage.prompt_tokens_details?.cached_tokens;
            if (hit != null && detail != null && hit !== detail) {
              observer?.issue('invalid_usage');
              throw new ProviderError('provider_protocol', 'Provider returned contradictory cache hit counts');
            }
            const usage = toUsage(chunk.usage);
            reports.add(usage);
            yield { type: 'usage', usage };
          }
          if (chunk.choices.length === 0) continue;

          const choice = chunk.choices[0];
          if (choice === undefined) continue;
          const delta = choice.delta;

          if (finish !== null) {
            if (
              (delta.content !== null && delta.content !== undefined && delta.content !== '') ||
              (delta.reasoning_content !== null &&
                delta.reasoning_content !== undefined &&
                delta.reasoning_content !== '') ||
              (delta.tool_calls !== null &&
                delta.tool_calls !== undefined &&
                delta.tool_calls.length > 0) ||
              (choice.finish_reason !== null && choice.finish_reason !== undefined)
            ) {
              observer?.issue('after_finish');
              throw new ProviderError(
                'provider_protocol',
                'Provider sent content after finish_reason',
              );
            }
            continue;
          }

          if (delta.content !== null && delta.content !== undefined && delta.content !== '') {
            content += delta.content;
            yield { type: 'content', delta: delta.content };
          }
          if (
            delta.reasoning_content !== null &&
            delta.reasoning_content !== undefined &&
            delta.reasoning_content !== ''
          ) {
            reasoning += delta.reasoning_content;
            yield { type: 'reasoning', delta: delta.reasoning_content };
          }
          for (const part of delta.tool_calls ?? []) {
            validating(observer, 'tool_delta', () => accumulateToolCall(toolCalls, part));
            const current = toolCalls.get(part.index);
            const argDelta = part.function?.arguments ?? undefined;
            const nameDelta = part.function?.name ?? current?.name ?? undefined;
            const idDelta = part.id ?? current?.id ?? undefined;
            if (argDelta !== undefined || part.function?.name !== undefined) {
              yield {
                type: 'tool_call_delta',
                index: part.index,
                ...(idDelta === undefined ? {} : { id: idDelta }),
                ...(nameDelta === undefined ? {} : { name: nameDelta }),
                ...(argDelta === undefined ? {} : { argumentsDelta: argDelta }),
              };
            }
          }
          if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
            finish = mapFinishReason(choice.finish_reason);
            observer?.finish(choice.finish_reason);
          }
        }
        if (options.signal.aborted) {
          throw new ProviderError('provider_aborted', 'Provider request was aborted');
        }
        if (finish === null) {
          observer?.issue('no_finish');
          throw new ProviderError(
            'provider_protocol',
            'Provider stream ended without a finish_reason',
          );
        }

        const calls = finalizeToolCalls(toolCalls, observer);
        const message: AssistantMessage = {
          role: 'assistant',
          content,
          reasoning,
          toolCalls: calls,
          finishReason: finish,
        };
        const validated = validating(observer,
          (calls.length > 0) !== (finish === 'tool_calls') ? 'finish_conflict' : 'invalid_terminal',
          () => assertAssistantMessage(message));
        yield { type: 'turn', message: validated, usage: reports.value };
      } catch (error) {
        throw mapProviderError(error, options.signal, true);
      }
    },
  };
}

function capabilitiesFor(settings: WireSettings): ProviderCapabilities {
  if (settings.imageSupport === 'disabled') return {};
  if (settings.imageSupport === 'enabled') {
    return { imageInput: true, imageTokensPerImage: DEFAULT_IMAGE_INPUT_TOKENS };
  }
  return {
    imageInputModels: DEEPSEEK_VISION_MODELS,
    imageTokensPerImage: DEFAULT_IMAGE_INPUT_TOKENS,
  };
}

function imageInputEnabled(model: string, settings: WireSettings): boolean {
  if (settings.imageSupport === 'disabled') return false;
  if (settings.imageSupport === 'enabled') return true;
  return DEEPSEEK_VISION_MODELS.includes(model);
}

function buildParams(
  request: ProviderRequest,
  settings: WireSettings,
  visionEnabled: boolean,
): OpenAI.ChatCompletionCreateParamsStreaming {
  const includeReasoning = request.tools.length > 0;
  const messages: OpenAI.ChatCompletionMessageParam[] = [];
  if (request.instructions.trim() !== '') {
    messages.push({ role: 'system', content: request.instructions });
  }
  for (const message of request.messages) {
    messages.push(toWireMessage(message, includeReasoning, visionEnabled));
  }

  const params: OpenAI.ChatCompletionCreateParamsStreaming = {
    model: request.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    reasoning_effort: settings.reasoningEffort,
    max_tokens: settings.maxOutputTokens,
  };
  if (request.tools.length > 0) {
    params.tools = request.tools.map(toWireTool);
  }
  // `thinking` is a DeepSeek Chat Completions extension that is not in the
  // OpenAI Node SDK type at this version. The values come from validated
  // config; Object.assign keeps it out of the typed literal without an
  // unchecked cast, and it is serialized at the top level of the request body.
  return Object.assign(params, { thinking: { type: settings.thinking } });
}

function toWireMessage(
  message: ModelMessage,
  includeReasoning: boolean,
  visionEnabled: boolean,
): OpenAI.ChatCompletionMessageParam {
  if (message.role === 'system') {
    return { role: 'system', content: message.content };
  }
  if (message.role === 'user') {
    const blocks = message.contentBlocks;
    if (blocks === undefined || blocks.length === 0) {
      return { role: 'user', content: message.content };
    }
    const images = visionEnabled ? blocks.filter(block => block.type === 'image') : [];
    const nonImageBlocks = blocks.filter(block => block.type !== 'image');
    const fallbackNote = !visionEnabled
      ? renderToolContentText(blocks)
      : nonImageBlocks.length > 0
        ? renderToolContentText(nonImageBlocks)
        : '';
    const mergedText = fallbackNote !== ''
      ? (message.content.trim() !== '' ? `${message.content}\n\n${fallbackNote}` : fallbackNote)
      : message.content;
    if (images.length === 0) {
      return { role: 'user', content: mergedText };
    }
    const parts: OpenAI.ChatCompletionContentPart[] = [];
    if (mergedText !== '') parts.push({ type: 'text', text: mergedText });
    for (const block of images) {
      if (block.type !== 'image') continue;
      parts.push({
        type: 'image_url',
        image_url: { url: 'data:' + block.mimeType + ';base64,' + block.data },
      });
    }
    return { role: 'user', content: parts };
  }
  if (message.role === 'tool') {
    const text = toolMessageText(message);
    const images =
      visionEnabled && message.contentBlocks !== undefined
        ? message.contentBlocks.filter(block => block.type === 'image')
        : [];
    if (images.length === 0) {
      return { role: 'tool', tool_call_id: message.toolCallId, content: text };
    }
    const parts: OpenAI.ChatCompletionContentPart[] = [];
    if (text !== '') parts.push({ type: 'text', text });
    for (const block of images) {
      if (block.type !== 'image') continue;
      parts.push({
        type: 'image_url',
        image_url: { url: 'data:' + block.mimeType + ';base64,' + block.data },
      });
    }
    // The OpenAI SDK at this version types tool-message content as text parts
    // only, while DeepSeek documents image_url parts in tool messages. Keep
    // the exact documented wire object and narrow the cast to this field.
    const content = parts as unknown as OpenAI.ChatCompletionToolMessageParam['content'];
    return { role: 'tool', tool_call_id: message.toolCallId, content };
  }

  const assistant: OpenAI.ChatCompletionAssistantMessageParam = {
    role: 'assistant',
    content: message.content === '' ? null : message.content,
  };
  if (message.toolCalls.length > 0) {
    assistant.tool_calls = message.toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.argumentsJson },
    }));
  }

  // When the request carries tools, DeepSeek requires reasoning_content for
  // ALL previous assistant turns, including turns without tool calls. The SDK
  // type predates this field; the object is built from validated domain
  // strings and only adds a wire extension.
  if (includeReasoning && message.reasoning !== '') {
    const withReasoning = { ...assistant, reasoning_content: message.reasoning };
    return withReasoning;
  }
  return assistant;
}

/**
 * Plain-text projection/fallback. It is used directly for models without
 * declared image support, and as the text part when a vision model receives
 * image_url parts. Image data is never copied into this string.
 */
function toolMessageText(message: ToolMessage): string {
  if (message.content.trim() !== '') return message.content;
  if (message.contentBlocks !== undefined && message.contentBlocks.length > 0) {
    return renderToolContentText(message.contentBlocks);
  }
  if (message.structuredContent !== undefined) {
    return JSON.stringify(message.structuredContent) ?? '';
  }
  return message.content;
}

/**
 * Enforce the two independent wire bounds before the SDK serialises anything:
 * the per-image byte bound and the full JSON request-body bound. Token budget
 * is a Runtime concern (imageTokensPerImage), not this check.
 */
function assertWireLimits(
  params: OpenAI.ChatCompletionCreateParamsStreaming,
  settings: WireSettings,
): void {
  for (const message of params.messages) {
    if ((message.role !== 'tool' && message.role !== 'user') || typeof message.content === 'string') continue;
    const parts = message.content as unknown as Array<{
      readonly type?: string;
      readonly image_url?: { readonly url?: string };
    }>;
    for (const part of parts) {
      if (part.type !== 'image_url') continue;
      const url = part.image_url?.url;
      if (typeof url !== 'string') continue;
      const bytes = dataUrlBytes(url);
      if (bytes === null) continue;
      if (bytes > settings.maxImageBytes) {
        throw new ProviderError(
          'provider_bad_request',
          'Image input exceeds the configured inline image byte limit',
          { details: { imageBytes: bytes, limitBytes: settings.maxImageBytes } },
        );
      }
    }
  }
  const bodyBytes = Buffer.byteLength(JSON.stringify(params), 'utf8');
  if (bodyBytes > settings.maxRequestBytes) {
    throw new ProviderError(
      'provider_bad_request',
      'Request body exceeds the configured byte limit',
      { details: { requestBytes: bodyBytes, limitBytes: settings.maxRequestBytes } },
    );
  }
}

function dataUrlBytes(url: string): number | null {
  const marker = ';base64,';
  const index = url.indexOf(marker);
  if (index < 0) return null;
  return base64DecodedBytes(url.slice(index + marker.length));
}

function toWireTool(tool: import('../ports/tools.js').ToolDefinition): OpenAI.ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  };
}

function parseChunk(raw: OpenAI.ChatCompletionChunk): z.infer<typeof ChunkSchema> {
  const parsed = ChunkSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProviderError('provider_protocol', 'Provider returned a malformed stream chunk', {
      details: {
        issues: parsed.error.issues.slice(0, 8).map(issue => `${issue.path.join('.')}: ${issue.code}`),
      },
    });
  }
  return parsed.data;
}

function accumulateToolCall(
  acc: Map<number, ToolAccumulator>,
  part: z.infer<typeof ToolCallDeltaSchema>,
): void {
  let current = acc.get(part.index);
  if (current === undefined) {
    current = { id: null, name: null, argumentsText: '' };
    acc.set(part.index, current);
  }
  if (part.id !== null && part.id !== undefined) {
    if (current.id !== null && current.id !== part.id) {
      throw new ProviderError('provider_protocol', 'Provider changed a tool call id mid-stream');
    }
    current.id = part.id;
  }
  if (part.type !== null && part.type !== undefined && part.type !== 'function') {
    throw new ProviderError(
      'provider_protocol',
      'Provider sent an unsupported tool call type',
    );
  }
  const fn = part.function;
  if (fn !== null && fn !== undefined) {
    if (fn.name !== null && fn.name !== undefined) {
      if (current.name !== null && current.name !== fn.name) {
        throw new ProviderError('provider_protocol', 'Provider changed a tool name mid-stream');
      }
      current.name = fn.name;
    }
    if (fn.arguments !== null && fn.arguments !== undefined) {
      current.argumentsText += fn.arguments;
    }
  }
}

function finalizeToolCalls(acc: Map<number, ToolAccumulator>, observer?: TransportObserver): ToolCall[] {
  const entries = [...acc.entries()].sort(([left], [right]) => left - right);
  const calls: ToolCall[] = [];
  for (const [index, current] of entries) {
    if (current.id === null || current.id === '') {
      observer?.issue('missing_tool_id');
      throw new ProviderError(
        'provider_protocol',
        `Provider sent tool call index ${index} without an id`,
      );
    }
    if (current.name === null || current.name === '') {
      observer?.issue('missing_tool_name');
      throw new ProviderError(
        'provider_protocol',
        `Provider sent tool call index ${index} without a name`,
      );
    }
    if (current.argumentsText.trim() === '') {
      observer?.issue('missing_arguments');
      throw new ProviderError(
        'provider_protocol',
        `Provider sent tool call index ${index} without arguments`,
      );
    }
    try {
      JSON.parse(current.argumentsText);
    } catch {
      observer?.issue('incomplete_arguments');
      throw new ProviderError(
        'provider_protocol',
        `Provider sent incomplete JSON arguments for tool call index ${index}`,
      );
    }
    calls.push({
      id: current.id,
      name: current.name,
      argumentsJson: current.argumentsText,
    });
  }
  return calls;
}

function mapFinishReason(reason: string): FinishReason {
  switch (reason) {
    case 'stop':
      return 'stop';
    case 'tool_calls':
      return 'tool_calls';
    case 'length':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

function toUsage(usage: z.infer<typeof UsageSchema>): TokenUsage {
  const cachedPromptTokens =
    usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? undefined;
  const cacheMissPromptTokens =
    usage.prompt_cache_miss_tokens
    ?? (cachedPromptTokens !== undefined ? Math.max(0, usage.prompt_tokens - cachedPromptTokens) : undefined);
  const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens ?? undefined;
  const totalTokens = usage.total_tokens ?? (usage.prompt_tokens + usage.completion_tokens);
  return {
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    totalTokens,
    ...(cachedPromptTokens === undefined ? {} : { cachedPromptTokens }),
    ...(cacheMissPromptTokens === undefined ? {} : { cacheMissPromptTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

function mapProviderError(error: unknown, signal: AbortSignal, streamStarted = false): ProviderError {
  const failure = classifyProviderError(error, signal);
  if (failure.code === 'provider_aborted') return failure;
  // A missing response, a gateway failure, or an invalid/incomplete stream
  // cannot establish that the provider did no work. A higher host retry
  // budget must not turn such a failure into a second paid request.
  if (streamStarted || failure.code === 'provider_network' || failure.code === 'provider_unavailable'
    || (failure.code === 'provider_unknown' && (failure.status === null || failure.status < 400 || failure.status === 408))) {
    return new ProviderError(failure.code,
      failure.message + ' 请求结果未确认，可能已产生费用。请先核对用量和已执行的操作，再决定是否手动重试。', {
        status: failure.status,
        details: { ...failure.details, providerOutcome: 'unknown' },
      });
  }
  return failure;
}

function classifyProviderError(error: unknown, signal: AbortSignal): ProviderError {
  if (error instanceof ProviderError) return error;
  if (signal.aborted || error instanceof APIUserAbortError || isAbortError(error)) {
    return new ProviderError('provider_aborted', 'Provider request was aborted');
  }
  if (error instanceof APIConnectionTimeoutError) {
    return new ProviderError('provider_network', 'Provider request timed out');
  }
  if (error instanceof APIConnectionError) {
    // Compatible services may echo request URLs, headers, or credentials in
    // their SDK error message. Never persist that raw text.
    return new ProviderError('provider_network', 'Provider connection failed');
  }
  if (error instanceof APIError) {
    const status = typeof error.status === 'number' ? error.status : null;
    const haystack = `${error.code ?? ''} ${error.type ?? ''} ${error.message}`.toLowerCase();
    if (status === 401) {
      return new ProviderError('provider_auth', 'Provider rejected the API key', { status });
    }
    if (status === 403) {
      if (/quota|insufficient|balance|billing|credit/.test(haystack)) {
        return new ProviderError('provider_quota', 'Provider account quota is insufficient', {
          status,
        });
      }
      return new ProviderError('provider_auth', 'Provider denied the request', { status });
    }
    if (status === 429) {
      return new ProviderError('provider_rate_limit', 'Provider rate limit reached', {
        status,
        retriable: true,
      });
    }
    if (status === 400 || status === 404 || status === 422) {
      // Compatible endpoints can echo arbitrary request content, not only API keys.
      return new ProviderError('provider_bad_request', `Provider rejected the request (${status})`, {
        status,
      });
    }
    if (status !== null && status >= 500) {
      return new ProviderError('provider_unavailable', `Provider is unavailable (${status})`, { status });
    }
    // Unknown statuses and provider-specific error bodies are untrusted; do
    // not copy their message into persisted or logged errors.
    return new ProviderError('provider_unknown', 'Provider returned an unrecognized error', {
      status,
    });
  }
  return new ProviderError('provider_unknown', 'Provider request failed');
}
