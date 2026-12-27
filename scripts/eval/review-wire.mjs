import { createHash } from 'node:crypto';
import { readLocalOutput } from '../trace/local-output.mjs';

// Only in the controlled study. Read bytes as the SDK consumes them, without a
// second HTTP request, storing a response header, or persisting a raw SSE dump.
const hash = s => createHash('sha256').update(s).digest('hex');
export function observeSSE(response) {
  const chunks = [], arrivals = [];
  // Arrival at this process after the response headers. Network buffering and
  // SDK backpressure both affect it. It is not generation time on the server.
  const start = performance.now();
  let length = 0;
  if (!response.body || !response.ok) return { response, result: () => null };
  const tee = new TransformStream({
    transform(chunk, controller) {
      length += chunk.length;
      if (length <= 8 * 1024 * 1024 && chunks.length < 131_072) {
        chunks.push(Buffer.from(chunk));
        arrivals.push([length, +(performance.now() - start).toFixed(2)]);
      }
      controller.enqueue(chunk);
    },
  });
  return {
    response: new Response(response.body.pipeThrough(tee), {
      status: response.status, headers: { 'content-type': 'text/event-stream' },
    }),
    result() {
      if (length > 8 * 1024 * 1024 || arrivals.at(-1)?.[0] !== length) return null;
      let reasoning = '', content = '', frames = 0, done = false, finish = null, usage = null;
      let conflict = false, offset = 0, cursor = 0, finishes = 0, charges = 0, complete = 0;
      const slots = new Map(), spans = {};
      const touch = (key, at) => {
        const s = spans[key] ??= { firstMs: at, lastMs: at, count: 0, maxGapMs: 0 };
        s.maxGapMs = Math.max(s.maxGapMs, +(at - s.lastMs).toFixed(2));
        s.count++;
        s.lastMs = at;
      };
      try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
        const parts = text.split(/(\r?\n\r?\n)/);
        for (let i = 0; i < parts.length; i += 2) {
          const packet = parts[i];
          offset += Buffer.byteLength(packet) + (parts[i + 1]?.length ?? 0);
          while (cursor < arrivals.length && arrivals[cursor][0] < offset) cursor++;
          const at = arrivals[cursor]?.[1];
          if (at == null) return null;
          const event = packet.split(/\r?\n/).filter(v => v.startsWith('data:'))
            .map(v => v.slice(5).trimStart()).join('\n');
          if (!event) continue;
          if (done) conflict = true;
          if (event === '[DONE]') { done = true; complete++; touch('done', at); continue; }
          touch('frame', at);
          const frame = JSON.parse(event);
          frames++;
          if (frame.usage) {
            const u = frame.usage;
            const hit = u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? null;
            const next = { input: u.prompt_tokens, output: u.completion_tokens, total: u.total_tokens, hit,
              miss: u.prompt_cache_miss_tokens ?? (hit == null ? null : u.prompt_tokens - hit),
              reasoning: u.completion_tokens_details?.reasoning_tokens ?? null };
            if ((usage && JSON.stringify(usage) !== JSON.stringify(next)) ||
              (u.prompt_tokens_details?.cached_tokens != null && hit !== u.prompt_tokens_details.cached_tokens)) conflict = true;
            usage = next;
            charges++;
            touch('usage', at);
          }
          const item = frame.choices?.[0];
          if ((frame.choices?.length ?? 0) > 1 || (item && (item.index ?? 0) !== 0)) conflict = true;
          if (finish && (item?.delta?.content || item?.delta?.reasoning_content || item?.delta?.tool_calls?.length)) conflict = true;
          if (item?.finish_reason) { finish = item.finish_reason; finishes++; touch('finish', at); }
          if (item?.delta?.reasoning_content) touch('reasoning', at);
          if (item?.delta?.content) touch('content', at);
          if (item?.delta?.tool_calls?.length) touch('tool', at);
          reasoning += item?.delta?.reasoning_content ?? '';
          content += item?.delta?.content ?? '';
          for (const tool of item?.delta?.tool_calls ?? []) {
            const s = slots.get(tool.index) ?? { name: null, args: '', id: null };
            if (tool.id != null) {
              if (typeof tool.id !== 'string' || (s.id != null && s.id !== tool.id)) conflict = true;
              else s.id = tool.id;
            }
            s.name ??= tool.function?.name ?? null;
            s.args += tool.function?.arguments ?? '';
            slots.set(tool.index, s);
          }
        }
      } catch { return null; }
      return { length, frames, done, finish, usage, conflict, charges, finishes, complete, spans,
        chunks: chunks.length, thought: hash(reasoning), content: hash(content),
        slots: [...slots].map(([i, s]) => [i, hash(s.name ?? ''), hash(s.args), s.id == null ? null : hash(s.id)]) };
    },
  };
}

/** Independent metering check. A partial or contradictory stream cannot release a reservation. */
export function accountableSSE(stream, call) {
  const c = call?.usage;
  const w = stream?.usage;
  return !!(call?.status === 200 && c && w && !stream.conflict && stream.charges > 0 && stream.finishes === 1
    && stream.done && stream.complete === 1 && stream.finish && call.finishReason === stream.finish
    && c.promptTokens === w.input && c.completionTokens === w.output && c.totalTokens === w.total
    && (c.cachedPromptTokens ?? null) === w.hit && (c.cacheMissPromptTokens ?? null) === w.miss
    && (c.reasoningTokens ?? null) === w.reasoning);
}

export function compareSSE(directory, end, stream) {
  if (!stream) return false;
  const value = readLocalOutput(directory, end);
  const f = end.fields;
  if (stream.frames !== f.frames || f.finish !== stream.finish || stream.thought !== hash(value.reasoning_content)
    || stream.content !== hash(value.content) || stream.slots.length !== value.tools.length) return false;
  if (new Set(stream.slots.map(s => s[0])).size !== value.tools.length
    || !stream.slots.every(([i, n, a, id]) => value.tools.some(t => t.index === i
      && hash(t.name ?? '') === n && hash(t.arguments) === a && (t.id == null || hash(t.id) === id)))) return false;
  if (!stream.usage) return !f.usage;
  return f.usage?.promptTokens === stream.usage.input && f.usage.completionTokens === stream.usage.output
    && f.usage.totalTokens === stream.usage.total && (f.usage.reasoningTokens ?? null) === stream.usage.reasoning;
}
