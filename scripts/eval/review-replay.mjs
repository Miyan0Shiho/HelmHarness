/** Reconstitute a controlled study turn for the offline leg only. Not a raw SSE replay:
 * frame boundaries/timings differ. Validate the original three channels and tool order.
 * Prefer privately captured protocol IDs. Older runs can recover them from a
 * subsequent input. Otherwise use a local-only placeholder barred by the live gate. */
import assert from 'node:assert/strict';
import { readLocalOutput } from '../trace/local-output.mjs';

export function replayResponse(directory, end, nextMessages = []) {
  const { fields: f } = end;
  const { reasoning_content, content, tools } = readLocalOutput(directory, end);
  assert.ok(f.validTerminal && f.usage && ['stop', 'tool_calls', 'length'].includes(f.finish));
  assert.equal(tools.length > 0, f.finish === 'tool_calls');
  const saved = tools.length && tools.every(t => t.id != null);
  const ids = nextMessages.findLast(m => m.role === 'assistant')?.toolCalls;
  if (tools.length && ids && !saved) {
    assert.equal(ids.length, tools.length);
    assert.ok(ids.every((item, i) => item.name === tools[i].name && item.argumentsJson === tools[i].arguments));
  }
  const delta = {
    ...(reasoning_content ? { reasoning_content } : {}),
    ...(content ? { content } : {}),
    ...(tools.length ? { tool_calls: tools.map((s, i) => ({
      index: s.index, id: saved ? s.id : ids?.[i]?.id ?? 'offline-' + end.traceSeq + '-' + i, type: 'function',
      function: { name: s.name, arguments: s.arguments },
    })) } : {}),
  };
  const u = f.usage;
  const frames = [
    { choices: [{ index: 0, delta, finish_reason: f.finish }] },
    { choices: [], usage: {
      prompt_tokens: u.promptTokens, completion_tokens: u.completionTokens, total_tokens: u.totalTokens,
      ...(u.cachedPromptTokens != null ? { prompt_cache_hit_tokens: u.cachedPromptTokens } : {}),
      ...(u.cacheMissPromptTokens != null ? { prompt_cache_miss_tokens: u.cacheMissPromptTokens } : {}),
      ...(u.reasoningTokens != null ? { completion_tokens_details: { reasoning_tokens: u.reasoningTokens } } : {}),
    } },
  ];
  return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}
