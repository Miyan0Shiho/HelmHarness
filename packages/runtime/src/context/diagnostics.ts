import { createHash } from 'node:crypto';
import type { TraceFields } from '@helmharness/contracts';
import type { EvidenceClass, EvidenceEncoder } from '../diagnostics.js';
import type { AssistantMessage, ModelMessage, ToolCall } from '../domain/messages.js';
import type { ProviderRequest } from '../ports/provider.js';
import { estimateTokens } from '../internal/estimate.js';

/** Ordered projections, never a dump of provider objects, message blocks or SDK parameters. */
type CallInputs = readonly [id: string, name: string, args: string];
const callInputs = (call: ToolCall): CallInputs => [call.id, call.name, call.argumentsJson];

function renderCall(e: EvidenceEncoder, [id, name, args]: CallInputs, category: 'arguments' | 'schema'): TraceFields {
  return { call: e.ref(id), tool: e.tool(name), arguments: e.text(category, args) };
}

export function proposal(e: EvidenceEncoder, call: ToolCall): TraceFields {
  return renderCall(e, callInputs(call), 'arguments');
}

// Keep the selected values in positional form only during this call. The
// exported descriptors still have the original, named fields and order.
function assistantInputs(m: AssistantMessage, category: EvidenceClass) {
  return [m.role, category, m.content, m.reasoning.length, m.toolCalls.map(callInputs)] as const;
}

function renderAssistant(e: EvidenceEncoder, inputs: ReturnType<typeof assistantInputs>): TraceFields {
  const [, category, content, opaqueChars, calls] = inputs;
  return { content: e.text(category, content), opaqueChars, calls: calls.map(call => renderCall(e, call, 'arguments')) };
}

export function assistant(e: EvidenceEncoder, message: AssistantMessage, category: EvidenceClass): TraceFields {
  return renderAssistant(e, assistantInputs(message, category));
}

function messageInputs(m: ModelMessage, internal?: 'memory' | 'summary' | 'schema') {
  switch (m.role) {
    case 'assistant': return assistantInputs(m, internal ?? 'assistant');
    case 'system': return [m.role, internal ?? 'instructions', m.content] as const;
    case 'user': return [m.role, internal ?? 'user', m.content, m.contentBlocks?.length ? m.contentBlocks : null] as const;
    case 'tool': return [m.role, m.isError ? 'error' : internal ?? 'result', m.content, m.contentBlocks?.length ? m.contentBlocks : null,
      m.toolCallId, m.isError] as const;
  }
}

type MessageInputs = ReturnType<typeof messageInputs>;
function renderMessage(e: EvidenceEncoder, inputs: MessageInputs): TraceFields {
  if (inputs[0] === 'assistant') return { role: inputs[0], ...renderAssistant(e, inputs) };
  const [role, category, content, blocks, call, error] = inputs;
  return {
    role, content: e.text(category, content),
    ...(role === 'tool' ? { call: e.ref(call), error } : {}),
    ...(blocks ? { blocks: blocks.map(block => ({
      type: block.type === 'image' ? 'image' : block.type === 'text' ? 'text' : 'resource',
      version: e.ref(JSON.stringify(block)),
    })) } : {}),
  };
}

export function describeMessage(e: EvidenceEncoder, m: ModelMessage, internal?: 'memory' | 'summary'): TraceFields {
  return renderMessage(e, messageInputs(m, internal));
}

// Use the same selected values to render and identify each eligible row. Do
// not pass attachments or private reasoning text into a metadata chunk key.
const chunk = 32;
function messages<T, Inputs>(
  e: EvidenceEncoder, kind: 'request' | 'transport', input: readonly T[],
  select: (row: T) => Inputs, render: (inputs: Inputs) => TraceFields, eligible: (inputs: Inputs) => boolean,
): readonly TraceFields[] {
  const direct = (row: T) => render(select(row));
  if (!e.metadataChunk || input.length < chunk) return input.map(direct);
  const rows: TraceFields[] = [];
  for (let at = 0; at < input.length; at += chunk) {
    const block = input.slice(at, at + chunk).map(select);
    const build = () => block.map(render);
    if (block.length !== chunk || at >= 2048 || !block.every(eligible)) rows.push(...build());
    else rows.push(...e.metadataChunk(kind, at, JSON.stringify(block), build));
  }
  return rows;
}

// Invalid runtime values must reach the normal encoder instead of aliasing
// an existing key through JSON's handling of omitted or non-string values.
function reusableCall([id, name, args]: CallInputs): boolean {
  return typeof id === 'string' && typeof name === 'string' && typeof args === 'string' && args.length <= 8192;
}

function reusableMessage(inputs: MessageInputs): boolean {
  const [, category, content] = inputs;
  if (typeof category !== 'string' || typeof content !== 'string' || content.length > 8192) return false;
  if (inputs[0] === 'assistant') {
    const [, , , opaqueChars, calls] = inputs;
    return Number.isSafeInteger(opaqueChars) && calls.every(reusableCall);
  }
  const [role, , , blocks, call, error] = inputs;
  return !blocks && (role !== 'tool' || typeof call === 'string' && typeof error === 'boolean');
}

export function describeRequest(
  e: EvidenceEncoder, request: ProviderRequest, internal?: 'memory' | 'summary',
): TraceFields {
  return {
    model: e.model(request.model),
    instructions: e.text('instructions', request.instructions),
    nonBlankInstructions: request.instructions.trim().length > 0,
    // A summary prompt can combine error text and history. Match the
    // wire's marker-only policy even when the whole prompt is allowlisted.
    messages: messages(e, 'request', request.messages, m => messageInputs(m, internal === 'summary' ? 'schema' : internal),
      row => renderMessage(e, row), reusableMessage),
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

function wireInputs(value: unknown) {
  const row = object(value);
  const reasoning = str(row.reasoning_content);
  return [
    enumValue(row.role, ['system', 'assistant', 'user', 'tool']),
    row.content,
    typeof row.tool_call_id === 'string' ? row.tool_call_id : null,
    Array.isArray(row.tool_calls) ? row.tool_calls.map((item: unknown) => {
      const call = object(item);
      const fn = object(call.function);
      return [str(call.id), str(fn.name), str(fn.arguments)] as const;
    }) : null,
    reasoning.length,
    reasoning ? estimateTokens(reasoning) : 0,
  ] as const;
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
    messages: messages(e, 'transport', root.messages, wireInputs, inputs => {
      const [role, content, call, calls, opaqueChars, opaqueEstimate] = inputs;
      return {
        role,
        contentKind: content === null ? 'null' : typeof content === 'string' ? 'text'
          : Array.isArray(content) ? 'parts' : 'missing',
        ...(typeof content === 'string'
          ? { content: e.text('schema', content) }
          : { parts: list(content).map((item) => {
              const block = object(item);
              return block.type === 'text' ? { type: 'text', text: e.text('schema', str(block.text)) }
                : { type: block.type === 'image_url' ? 'image' : 'other', version: e.ref(JSON.stringify(block)) };
            }) }),
        ...(call !== null ? { call: e.ref(call) } : {}),
        ...(calls ? { calls: calls.map(call => renderCall(e, call, 'schema')) } : {}),
        ...(opaqueChars ? { opaqueChars, opaqueEstimate } : {}),
      };
    }, ([, content, , calls]) => (content === null || typeof content === 'string' && content.length <= 8192)
      && (!calls || calls.every(reusableCall))),
  };
}
