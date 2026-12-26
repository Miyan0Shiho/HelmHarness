import type { HistoryMessage, ModelMessage, SystemMessage, UserMessage } from '../domain/messages.js';
import { estimateMessagesTokens } from '../internal/estimate.js';

const continuation: SystemMessage = Object.freeze({
  role: 'system',
  content: 'Continue the current request below using recorded results. Do not repeat completed or denied actions.',
});

export interface ActiveRequest {
  readonly start: number;
  readonly state: 'retained' | 'carried' | 'attachments' | 'over_limit' | 'disabled';
  readonly limit: number;
  readonly tokens: number;
  readonly positions: readonly number[];
  readonly messages: readonly ModelMessage[];
  /** The closing instruction is measured separately from the carried user allowance. */
  readonly reportGuide?: string;
}

/**
 * A history ending in a tool receipt can invite one more action even after the
 * model has lost all tool definitions. Reinforce the switch to a user answer
 * immediately after the transcript. Keep the preamble if this note cannot fit.
 */
const closingMessage: SystemMessage = Object.freeze({
  role: 'system',
  content: 'End of recorded actions. Reply directly to the user now, in their language and requested format. '
    + 'Tools are closed. Do not output a tool call, including one written as text or markup. '
    + 'Give the supported result first. State any specific missing evidence or unfinished work briefly. '
    + 'A planned action has not happened unless a result confirms it.',
});
const closingTokens = estimateMessagesTokens([closingMessage]);
export function closingReminder(room: number) {
  return room >= closingTokens + 32
    ? { state: 'included', tokens: closingTokens, message: closingMessage } as const
    : { state: 'no_room', tokens: 0 } as const;
}

const lastResponse = 'This is the last available response in this run. Give the user a useful handoff now, without requesting tools. Separate the work confirmed by recorded results from anything incomplete or uncertain. Do not claim an action or fact without supporting evidence. A response limit does not mean the task is complete.';

/** Reserve a single system slot outside durable history. Merge with the
 * existing continuation instruction so the original user group stays intact. */
export function forFinalReport(current: ActiveRequest, stalled = false): ActiveRequest {
  const carried = current.state === 'carried';
  const reason = stalled ? 'Repeated file checks produced no new observations. Mention any remaining verification gaps. ' : '';
  const reportGuide = (carried ? continuation.content + '\n' : '') + reason + lastResponse;
  return { ...current, reportGuide, messages: [
    { role: 'system', content: reportGuide },
    ...current.messages.slice(carried ? 1 : 0),
  ] };
}

/**
 * A checkpoint can cover the currently running submission and its steering.
 * Restore only those user messages, under their original role and in order.
 * Never copy older turns, tool text, hook text or attachments into this block.
 * No truncation: a partial correction could reverse a user constraint.
 */
export function activeRequest(history: readonly HistoryMessage[], start: number, cut: number, available: number,
  enabled: boolean): ActiveRequest {
  const limit = Math.min(2048, Math.max(0, Math.floor(available / 4)));
  const empty = (state: ActiveRequest['state']): ActiveRequest =>
    ({ start, limit, state, tokens: 0, positions: [], messages: [] });
  if (start < 0 || !Number.isSafeInteger(start) || history[start]?.role !== 'user'
    || !Number.isSafeInteger(cut) || cut < 0 || cut > history.length) throw new Error('Invalid active run boundary');
  if (start >= cut) return empty('retained');
  if (!enabled) return empty('disabled');
  const positions: number[] = [];
  const users: UserMessage[] = [];
  for (let i = start; i < cut; i++) {
    const message = history[i];
    if (message?.role !== 'user') continue;
    if (message.contentBlocks?.length) return empty('attachments');
    users.push(message);
    positions.push(i);
  }
  const messages = [continuation, ...users];
  const tokens = estimateMessagesTokens(messages);
  if (tokens > limit) return empty('over_limit');
  return { start, state: 'carried', limit, tokens, positions, messages };
}
