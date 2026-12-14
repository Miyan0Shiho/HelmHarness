import type { HistoryMessage } from '@helmharness/runtime';
import { redactSecrets, truncateUtf8, utf8Bytes } from './redact.ts';

const MAX_USER_BYTES = 20_000;
const MAX_ASSISTANT_BYTES = 12_000;
const MAX_TOOL_ARGS_BYTES = 1_000;
const MAX_TOOL_RESULT_BYTES = 2_000;

export interface RenderedRollout {
  readonly text: string;
  readonly userMessages: number;
  readonly truncatedOlder: boolean;
}

const MEMORY_LOOKUP_TOOLS = new Set(['memory_read', 'memory_search']);
const CITATION_BLOCK_RE = /<helm-mem-citation>[\s\S]*?<\/helm-mem-citation>/g;

/**
 * Render durable history as the evidence handed to the stage-1 model.
 * Mirrors codex-rs/memories/write/src/rollout_input.rs: keep the newest
 * evidence that fits the byte budget, restore chronological order, never
 * include model reasoning, and provenance-label every line (the user's words
 * must stay distinguishable from agent statements and tool output).
 *
 * Historical memory lookup results (`memory_read`, `memory_search`) and memory
 * citation blocks are omitted so a deleted memory cannot be laundered back into
 * long-term storage via a later session that merely read it.
 */
export function renderRollout(messages: readonly HistoryMessage[], maxBytes: number): RenderedRollout {
  const lines: string[] = [];
  const toolNames = new Map<string, string>();
  let userMessages = 0;
  messages.forEach((message, index) => {
    const label = '[' + String(index + 1) + ']';
    if (message.role === 'user') {
      const automated = message.origin?.kind === 'automation';
      if (!automated) userMessages += 1;
      const tag = automated ? 'USER-ROLE [automation: ' + message.origin?.label + ']' : 'USER';
      lines.push(label + ' ' + tag + ':\n' + clip(message.content, MAX_USER_BYTES));
      return;
    }
    if (message.role === 'assistant') {
      const assistantText = message.content.replace(CITATION_BLOCK_RE, '').trim();
      if (assistantText !== '') lines.push(label + ' ASSISTANT:\n' + clip(assistantText, MAX_ASSISTANT_BYTES));
      for (const call of message.toolCalls) {
        toolNames.set(call.id, call.name);
        lines.push(label + ' ASSISTANT TOOL CALL ' + call.name + ' ' + clip(call.argumentsJson, MAX_TOOL_ARGS_BYTES));
      }
      return;
    }
    const name = toolNames.get(message.toolCallId) ?? 'unknown';
    if (MEMORY_LOOKUP_TOOLS.has(name)) {
      lines.push(label + ' TOOL RESULT (' + name + '): [omitted: historical memory lookup; not primary evidence]');
      return;
    }
    lines.push(label + ' TOOL RESULT (' + name + (message.isError ? ', error' : '') + ', untrusted output):\n'
      + clip(message.content, MAX_TOOL_RESULT_BYTES));
  });

  const kept: string[] = [];
  let remaining = maxBytes;
  let truncatedOlder = false;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    const size = utf8Bytes(line) + 2;
    if (size > remaining) { truncatedOlder = true; break; }
    remaining -= size;
    kept.push(line);
  }
  kept.reverse();
  const header = truncatedOlder ? '(older messages omitted to fit the size budget)\n\n' : '';
  return { text: header + kept.join('\n\n'), userMessages, truncatedOlder };
}

function clip(text: string, maxBytes: number): string {
  const redacted = redactSecrets(text);
  const clipped = truncateUtf8(redacted, maxBytes);
  return clipped === redacted ? redacted : clipped + '\n…(truncated)';
}
