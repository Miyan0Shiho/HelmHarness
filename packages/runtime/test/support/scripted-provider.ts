import type { AssistantMessage, FinishReason, ToolCall } from '../../src/domain/messages.js';
import type {
  Provider,
  ProviderCapabilities,
  ProviderEvent,
  ProviderRequest,
} from '../../src/ports/provider.js';

export type ProviderScript =
  | { readonly kind: 'events'; readonly events: readonly ProviderEvent[] }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'wait-for-abort' }
  | {
      readonly kind: 'gated-events';
      readonly gate: Promise<void>;
      readonly events: readonly ProviderEvent[];
    };

export class ScriptedProvider implements Provider {
  readonly id = 'scripted';
  capabilities: ProviderCapabilities | undefined;
  readonly requests: ProviderRequest[] = [];
  private readonly queue: ProviderScript[] = [];
  onRequest: ((request: ProviderRequest, index: number) => void) | null = null;

  enqueue(script: ProviderScript): void {
    this.queue.push(script);
  }

  enqueueEvents(events: readonly ProviderEvent[]): void {
    this.queue.push({ kind: 'events', events });
  }

  get pending(): number {
    return this.queue.length;
  }

  async *stream(
    request: ProviderRequest,
    options: { readonly signal: AbortSignal },
  ): AsyncIterable<ProviderEvent> {
    const index = this.requests.length;
    this.requests.push(request);
    this.onRequest?.(request, index);

    const script = this.queue.shift();
    if (script === undefined) throw new Error('No scripted provider turn left');
    if (script.kind === 'error') throw script.error;
    if (script.kind === 'wait-for-abort') {
      await waitForAbort(options.signal);
      return;
    }
    if (script.kind === 'gated-events') {
      await script.gate;
    }
    for (const event of script.events) yield event;
  }
}

export function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        reject(abortError());
      },
      { once: true },
    );
  });
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

export interface TextTurnOptions {
  readonly reasoning?: string;
  readonly finishReason?: FinishReason;
}

export function textEvents(content: string, options: TextTurnOptions = {}): ProviderEvent[] {
  const reasoning = options.reasoning ?? '';
  const finishReason = options.finishReason ?? 'stop';
  const events: ProviderEvent[] = [];
  if (reasoning !== '') events.push({ type: 'reasoning', delta: reasoning });
  if (content !== '') events.push({ type: 'content', delta: content });
  events.push({
    type: 'turn',
    message: {
      role: 'assistant',
      content,
      reasoning,
      toolCalls: [],
      finishReason,
    },
    usage: null,
  });
  return events;
}

export interface ToolTurnOptions {
  readonly content?: string;
  readonly reasoning?: string;
}

export function toolEvents(calls: readonly ToolCall[], options: ToolTurnOptions = {}): ProviderEvent[] {
  const content = options.content ?? '';
  const reasoning = options.reasoning ?? '';
  const events: ProviderEvent[] = [];
  if (content !== '') events.push({ type: 'content', delta: content });
  if (reasoning !== '') events.push({ type: 'reasoning', delta: reasoning });
  const message: AssistantMessage = {
    role: 'assistant',
    content,
    reasoning,
    toolCalls: calls,
    finishReason: 'tool_calls',
  };
  events.push({ type: 'turn', message, usage: null });
  return events;
}

export function toolCall(id: string, name: string, args: unknown): ToolCall {
  return { id, name, argumentsJson: JSON.stringify(args) };
}
