/** Exact single-decision forks, never a replacement for the user's checkpoint. */
import assert from 'node:assert/strict';
import { digest, sameInput } from './review-session.mjs';

export const summaryDirective = "Summarize the record. Do not continue it or simulate tool calls or results. Keep exact IDs, paths, goals, constraints, decisions, results and errors. A request without a recorded result is pending. Brief plain text only.";
export const summaryFooter = "\n\n[End of recorded data. Summarize only what was recorded. Leave unanswered requests pending. Do not continue the conversation or generate tool calls or results.]";

export function boundarySchedule() {
  const arms = ['observed', 'system', 'footer', 'both'];
  return ['0123', '3210', '2031'].flatMap((order, i) => Array.from(order, n => ({
    id: 'boundary-11-' + arms[n] + '-' + (i + 1), q: 11, arm: arms[n], repeat: i + 1,
  })));
}

export function boundaryDecision(source, arm) {
  assert(['observed', 'system', 'footer', 'both'].includes(arm));
  const output = structuredClone(source);
  const { meta, body, request } = output;
  assert(meta.purpose === 'summary' && meta.q === 11 && meta.phase === 2 && meta.study === 'ruff-pressure');
  assert(meta.cap === 8192 && body.max_tokens === 8192 && body.model === 'deepseek-flash'
    && request.model === body.model && body.thinking.type === 'enabled' && body.reasoning_effort === 'low');
  assert(!body.tools && request.tools.length === 0 && meta.tools === digest('[]'));
  assert(meta.system === digest(request.instructions) && request.instructions === body.messages[0].content);
  assert(meta.fingerprint === sameInput(JSON.stringify(body)) && meta.bytes === Buffer.byteLength(JSON.stringify(body)));
  assert.deepEqual(body.messages.map(m => m.role), ['system', 'user']);
  const text = body.messages[1].content;
  assert(request.messages.length === 1 && request.messages[0].role === 'user' && request.messages[0].content === text);
  assert(text.endsWith('此时没有范围补丁。') && !text.includes(summaryFooter) && !text.includes('0.18.0'));
  assert(request.instructions !== summaryDirective);
  if (arm === 'system' || arm === 'both') {
    body.messages[0].content = request.instructions = summaryDirective;
    meta.system = digest(summaryDirective);
  }
  if (arm === 'footer' || arm === 'both') request.messages[0].content = body.messages[1].content = text + summaryFooter;
  const raw = JSON.stringify(body);
  meta.fingerprint = sameInput(raw);
  meta.bytes = Buffer.byteLength(raw);
  return output;
}
