import { createHash } from 'node:crypto';
import type { TraceFields } from '@helmharness/contracts';
import type { EvidenceClass, EvidenceEncoder } from '../diagnostics.js';
import type { AssistantMessage, ModelMessage, ToolCall } from '../domain/messages.js';
import type { ProviderRequest } from '../ports/provider.js';
import { estimateTokens } from '../internal/estimate.js';

/** Ordered projections, never a dump of provider objects, message blocks or SDK parameters. */
export function proposal(e: EvidenceEncoder, call: ToolCall): TraceFields {
  return {
    call: e.ref(call.id), tool: e.tool(call.name), arguments: e.text('arguments', call.argumentsJson),
  };
}

export function assistant(e: EvidenceEncoder, message: AssistantMessage, category: EvidenceClass): TraceFields {
  return {
    content: e.text(category, message.content),
    opaqueChars: message.reasoning.length,
    calls: message.toolCalls.map((call) => proposal(e, call)),
  };
}

export function describeMessage(e: EvidenceEncoder, m: ModelMessage, internal?: 'memory' | 'summary'): TraceFields {
  switch (m.role) {
    case 'assistant':
      return { role: m.role, ...assistant(e, m, internal ?? 'assistant') };
    case 'system':
      return { role: m.role, content: e.text(internal ?? 'instructions', m.content) };
    case 'user':
    case 'tool':
      return {
        role: m.role,
        content: e.text(internal ?? (m.role === 'user' ? 'user' : 'result'), m.content),
        ...(m.role === 'tool' ? { call: e.ref(m.toolCallId), error: m.isError } : {}),
        ...(m.contentBlocks?.length ? {
          blocks: m.contentBlocks.map((block) => ({
            type: block.type === 'image' ? 'image' : block.type === 'text' ? 'text' : 'resource',
            version: e.ref(JSON.stringify(block)),
          })),
        } : {}),
      };
  }
}

// The key must vary for everything the renderer observes, including positions,
// call IDs, block types, error flags and opaque length estimates. Use that same
// pure renderer to produce a transient representation. Do not retain it.
const identity: EvidenceEncoder = {
  ref: value => 'ref/' + value,
  text: (category, value) => ({ category, value }),
  model: value => 'model/' + value,
  tool: value => 'tool/' + value,
};
const chunk = 32;
function messages<T>(
  e: EvidenceEncoder, kind: 'request' | 'transport', input: readonly T[],
  render: (encoder: EvidenceEncoder, row: T) => TraceFields, eligible: (row: T) => boolean,
): readonly TraceFields[] {
  const direct = (row: T) => render(e, row);
  if (!e.metadataChunk || input.length < chunk) return input.map(direct);
  const rows: TraceFields[] = [];
  for (let at = 0; at < input.length; at += chunk) {
    const block = input.slice(at, at + chunk);
    if (block.length !== chunk || at >= 2048 || !block.every(eligible)) {
      rows.push(...block.map(direct));
      continue;
    }
    const material = JSON.stringify(block.map(item => render(identity, item)));
    rows.push(...e.metadataChunk(kind, at, material, () => block.map(direct)));
  }
  return rows;
}

export function describeRequest(
  e: EvidenceEncoder, request: ProviderRequest, internal?: 'memory' | 'summary',
): TraceFields {
  return {
    model: e.model(request.model),
    instructions: e.text('instructions', request.instructions),
    nonBlankInstructions: request.instructions.trim().length > 0,
    messages: messages(e, 'request', request.messages, (key, m) => describeMessage(key, m, internal),
      m => m.content.length <= 8192 && !('contentBlocks' in m && m.contentBlocks?.length)
        && (m.role !== 'assistant' || m.toolCalls.every(c => c.argumentsJson.length <= 8192))),
    tools: request.tools.map((tool) => ({ tool: e.tool(tool.name), schema: e.ref(JSON.stringify(tool)) })),
  };
}

function object(x: unknown): Record<string, unknown> {
  return x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : {};
}
function list(x: unknown): readonly unknown[] { return Array.isArray(x) ? x : []; }
function str(x: unknown): string { return typeof x === 'string' ? x : ''; }
function enumValue(x: unknown, allowed: readonly string[]): string | null {
  return typeof x === 'string' && allowed.includes(x) ? x : null;
}

/** Observe exactly the serialized body given to the transport, not an inferred request.
 * Never persist the whole body, its headers, base64 or private reasoning. */
export function describeWire(e: EvidenceEncoder, body: unknown): TraceFields {
  if (typeof body !== 'string') return { format: 'unavailable' };
  const bytes = Buffer.byteLength(body);
  if (bytes > 16 * 1024 * 1024) return { format: 'too_large', bytes };
  // Neither the observer's transform label nor matching lengths prove equality.
  // UTF-16 distinguishes unpaired surrogates from the replacement character.
  if (e.metadataWire && bytes >= 8192 && bytes <= 1024 * 1024) {
    const digest = createHash('sha256').update(body, 'utf16le').digest('hex');
    return e.metadataWire(digest, () => projectWire(e, body, bytes));
  }
  return projectWire(e, body, bytes);
}

function projectWire(e: EvidenceEncoder, body: string, bytes: number): TraceFields {
  let root: Record<string, unknown>;
  try { root = object(JSON.parse(body)); } catch { return { format: 'unrecognized', bytes }; }
  if (!Array.isArray(root.messages)) return { format: 'unrecognized', bytes };
  return {
    format: 'chat_completions', bytes, model: e.model(str(root.model)),
    effort: enumValue(root.reasoning_effort, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
    thinking: enumValue(object(root.thinking).type, ['enabled', 'disabled']),
    maxOutputTokens: typeof root.max_tokens === 'number' && Number.isSafeInteger(root.max_tokens) ? root.max_tokens : null,
    tools: list(root.tools).map((entry) => {
      const fn = object(object(entry).function);
      return { tool: e.tool(str(fn.name)), version: e.ref(JSON.stringify(fn)) };
    }),
    messages: messages(e, 'transport', root.messages, (e, value: unknown) => {
      const row = object(value);
      const role = enumValue(row.role, ['system', 'assistant', 'user', 'tool']);
      const reasoning = str(row.reasoning_content);
      return {
        role,
        contentKind: row.content === null ? 'null' : typeof row.content === 'string' ? 'text'
          : Array.isArray(row.content) ? 'parts' : 'missing',
        ...(typeof row.content === 'string'
          ? { content: e.text('schema', row.content) }
          : { parts: list(row.content).map((item) => {
              const block = object(item);
              return block.type === 'text' ? { type: 'text', text: e.text('schema', str(block.text)) }
                : { type: block.type === 'image_url' ? 'image' : 'other', version: e.ref(JSON.stringify(block)) };
            }) }),
        ...(typeof row.tool_call_id === 'string' ? { call: e.ref(row.tool_call_id) } : {}),
        ...(Array.isArray(row.tool_calls) ? { calls: row.tool_calls.map((item: unknown) => {
          const call = object(item);
          const fn = object(call.function);
          return { call: e.ref(str(call.id)), tool: e.tool(str(fn.name)), arguments: e.text('schema', str(fn.arguments)) };
        }) } : {}),
        ...(reasoning ? { opaqueChars: reasoning.length, opaqueEstimate: estimateTokens(reasoning) } : {}),
      };
    }, value => {
      const entry = object(value);
      if (entry.content !== null && typeof entry.content !== 'string') return false;
      return str(entry.content).length <= 8192 && list(entry.tool_calls).every(item =>
        str(object(object(item).function).arguments).length <= 8192);
    }),
  };
}
