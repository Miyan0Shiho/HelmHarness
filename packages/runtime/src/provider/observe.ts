import { createHash, randomUUID } from 'node:crypto';
import type { TraceFields, TracePurpose } from '@helmharness/contracts';
import { observe, transportBlockReasons, type DiagnosticPort, type EvidenceEncoder, type ProtocolIssue, type TraceScope, type TransportObserver } from '../diagnostics.js';
import { assistant, describeRequest, describeWire } from '../context/diagnostics.js';
import { assertAssistantMessage } from '../domain/assistant-turn.js';
import { ProviderError } from '../domain/errors.js';
import type { AssistantMessage, TokenUsage } from '../domain/messages.js';
import type { Provider, ProviderEvent, ProviderRequest } from '../ports/provider.js';
import { checkedFailureKind } from '../ports/transport-failure.js';

export interface ModelObservation extends TraceScope {
  readonly purpose: TracePurpose;
  readonly modelCallId: string;
  readonly attemptIndex?: number;
  readonly segment?: number;
  readonly reserve?: number;
  readonly sources?: readonly string[];
}

/** Keep usage reports at the boundary. Repeated cumulative values are NOT deltas. */
function usageFields(report: TokenUsage): TraceFields | null {
  const { promptTokens, completionTokens, totalTokens, cachedPromptTokens, cacheMissPromptTokens, reasoningTokens } = report;
  const counts = [promptTokens, completionTokens, totalTokens];
  for (const value of [cachedPromptTokens, cacheMissPromptTokens, reasoningTokens]) {
    if (value !== undefined) counts.push(value);
  }
  if (counts.some((n) => !Number.isSafeInteger(n) || n < 0)
    || totalTokens !== promptTokens + completionTokens
    || (cachedPromptTokens ?? 0) > promptTokens || (cacheMissPromptTokens ?? 0) > promptTokens
    || (cachedPromptTokens !== undefined && cacheMissPromptTokens !== undefined
      && cachedPromptTokens + cacheMissPromptTokens !== promptTokens)
    || (reasoningTokens ?? 0) > completionTokens) return null;
  return {
    promptTokens, completionTokens, totalTokens,
    cachedPromptTokens: cachedPromptTokens ?? null, cacheMissPromptTokens: cacheMissPromptTokens ?? null,
    reasoningTokens: reasoningTokens ?? null,
  };
}

function usageStatus(
  conflicting: boolean, usage: TraceFields | null, valid: boolean, issue: ProtocolIssue | null, dispatches: number,
): string {
  if (conflicting) return 'conflicting';
  if (usage) return valid ? 'settled' : 'provisional';
  return (issue === 'preflight' || issue === 'guard_blocked') && dispatches === 0 ? 'notDispatched' : 'missing';
}

const finishNames = ['stop', 'tool_calls', 'length', 'content_filter', 'unknown'];
const providerCodes = [
  'provider_auth', 'provider_quota', 'provider_rate_limit', 'provider_bad_request', 'provider_network',
  'provider_unavailable', 'provider_aborted', 'provider_protocol', 'provider_unknown',
];

// Only canonical JSON with a top-level messages array can be shortened.
// Re-encoding rules out duplicate keys and ambiguous property spellings.
function canonicalMessages(body: string, seed = false) {
  const marker = '"messages":[';
  const at = body.indexOf(marker);
  if (at < 0) return;
  const start = at + marker.length;
  if (seed && (body.lastIndexOf(']') - start) * 2 < body.length) return;
  try {
    const root = JSON.parse(body);
    if (Array.isArray(root?.messages) && JSON.stringify(root) === body
        && Array.isArray(JSON.parse(body.slice(0, start) + ']}')?.messages)) {
      return { start, rows: root.messages as unknown[] };
    }
  } catch { /* Use the normal wire projection. */ }
}

function describeDispatch(e: EvidenceEncoder, body: unknown): TraceFields {
  if (!e.metadataPrefix || !e.metadataChunk || typeof body !== 'string' || body.length * 3 < 8192) return describeWire(e, body);
  const bytes = Buffer.byteLength(body);
  if (bytes < 8192 || bytes > 1024 * 1024) return describeWire(e, body);
  const { metadataWire, metadataPrefix: prefix, ...plain } = e;
  const { start, end } = prefix;
  const separator = body[end];
  // Include the root preamble. Only a verified boundary can split the
  // array. Copy the hash to preserve the ordinary full-body identity for
  // dispatch-to-forward reuse, including unmatched UTF-16 surrogates.
  const hash = end > start && (separator === ',' || separator === ']')
    ? createHash('sha256').update(body.slice(0, end), 'utf16le') : undefined;
  const project = (): TraceFields => {
    const saved = hash && prefix.read(hash.copy().digest('hex'));
    const shorter = saved && body.slice(0, start) + body.slice(end + Number(separator === ','));
    const rest = shorter && canonicalMessages(shorter);
    // Removing the prefix must not make a trailing comma appear valid.
    const hit = saved && rest && rest.start === start && (separator === ']' || rest.rows.length > 0)
      && saved.length + rest.rows.length <= 2048;
    const direct = hit ? describeWire({ ...plain, metadataChunk: (kind, offset, material, render) =>
      plain.metadataChunk!(kind, saved.length + offset, material, render) }, shorter) : describeWire(plain, body);
    if (!Array.isArray(direct['messages'])) return direct;
    const tail = direct['messages'] as readonly TraceFields[];
    const messages = hit ? saved.concat(tail) : tail;
    if (tail.length >= 32 && messages.length <= 2048) {
      const complete = tail.length - tail.length % 32;
      prefix.offer(messages.slice(0, messages.length - tail.length + complete), () => {
        const eligible = hit ? rest : canonicalMessages(body, true);
        if (!eligible) return;
        const size = JSON.stringify(eligible.rows.slice(0, complete)).length - 2;
        const next = (hit ? end + 1 : eligible.start) + size;
        // Large tool descriptions can dominate a small message history.
        if ((next - eligible.start) * 2 < body.length) return;
        const digest = (hit ? hash.copy() : createHash('sha256'))
          .update(body.slice(hit ? end : 0, next), 'utf16le').digest('hex');
        return { start: eligible.start, end: next, digest };
      });
    }
    return hit ? { ...direct, bytes, messages } : direct;
  };
  if (!metadataWire) return project();
  const digest = (hash?.copy() ?? createHash('sha256')).update(hash ? body.slice(end) : body, 'utf16le').digest('hex');
  return metadataWire(digest, project);
}

/** A single observer per invocation. No global active request, no writes to
 * ProviderRequest and no trace data in any future prompt. */
export function observeModel(
  port: DiagnosticPort | undefined, scope: ModelObservation, provider: Provider,
  request: ProviderRequest, signal: AbortSignal,
): AsyncIterable<ProviderEvent> {
  if (!port) return provider.stream(request, { signal });
  return stream(port, scope, provider, request, signal);
}

async function* stream(
  port: DiagnosticPort, scope: ModelObservation, provider: Provider, request: ProviderRequest, signal: AbortSignal,
): AsyncIterable<ProviderEvent> {
  const { sessionId, step, runId, purpose, modelCallId, compactionId, attemptIndex = 0, segment, reserve } = scope;
  const call: TraceScope = {
    sessionId, step: step ?? null, runId: runId ?? null, purpose, modelCallId,
    ...(compactionId ? { compactionId } : {}),
  };
  if (attemptIndex === 0) {
    observe(port, call, 'model.requested', (e) => ({
      ...describeRequest(e, request, purpose === 'answer' ? undefined : purpose),
      segment: segment ?? null, reserve: reserve ?? null,
      ...(scope.sources ? { sources: scope.sources.map((id) => e.ref(id)) } : {}),
    }));
  }
  const attempt = { ...call, attemptId: randomUUID() };
  observe(port, attempt, 'provider.attempted', (e) => ({
    provider: provider.id === 'deepseek-chat-completions' ? 'deepseek-chat-completions' : e.ref(provider.id),
    attemptIndex, retryOfIndex: attemptIndex ? attemptIndex - 1 : null,
  }));
  const started = performance.now();
  const elapsed = () => Math.round((performance.now() - started) * 100) / 100;
  let dispatch = attempt;
  let dispatches = 0;
  let blocks = 0;
  let blocked = false;
  let forwarded = false;
  let dispatchedAt: number | null = null;
  let route: string = 'unknown';
  let status: number | null = null;
  let headersMs: number | null = null;
  let frames = 0;
  let firstFrameMs: number | null = null;
  let lastFrameMs: number | null = null;
  let firstContentMs: number | null = null;
  let firstOpaqueMs: number | null = null;
  let lastProgressFrame = 0;
  let lastProgressAt = 0;
  let samples = 0;
  let firstToolMs: number | null = null;
  let contentChars = 0;
  let opaqueChars = 0;
  // Keep identifiers in memory only until the host encoder redacts them.
  // A slot is a fragment, never an executable proposal.
  const slots = new Map<number, { name: string | null; id: string | null; parts: number; chars: number }>();
  let slotsTruncated = false;
  let finish: string | null = null;
  let issue: ProtocolIssue | null = null;
  let errorCode: string | null = null;
  let retriable = false;
  let exhausted = false;
  let terminal: AssistantMessage | null = null;
  let terminals = 0;
  let reportCount = 0;
  let conflicting = false;
  let usage: TraceFields | null = null;
  const transport: TransportObserver = {
    localAttempt(id) {
      if (id !== sessionId || (purpose !== 'answer' && purpose !== 'summary')) return;
      return { attemptId: attempt.attemptId, purpose };
    },
    dispatch(body, source) {
      dispatchedAt = Date.now();
      route = source ?? 'unknown';
      const retryOf = dispatch.dispatchId ?? null;
      dispatch = { ...attempt, dispatchId: randomUUID() };
      dispatches += 1;
      blocked = forwarded = false;
      status = null;
      headersMs = null;
      observe(port, dispatch, 'transport.dispatched', (e) => ({
        ...describeDispatch(e, body), route, dispatchedAt, dispatchIndex: dispatches - 1, retryOf, elapsedMs: elapsed(),
      }));
    },
    forwarded(body, source, transform) {
      if (!dispatch.dispatchId || forwarded || blocked || status !== null) return;
      forwarded = true;
      observe(port, dispatch, 'transport.forwarded', e => ({
        ...describeWire(e, body), route: source, elapsedMs: elapsed(),
        transform: transform === 'unchanged' || transform === 'workspace_normalized' ? transform : null,
      }));
    },
    blocked(reason, bytes) {
      if (!dispatch.dispatchId || forwarded || blocked || status !== null || !transportBlockReasons.includes(reason)) return;
      blocked = true;
      blocks++;
      observe(port, dispatch, 'transport.blocked', () => ({
        reason, bytes: bytes != null && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null, elapsedMs: elapsed(),
      }));
    },
    headers(code) {
      // A contradictory observation invalidates the prior negative assertion.
      if (blocked) { blocked = false; blocks--; }
      status = code;
      headersMs = elapsed();
      observe(port, dispatch, 'transport.headers', () => ({ status, elapsedMs: headersMs }));
    },
    failed(aborted, kind) {
      if (blocked) return;
      const classification = kind === undefined ? {} : { failureKind: checkedFailureKind(kind) };
      observe(port, dispatch, 'transport.failure', () => ({
        aborted: aborted === true, elapsedMs: elapsed(), remoteAccepted: null, ...classification,
      }));
    },
    frame() {
      frames += 1;
      lastFrameMs = elapsed();
      firstFrameMs ??= lastFrameMs;
    },
    finish(reason) { finish = finishNames.includes(reason) ? reason : 'unknown'; },
    issue(stage) { issue = stage; },
  };
  function streamState(e: EvidenceEncoder) {
    return {
      headersMs, frames, firstFrameMs, lastFrameMs, firstContentMs, firstOpaqueMs,
      firstToolMs, contentChars, opaqueChars,
      slots: Array.from(slots, ([index, slot]) => ({
        index, argumentChars: slot.chars, parts: slot.parts,
        tool: slot.name ? e.tool(slot.name) : null,
        call: slot.id ? e.ref(slot.id) : null,
        offered: slot.name ? request.tools.some(tool => tool.name === slot.name) : null,
      })), slotsTruncated,
    };
  }
  // A process can die before the usage frame or the finaliser. Persist the first
  // sign of each channel, plus bounded samples for long streams. Never store deltas.
  function progress(stage: 'first_content' | 'first_opaque' | 'first_tool' | 'sample') {
    lastProgressAt = elapsed();
    lastProgressFrame = frames;
    if (stage === 'sample') samples++;
    observe(port, dispatch, 'provider.progress', e => ({
      ...streamState(e), stage, elapsedMs: lastProgressAt, samples,
    }));
  }
  function noteUsage(report: TokenUsage, source: 'stream' | 'terminal') {
    const observed = usageFields(report);
    reportCount += 1;
    if (!observed) conflicting = true;
    else if (!usage) usage = observed;
    else {
      const merged = { ...usage };
      for (const [key, n] of Object.entries(observed)) {
        if (n === null) continue;
        if (merged[key] !== null && merged[key] !== n) conflicting = true;
        merged[key] = n;
      }
      if (!conflicting) usage = merged;
    }
    observe(port, dispatch, 'usage.observed', e => ({
      source, ordinal: reportCount, usage: observed, conflicting, elapsedMs: elapsed(),
      ...(source === 'stream' && reportCount === 1 ? { snapshot: streamState(e), observedFinish: finish } : {}),
    }));
  }
  try {
    for await (const event of provider.stream(request, { signal, observer: transport })) {
      if (terminals > 0 && event.type !== 'turn') issue ??= 'after_finish';
      switch (event.type) {
        case 'content':
          contentChars += event.delta.length;
          if (contentChars && firstContentMs === null) { firstContentMs = elapsed(); progress('first_content'); }
          break;
        case 'reasoning':
          opaqueChars += event.delta.length;
          if (opaqueChars && firstOpaqueMs === null) { firstOpaqueMs = elapsed(); progress('first_opaque'); }
          break;
        case 'tool_call_delta': {
          const first = firstToolMs === null;
          firstToolMs ??= elapsed();
          if (slots.size < 128 || slots.has(event.index)) {
            const slot = slots.get(event.index) ?? { name: null, id: null, parts: 0, chars: 0 };
            slot.name ??= event.name ?? null;
            slot.id ??= event.id ?? null;
            slot.chars += event.argumentsDelta?.length ?? 0;
            slot.parts++;
            slots.set(event.index, slot);
          } else slotsTruncated = true;
          if (first) progress('first_tool');
          break;
        }
        case 'usage':
          noteUsage(event.usage, 'stream');
          break;
        case 'turn':
          if (event.usage) noteUsage(event.usage, 'terminal');
          terminals += 1;
          if (terminals > 1) issue = 'multiple_terminals';
          else {
            try {
              terminal = assertAssistantMessage(event.message);
              finish ??= terminal.finishReason;
            } catch { issue = 'invalid_terminal'; }
          }
          break;
      }
      if (samples < 32 && frames - lastProgressFrame >= 256 &&
          (frames - lastProgressFrame >= 4096 || (lastFrameMs ?? 0) - lastProgressAt >= 2000)) progress('sample');
      yield event;
    }
    exhausted = true;
    if (!terminal) issue ??= 'missing_terminal';
  } catch (error) {
    if (error instanceof ProviderError) {
      errorCode = providerCodes.includes(error.code) ? error.code : 'provider_unknown';
      retriable = error.retriable;
      if (error.code === 'provider_aborted') issue = 'cancelled';
      if (error.code === 'provider_network') issue ??= 'network';
    } else errorCode = 'unknown';
    issue ??= 'stream';
    throw error;
  } finally {
    if (signal.aborted) issue = 'cancelled';
    if (!exhausted && !issue) issue = 'stream';
    if (blocked && !terminal && frames === 0 && !usage) issue = 'guard_blocked';
    const validTerminal = exhausted && issue === null && terminal !== null && terminals === 1;
    const usageState = usageStatus(conflicting, usage, validTerminal, issue, dispatches - blocks);
    const elapsedMs = elapsed();
    observe(port, dispatch, 'provider.finished', (e) => ({
      validTerminal, finish, issue, errorCode, retriable,
      route, dispatchedAt, model: e.model(request.model),
      exhausted, dispatches, blocks, lastBlocked: blocked, status, ...streamState(e), elapsedMs,
      usageState, reports: reportCount, usage: conflicting ? null : usage,
      reserve: reserve ?? null,
      output: validTerminal && terminal ? assistant(e, terminal, purpose === 'answer' ? 'assistant' : purpose) : null,
    }));
  }
}
