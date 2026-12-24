import { randomUUID } from 'node:crypto';
import type { TraceFields, TracePurpose } from '@helmharness/contracts';
import { observe, type DiagnosticPort, type ProtocolIssue, type TraceScope, type TransportObserver } from '../diagnostics.js';
import { assistant, describeRequest, describeWire } from '../context/diagnostics.js';
import { assertAssistantMessage } from '../domain/assistant-turn.js';
import { ProviderError } from '../domain/errors.js';
import type { AssistantMessage, TokenUsage } from '../domain/messages.js';
import type { Provider, ProviderEvent, ProviderRequest } from '../ports/provider.js';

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
  return issue === 'preflight' && dispatches === 0 ? 'notDispatched' : 'missing';
}

const finishNames = ['stop', 'tool_calls', 'length', 'content_filter', 'unknown'];
const providerCodes = [
  'provider_auth', 'provider_quota', 'provider_rate_limit', 'provider_bad_request', 'provider_network',
  'provider_unavailable', 'provider_aborted', 'provider_protocol', 'provider_unknown',
];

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
  const attempt: TraceScope = { ...call, attemptId: randomUUID() };
  observe(port, attempt, 'provider.attempted', (e) => ({
    provider: provider.id === 'deepseek-chat-completions' ? 'deepseek-chat-completions' : e.ref(provider.id),
    attemptIndex, retryOfIndex: attemptIndex ? attemptIndex - 1 : null,
  }));
  const started = performance.now();
  const elapsed = () => Math.round((performance.now() - started) * 100) / 100;
  let dispatch = attempt;
  let dispatches = 0;
  let dispatchedAt: number | null = null;
  let route: string = 'unknown';
  let status: number | null = null;
  let headersMs: number | null = null;
  let frames = 0;
  let firstFrameMs: number | null = null;
  let lastFrameMs: number | null = null;
  let firstContentMs: number | null = null;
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
    dispatch(body, source) {
      dispatchedAt = Date.now();
      route = source ?? 'unknown';
      const retryOf = dispatch.dispatchId ?? null;
      dispatch = { ...attempt, dispatchId: randomUUID() };
      dispatches += 1;
      status = null;
      headersMs = null;
      observe(port, dispatch, 'transport.dispatched', (e) => ({
        ...describeWire(e, body), route, dispatchedAt, dispatchIndex: dispatches - 1, retryOf, elapsedMs: elapsed(),
      }));
    },
    forwarded(body, source, transform) {
      if (!dispatch.dispatchId) return;
      observe(port, dispatch, 'transport.forwarded', e => ({
        ...describeWire(e, body), route: source, elapsedMs: elapsed(),
        transform: transform === 'unchanged' || transform === 'workspace_normalized' ? transform : null,
      }));
    },
    headers(code) {
      status = code;
      headersMs = elapsed();
      observe(port, dispatch, 'transport.headers', () => ({ status, elapsedMs: headersMs }));
    },
    failed(aborted) {
      observe(port, dispatch, 'transport.failure', () => ({ aborted, elapsedMs: elapsed(), remoteAccepted: null }));
    },
    frame() {
      frames += 1;
      lastFrameMs = elapsed();
      firstFrameMs ??= lastFrameMs;
    },
    finish(reason) { finish = finishNames.includes(reason) ? reason : 'unknown'; },
    issue(stage) { issue = stage; },
  };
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
    observe(port, dispatch, 'usage.observed', () => ({
      source, ordinal: reportCount, usage: observed, conflicting, elapsedMs: elapsed(),
    }));
  }
  try {
    for await (const event of provider.stream(request, { signal, observer: transport })) {
      switch (event.type) {
        case 'content':
          if (event.delta.length > 0) firstContentMs ??= elapsed();
          contentChars += event.delta.length;
          break;
        case 'reasoning':
          opaqueChars += event.delta.length;
          break;
        case 'tool_call_delta':
          firstToolMs ??= elapsed();
          if (slots.size < 128 || slots.has(event.index)) {
            const slot = slots.get(event.index) ?? { name: null, id: null, parts: 0, chars: 0 };
            slot.name ??= event.name ?? null;
            slot.id ??= event.id ?? null;
            slot.chars += event.argumentsDelta?.length ?? 0;
            slot.parts++;
            slots.set(event.index, slot);
          } else slotsTruncated = true;
          break;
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
    const validTerminal = exhausted && issue === null && terminal !== null && terminals === 1;
    const usageState = usageStatus(conflicting, usage, validTerminal, issue, dispatches);
    const elapsedMs = elapsed();
    observe(port, dispatch, 'provider.finished', (e) => ({
      validTerminal, finish, issue, errorCode, retriable,
      route, dispatchedAt, model: e.model(request.model),
      exhausted, dispatches, status, headersMs, frames, firstFrameMs, lastFrameMs, firstContentMs,
      firstToolMs, contentChars, opaqueChars, elapsedMs,
      slots: Array.from(slots, ([index, slot]) => ({
        index, argumentChars: slot.chars, parts: slot.parts,
        tool: slot.name ? e.tool(slot.name) : null,
        call: slot.id ? e.ref(slot.id) : null,
        offered: slot.name ? request.tools.some(tool => tool.name === slot.name) : null,
      })), slotsTruncated,
      usageState, reports: reportCount, usage: conflicting ? null : usage,
      reserve: reserve ?? null,
      output: validTerminal && terminal ? assistant(e, terminal, purpose === 'answer' ? 'assistant' : purpose) : null,
    }));
  }
}
