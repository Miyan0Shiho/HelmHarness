import { z } from 'zod';
import type { AssistantMessage } from './messages.js';
import type { JsonObject } from './json.js';
import { ProviderError } from './errors.js';

export const FinishReasonSchema = z.enum(['stop', 'tool_calls', 'length', 'content_filter', 'unknown']);

export const ToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  argumentsJson: z.string(),
});

export const AssistantMessageSchema = z.object({
  role: z.literal('assistant'),
  content: z.string(),
  reasoning: z.string(),
  toolCalls: z.array(ToolCallSchema),
  finishReason: FinishReasonSchema,
});

function protocolError(message: string, issues: readonly string[] = []): ProviderError {
  const details: JsonObject = { issues: [...issues] };
  return new ProviderError('provider_protocol', message, { details });
}

/**
 * Validates an untrusted provider turn. Used by both the DeepSeek adapter and
 * the kernel, so a faulty adapter cannot inject malformed history.
 */
export function assertAssistantMessage(value: unknown): AssistantMessage {
  const parsed = AssistantMessageSchema.safeParse(value);
  if (!parsed.success) {
    throw protocolError(
      'Provider returned an invalid assistant turn',
      parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  }
  const message = parsed.data;
  if (message.toolCalls.length > 0 && message.finishReason !== 'tool_calls') {
    throw protocolError('Provider returned tool calls without finish_reason=tool_calls');
  }
  if (message.finishReason === 'tool_calls' && message.toolCalls.length === 0) {
    throw protocolError('Provider finished with tool_calls but returned no tool calls');
  }
  return message;
}
