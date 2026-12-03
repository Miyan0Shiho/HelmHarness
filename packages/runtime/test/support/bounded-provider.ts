import type { AssistantMessage } from '../../src/domain/messages.js';
import type { Provider, ProviderEvent, ProviderRequest } from '../../src/ports/provider.js';
import {
  estimateMessagesTokens,
  estimateTokens,
  estimateToolDefinitionsTokens,
} from '../../src/internal/estimate.js';

export interface BoundedProviderOptions {
  readonly availableTokens: number;
  /** One summary result per summary request; may be async (wait/throw). */
  readonly summary: (
    callIndex: number,
    request: ProviderRequest,
    signal: AbortSignal,
  ) => string | Promise<string>;
  /** One assistant turn per non-summary request. */
  readonly main: (callIndex: number, request: ProviderRequest) => AssistantMessage;
}

/**
 * Test provider that rejects any request whose measured input exceeds the
 * configured window after reserved output and safety margin. It distinguishes
 * summary requests from main turns via their instructions, so chunked
 * automatic compaction can make multiple summary calls.
 */
export class BoundedProvider implements Provider {
  readonly id = 'bounded-provider';
  readonly requests: ProviderRequest[] = [];
  mainCalls = 0;
  summaryCalls = 0;
  readonly #availableTokens: number;
  readonly #summary: BoundedProviderOptions['summary'];
  readonly #main: BoundedProviderOptions['main'];

  constructor(options: BoundedProviderOptions) {
    this.#availableTokens = options.availableTokens;
    this.#summary = options.summary;
    this.#main = options.main;
  }

  async *stream(
    request: ProviderRequest,
    options: { readonly signal: AbortSignal },
  ): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    const measured =
      estimateMessagesTokens(request.messages, {
        includeAllReasoning: request.tools.length > 0,
      })
      + estimateTokens(request.instructions)
      + estimateToolDefinitionsTokens(request.tools);
    if (measured > this.#availableTokens) {
      throw new Error(
        `BoundedProvider rejected oversized input: ${measured} > ${this.#availableTokens}`,
      );
    }

    if (request.instructions.includes('compact, factual summary')) {
      const index = this.summaryCalls;
      this.summaryCalls += 1;
      const content = await this.#summary(index, request, options.signal);
      yield {
        type: 'turn',
        message: {
          role: 'assistant',
          content,
          reasoning: '',
          toolCalls: [],
          finishReason: 'stop',
        },
        usage: null,
      };
      return;
    }

    const index = this.mainCalls;
    this.mainCalls += 1;
    const message = this.#main(index, request);
    yield { type: 'turn', message, usage: null };
  }
}

export function assistantText(
  content: string,
  finishReason: AssistantMessage['finishReason'] = 'stop',
): AssistantMessage {
  return { role: 'assistant', content, reasoning: '', toolCalls: [], finishReason };
}

export function assistantToolCall(
  id: string,
  name: string,
  input: unknown,
): AssistantMessage {
  return {
    role: 'assistant',
    content: '',
    reasoning: '',
    toolCalls: [{ id, name, argumentsJson: JSON.stringify(input) }],
    finishReason: 'tool_calls',
  };
}
