import { createHash } from 'node:crypto';
import { readLocalOutput } from '../trace/local-output.mjs';

// Only in the controlled study. Read bytes as the SDK consumes them, without a
// second HTTP request, storing a response header, or persisting a raw SSE dump.
const hash = s => createHash('sha256').update(s).digest('hex');
export function observeSSE(response) {
  const chunks = [];
  let length = 0;
  if (!response.body || !response.ok) return { response, result: () => null };
  const tee = new TransformStream({
    transform(chunk, controller) {
      length += chunk.length;
      if (length <= 8 * 1024 * 1024) chunks.push(Buffer.from(chunk));
      controller.enqueue(chunk);
    },
  });
  return {
    response: new Response(response.body.pipeThrough(tee), {
      status: response.status, headers: { 'content-type': 'text/event-stream' },
    }),
    result() {
      if (length > 8 * 1024 * 1024) return null;
      let reasoning = '', content = '', frames = 0, done = false, finish = null, usage = null;
      const slots = new Map();
      try {
        for (const packet of Buffer.concat(chunks).toString('utf8').split(/\r?\n\r?\n/)) {
          const event = packet.split(/\r?\n/).filter(v => v.startsWith('data:'))
            .map(v => v.slice(5).trimStart()).join('\n');
          if (!event) continue;
          if (event === '[DONE]') { done = true; continue; }
          const frame = JSON.parse(event);
          frames++;
          if (frame.usage) {
            const u = frame.usage;
            usage = { input: u.prompt_tokens, output: u.completion_tokens, total: u.total_tokens,
              reasoning: u.completion_tokens_details?.reasoning_tokens ?? null };
          }
          const item = frame.choices?.[0];
          if (item?.finish_reason) finish = item.finish_reason;
          reasoning += item?.delta?.reasoning_content ?? '';
          content += item?.delta?.content ?? '';
          for (const tool of item?.delta?.tool_calls ?? []) {
            const s = slots.get(tool.index) ?? { name: null, args: '' };
            s.name ??= tool.function?.name ?? null;
            s.args += tool.function?.arguments ?? '';
            slots.set(tool.index, s);
          }
        }
      } catch { return null; }
      return { length, frames, done, finish, usage, thought: hash(reasoning), content: hash(content),
        slots: [...slots].map(([i, s]) => [i, hash(s.name ?? ''), hash(s.args)]) };
    },
  };
}

export function compareSSE(directory, end, stream) {
  if (!stream) return false;
  const value = readLocalOutput(directory, end);
  const f = end.fields;
  if (stream.frames !== f.frames || f.finish !== stream.finish || stream.thought !== hash(value.reasoning_content)
    || stream.content !== hash(value.content) || stream.slots.length !== value.tools.length) return false;
  if (!stream.slots.every(([i, n, a]) => value.tools.some(t =>
    t.index === i && hash(t.name ?? '') === n && hash(t.arguments) === a))) return false;
  if (!stream.usage) return !f.usage;
  return f.usage?.promptTokens === stream.usage.input && f.usage.completionTokens === stream.usage.output
    && f.usage.totalTokens === stream.usage.total && (f.usage.reasoningTokens ?? null) === stream.usage.reasoning;
}
