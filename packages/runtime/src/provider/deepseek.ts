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
import { renderToolContentText } from '../domain/tool-content.js';
import { ProviderError, isAbortError } from '../domain/errors.js';
import { assertAssistantMessage } from '../domain/assistant-turn.js';
import type { Provider, ProviderEvent, ProviderRequest } from '../ports/provider.js';

export type DeepSeekReasoningEffort = 'low' | 'medium' | 'high' | 'max';
export type DeepSeekThinkingMode = 'enabled' | 'disabled';

export const DEFAULT_DEEPSEEK_REASONING_EFFORT: DeepSeekReasoningEffort = 'low';
export const DEFAULT_DEEPSEEK_MAX_OUTPUT_TOKENS = 8_192;
export const DEFAULT_DEEPSEEK_THINKING: DeepSeekThinkingMode = 'enabled';

export interface DeepSeekProviderConfig {
  /** Passed explicitly; the adapter never reads credentials from the environment. */
  readonly apiKey: string;
  /** Chat Completions base URL, for example https://api.deepseek.com or http://127.0.0.1:PORT/v1. */
  readonly baseURL: string;
  readonly maxRetries?: number;
  readonly timeoutMs?: number;
  /** Explicit thinking effort; defaults to "low" instead of the provider's "high". */
  readonly reasoningEffort?: DeepSeekReasoningEffort;
  /** Bounded output; defaults to 8192 tokens. */
  readonly maxOutputTokens?: number;
  /** Explicit DeepSeek thinking toggle; defaults to "enabled". */
  readonly thinking?: DeepSeekThinkingMode;
}

const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'max']);
const ThinkingModeSchema = z.enum(['enabled', 'disabled']);

const ConfigSchema = z.object({
  apiKey: z.string().min(1),
  baseURL: z.url(),
  maxRetries: z.number().int().min(0).optional(),
  timeoutMs: z.number().int().positive().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  maxOutputTokens: z.number().int().positive().max(393_216).optional(),
  thinking: ThinkingModeSchema.optional(),
});

interface WireSettings {
  readonly reasoningEffort: DeepSeekReasoningEffort;
  readonly maxOutputTokens: number;
  readonly thinking: DeepSeekThinkingMode;
}

const UsageSchema = z
  .object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative(),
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
    choices: z.array(
      z
        .object({
          index: z.number().int().nonnegative(),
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
    ),
    usage: UsageSchema.nullish(),
  })
  .loose();

interface ToolAccumulator {
  id: string | null;
  name: string | null;
  argumentsText: string;
}

export function createDeepSeekProvider(config: DeepSeekProviderConfig): Provider {
  const parsedConfig = ConfigSchema.parse(config);
  const client = new OpenAI({
    apiKey: parsedConfig.apiKey,
    baseURL: parsedConfig.baseURL,
    maxRetries: parsedConfig.maxRetries ?? 0,
    timeout: parsedConfig.timeoutMs ?? 120_000,
  });
  // Snapshot the caller's settings at construction so a later global change
  // cannot silently alter in-flight or future runs of this provider.
  const settings: WireSettings = {
    reasoningEffort: parsedConfig.reasoningEffort ?? DEFAULT_DEEPSEEK_REASONING_EFFORT,
    maxOutputTokens: parsedConfig.maxOutputTokens ?? DEFAULT_DEEPSEEK_MAX_OUTPUT_TOKENS,
    thinking: parsedConfig.thinking ?? DEFAULT_DEEPSEEK_THINKING,
  };

  return {
    id: 'deepseek-chat-completions',
    async *stream(request, options): AsyncIterable<ProviderEvent> {
      const params = buildParams(request, settings);
      let content = '';
      let reasoning = '';
      let usage: TokenUsage | null = null;
      let finish: FinishReason | null = null;
      const toolCalls = new Map<number, ToolAccumulator>();

      let stream;
      try {
        stream = await client.chat.completions.create(params, { signal: options.signal });
      } catch (error) {
        throw mapProviderError(error, options.signal);
      }

      try {
        for await (const raw of stream) {
          if (options.signal.aborted) {
            throw new ProviderError('provider_aborted', 'Provider request was aborted');
          }
          const chunk = parseChunk(raw);
          if (chunk.usage !== null && chunk.usage !== undefined) {
            usage = toUsage(chunk.usage);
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
            accumulateToolCall(toolCalls, part);
          }
          if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
            finish = mapFinishReason(choice.finish_reason);
          }
        }
      } catch (error) {
        throw mapProviderError(error, options.signal);
      }

      if (options.signal.aborted) {
        throw new ProviderError('provider_aborted', 'Provider request was aborted');
      }
      if (finish === null) {
        throw new ProviderError(
          'provider_protocol',
          'Provider stream ended without a finish_reason',
        );
      }

      const calls = finalizeToolCalls(toolCalls);
      const message: AssistantMessage = {
        role: 'assistant',
        content,
        reasoning,
        toolCalls: calls,
        finishReason: finish,
      };
      const validated = assertAssistantMessage(message);
      yield { type: 'turn', message: validated, usage };
    },
  };
}

function buildParams(
  request: ProviderRequest,
  settings: WireSettings,
): OpenAI.ChatCompletionCreateParamsStreaming {
  const includeReasoning = request.tools.length > 0;
  const messages: OpenAI.ChatCompletionMessageParam[] = [];
  if (request.instructions.trim() !== '') {
    messages.push({ role: 'system', content: request.instructions });
  }
  for (const message of request.messages) {
    messages.push(toWireMessage(message, includeReasoning));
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
): OpenAI.ChatCompletionMessageParam {
  if (message.role === 'system' || message.role === 'user') {
    return { role: message.role, content: message.content };
  }
  if (message.role === 'tool') {
    return {
      role: 'tool',
      tool_call_id: message.toolCallId,
      // DeepSeek Chat Completions is a text-only route in this adapter.
      // Rich image/resource blocks are projected as short text descriptors;
      // the provider never receives base64 or an image_url pretence.
      content: toolMessageText(message),
    };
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
 * Text-only projection used by this adapter. The stored fallback wins when it
 * is present; blocks are rendered only for an old/partial message that lacks
 * one. Image data is never copied into the request.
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
        issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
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
      `Unsupported tool call type "${part.type}"`,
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

function finalizeToolCalls(acc: Map<number, ToolAccumulator>): ToolCall[] {
  const entries = [...acc.entries()].sort(([left], [right]) => left - right);
  const calls: ToolCall[] = [];
  for (const [index, current] of entries) {
    if (current.id === null || current.id === '') {
      throw new ProviderError(
        'provider_protocol',
        `Provider sent tool call index ${index} without an id`,
      );
    }
    if (current.name === null || current.name === '') {
      throw new ProviderError(
        'provider_protocol',
        `Provider sent tool call "${current.id}" without a name`,
      );
    }
    if (current.argumentsText.trim() === '') {
      throw new ProviderError(
        'provider_protocol',
        `Provider sent tool call "${current.name}" without arguments`,
      );
    }
    try {
      JSON.parse(current.argumentsText);
    } catch {
      throw new ProviderError(
        'provider_protocol',
        `Provider sent incomplete JSON arguments for tool "${current.name}"`,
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
  return {
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    totalTokens: usage.total_tokens,
  };
}

function mapProviderError(error: unknown, signal: AbortSignal): ProviderError {
  if (error instanceof ProviderError) return error;
  if (signal.aborted || error instanceof APIUserAbortError || isAbortError(error)) {
    return new ProviderError('provider_aborted', 'Provider request was aborted');
  }
  if (error instanceof APIConnectionTimeoutError) {
    return new ProviderError('provider_network', 'Provider request timed out', {
      retriable: true,
    });
  }
  if (error instanceof APIConnectionError) {
    // Compatible services may echo request URLs, headers, or credentials in
    // their SDK error message. Never persist that raw text.
    return new ProviderError('provider_network', 'Provider connection failed', {
      retriable: true,
    });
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
      return new ProviderError('provider_bad_request', `Provider rejected the request:${status}`, {
        status,
      });
    }
    if (status !== null && status >= 500) {
      return new ProviderError('provider_unavailable', `Provider is unavailable (${status})`, {
        status,
        retriable: true,
      });
    }
    // Unknown statuses and provider-specific error bodies are untrusted; do
    // not copy their message into persisted or logged errors.
    return new ProviderError('provider_unknown', 'Provider returned an unrecognized error', {
      status,
    });
  }
  return new ProviderError('provider_unknown', 'Provider request failed');
}
