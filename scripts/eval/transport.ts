import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { isNativeError } from 'node:util/types';
import {
  createDeepSeekProvider, ProviderError, type ProviderErrorCode, type FinishReason, type Provider, type TokenUsage, type TransportObserver,
} from '../../packages/runtime/dist/index.js';

export const origin = 'https://api.deepseek.com';
export const model = 'deepseek-flash';
export const limits = {
  perCase: 4, bytes: 16_000, outputTokens: 512, retries: 0, timeoutMs: 30_000,
  reserveCny: 0.04, maxCases: 21,
} as const;
export const workflowLimits = {
  ...limits, perCase: 8, bytes: 32_000, outputTokens: 2_048, reserveCny: 0.09, maxCases: 5,
} as const;
// The comparison runner also enforces one cross-arm ledger. Legacy evaluation profiles stay unchanged.
export const reviewLimits = {
  ...workflowLimits, bytes: 64_000, perCase: 60, timeoutMs: 120_000, reserveCny: 0.21, maxCases: 1,
} as const;
// Separate profile for the expressly authorised sustained study. Existing profiles and
// their ledgers retain their earlier limits. The counter spans new sessions only.
export const fieldLimits = {
  ...reviewLimits, bytes: 96_000, outputTokens: 8_192, perCase: 120, maxBatch: 240, timeoutMs: 180_000, reserveCny: 0.28,
} as const;
// Release review compares the ordinary host window with the same workflow
// under pressure. Its wire ceiling and ledger are independent of earlier runs.
export const releaseLimits = {
  ...fieldLimits, bytes: 240_000, perCase: 60, maxBatch: 120, reserveCny: 0.60,
} as const;
// Peak tariff, CNY per million tokens. This estimates charges, it cannot cap the provider's bill.
export const pricing = {
  input: 2, cached: 0.04, output: 8, checked: '2026-12-24',
  source: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/',
} as const;

export function estimateCny(usage: TokenUsage): number {
  const hit = usage.cachedPromptTokens ?? 0;
  return ((usage.promptTokens - hit) * pricing.input + hit * pricing.cached
    + usage.completionTokens * pricing.output) / 1_000_000;
}

export type Mode = 'offline_replay' | 'real_model';
export type Call = {
  bodyBytes: number; toolBytes: number; messageBytes: number; tools: number;
  status: number | null; elapsedMs: number; usage: TokenUsage | null; estimatedPeakCny: number | null;
  finishReason?: FinishReason; outputEmpty?: boolean;
  settlementIssue?: 'unknown_usage' | 'cost_reserve_exceeded' | 'settlement_stop' | 'settlement_failed';
  streamFailure?: {
    code: ProviderErrorCode | 'unclassified'; content: boolean; reasoning: boolean; tool: boolean;
    lastReportedUsage: TokenUsage | null;
  };
};
type Transport = typeof globalThis.fetch;

export class Budget {
  readonly mode: Mode;
  readonly maxRequests: number;
  readonly taskLimit: number;
  attempts = 0;
  estimatedPeakCny = 0;
  stopped: string | null = null;

  readonly paired: boolean;
  readonly profile: typeof limits | typeof workflowLimits | typeof fieldLimits | typeof releaseLimits | (Omit<typeof reviewLimits, 'outputTokens'> & { outputTokens: 2048 | 8192 });
  constructor(mode: Mode, cases: number | { pairs: number } | { workflows: number } | { review: 2048 | 8192 } | { field: 8192 } | { release: 8192 }, recheck = false) {
    this.mode = mode;
    this.paired = typeof cases !== 'number' && 'pairs' in cases;
    if (typeof cases !== 'number' && 'release' in cases) {
      if (recheck || cases.release !== releaseLimits.outputTokens) throw new Error('Invalid release cap');
      this.profile = releaseLimits;
      this.maxRequests = this.taskLimit = releaseLimits.perCase;
      return;
    }
    if (typeof cases !== 'number' && 'field' in cases) {
      if (recheck || cases.field !== fieldLimits.outputTokens) throw new Error('Invalid field cap');
      this.profile = fieldLimits;
      this.maxRequests = this.taskLimit = fieldLimits.perCase;
      return;
    }
    if (typeof cases !== 'number' && 'review' in cases) {
      if (recheck || ![2048, 8192].includes(cases.review)) throw new Error('Invalid review cap');
      this.profile = { ...reviewLimits, outputTokens: cases.review };
      this.maxRequests = this.taskLimit = reviewLimits.perCase;
      return;
    }
    if (typeof cases !== 'number' && 'workflows' in cases) {
      if (recheck || !Number.isInteger(cases.workflows) || cases.workflows < 1 || cases.workflows > 4) {
        throw new Error('Invalid workflow count');
      }
      this.profile = workflowLimits;
      this.taskLimit = workflowLimits.perCase;
      this.maxRequests = limits.perCase + cases.workflows * this.taskLimit;
      return;
    }
    this.profile = limits;
    if (typeof cases !== 'number') {
      if (!Number.isInteger(cases.pairs) || cases.pairs < 1 || cases.pairs > 20) throw new Error('Invalid pair count');
      if (recheck) throw new Error('Recheck is only for baseline tasks');
      this.taskLimit = limits.perCase;
      this.maxRequests = limits.perCase + cases.pairs * (limits.perCase + 1);
      return;
    }
    if (!Number.isInteger(cases) || cases < 1 || cases > limits.maxCases) throw new Error('Invalid case count');
    if (recheck && (cases < 2 || cases > 7)) throw new Error('Recheck requires one to six tasks');
    this.taskLimit = recheck ? 6 : limits.perCase;
    this.maxRequests = limits.perCase + (cases - 1) * this.taskLimit;
  }
  stop(reason: string): never {
    this.stopped ??= reason;
    throw new Error(this.stopped);
  }
  limitFor(id: string) {
    if (this.paired && id.endsWith('-inline')) return 1;
    return id === 'core' ? limits.perCase : this.taskLimit;
  }
  admit(caseCalls: number, id = 'core') {
    if (this.stopped || caseCalls >= this.limitFor(id) || this.attempts >= this.maxRequests) {
      this.stop('request_limit');
    }
    this.attempts++;
  }
  charge(call: Call, usage: TokenUsage | null) {
    if (this.mode === 'offline_replay') return;
    if (!usage) this.stop('missing_usage');
    const hit = usage.cachedPromptTokens;
    const miss = usage.cacheMissPromptTokens;
    if ([usage.promptTokens, usage.completionTokens, usage.totalTokens, usage.reasoningTokens, hit, miss]
          .some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0))
        || (usage.reasoningTokens !== undefined && usage.reasoningTokens > usage.completionTokens)
        || usage.promptTokens + usage.completionTokens !== usage.totalTokens
        || usage.completionTokens > this.profile.outputTokens || usage.promptTokens < 1
        || (hit !== undefined && hit > usage.promptTokens)
        || (miss !== undefined && miss > usage.promptTokens)
        || (hit !== undefined && miss !== undefined && hit + miss !== usage.promptTokens)) {
      this.stop('invalid_usage');
    }
    call.usage = usage;
    call.estimatedPeakCny = estimateCny(usage);
    this.estimatedPeakCny += call.estimatedPeakCny;
    if (call.estimatedPeakCny > this.profile.reserveCny) this.stop('cost_reserve_exceeded');
  }
}

function record(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function stats(body: string, outputTokens: number = limits.outputTokens) {
  const data: unknown = JSON.parse(body);
  if (!record(data) || !Array.isArray(data.messages) || !data.messages.length
      || data.model !== model || data.reasoning_effort !== 'low' || data.max_tokens !== outputTokens
      || data.stream !== true || !record(data.stream_options) || data.stream_options.include_usage !== true
      || !record(data.thinking) || data.thinking.type !== 'enabled'
      || !data.messages.every(message => record(message) && (typeof message.content === 'string' || message.content === null))
      || (data.tools !== undefined && !Array.isArray(data.tools))) throw new Error('Unexpected request shape');
  const tools: unknown[] = data.tools ?? [];
  const names = tools.map(tool => {
    if (!record(tool) || tool.type !== 'function' || !record(tool.function)
        || typeof tool.function.name !== 'string') throw new Error('Unexpected tool shape');
    return tool.function.name;
  });
  return { names, sizes: {
    bodyBytes: Buffer.byteLength(body), tools: names.length,
    toolBytes: tools.length ? Buffer.byteLength(JSON.stringify(tools)) : 0,
    messageBytes: Buffer.byteLength(JSON.stringify(data.messages)),
  } };
}

/** Normalize the synthetic path identically for full and restricted wire-size comparisons. */
export function projectBody(body: string, workspace: string) {
  return body.replaceAll(JSON.stringify(workspace).slice(1, -1), '.').replaceAll(workspace.replaceAll('\\', '/'), '.');
}

export function guardedProvider(options: {
  budget: Budget; calls: Call[]; taskId?: string; allowed: readonly string[]; workspace: string;
  transport: Transport; key: string; onAttempt?: () => void;
  // Validate and reserve the normalized bytes before marking them as forwarded.
  // A rejected policy and an accounting failure are both local, not network failures.
  beforeDispatch?: (body: string) => void | 'study_policy' | 'fixture_input' | 'private_input';
  /** A study plan may narrow, never raise, the transport counter. */
  caseLimit?: number;
}): Provider {
  const { budget, calls, allowed, workspace, key, transport } = options;
  const transportFor = (observer?: TransportObserver): Transport => async (input, init) => {
    function block(reason: Parameters<NonNullable<TransportObserver['blocked']>>[0], bytes?: number) {
      try { observer?.blocked?.(reason, bytes); }
      catch { /* preserve the original admission error even when diagnostics fail */ }
    }
    const url = input instanceof Request ? input.url : input.toString();
    if (url !== origin + '/chat/completions' || init?.method !== 'POST' || typeof init.body !== 'string') {
      block('unexpected_endpoint');
      return budget.stop('unexpected_endpoint');
    }
    // Temporary directory names can include the account name. Never forward ambient SDK headers.
    const body = projectBody(init.body, workspace);
    if (body.includes(key) || body.includes(JSON.stringify(homedir()).slice(1, -1))
        || body.includes(homedir().replaceAll('\\', '/'))) {
      block('private_input');
      budget.stop('private_input');
    }
    const bytes = Buffer.byteLength(body);
    if (bytes > budget.profile.bytes) {
      block('body_limit', bytes);
      budget.stop('body_limit');
    }
    let shape;
    try { shape = stats(body, budget.profile.outputTokens); }
    catch (error) { block('invalid_shape', bytes); throw error; }
    const { names, sizes } = shape;
    if (names.some(name => !allowed.includes(name))) {
      block('unexpected_tool', bytes);
      budget.stop('unexpected_tool');
    }
    if (options.caseLimit !== undefined &&
        (!Number.isSafeInteger(options.caseLimit) || calls.length >= options.caseLimit)) {
      block('request_limit', bytes);
      budget.stop('study_limit');
    }
    try { budget.admit(calls.length, options.taskId); }
    catch (error) { block('request_limit', bytes); throw error; }
    let refused;
    try { refused = options.beforeDispatch?.(body); }
    catch { block('accounting_error', bytes); budget.stop('admission_failed'); }
    if (refused !== undefined) {
      const reason = refused === 'study_policy' || refused === 'fixture_input' || refused === 'private_input'
        ? refused : 'accounting_error';
      block(reason, bytes);
      return budget.stop(reason);
    }
    const call: Call = { ...sizes, status: null, elapsedMs: 0, usage: null, estimatedPeakCny: null };
    calls.push(call);
    try { options.onAttempt?.(); }
    catch (error) { block('accounting_error', bytes); throw error; }
    const started = Date.now();
    try {
      try {
        observer?.forwarded?.(body, budget.mode === 'real_model' ? 'guarded' : 'replay',
          body === init.body ? 'unchanged' : 'workspace_normalized');
      }
      catch { /* a diagnostic failure must not change the budget guard */ }
      const response = await transport(url, {
        method: 'POST', body, redirect: 'error',
        signal: AbortSignal.any([init.signal ?? new AbortController().signal, AbortSignal.timeout(budget.profile.timeoutMs)]),
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'text/event-stream' },
      });
      call.status = response.status;
      if (!response.ok) budget.stopped = 'http_' + response.status;
      return response;
    } catch (error) {
      // Let the adapter classify the transport error without exporting its text.
      budget.stopped ??= 'network_error';
      throw error;
    } finally {
      call.elapsedMs = Date.now() - started;
    }
  };
  return {
    id: 'deepseek-chat-completions',
    async *stream(request, opts) {
      const provider = createDeepSeekProvider({
        legacyErrorBrand: isNativeError,
        apiKey: 'verification-transport', baseURL: origin, reasoningEffort: 'low', maxRetries: 0,
        maxOutputTokens: budget.profile.outputTokens, timeoutMs: budget.profile.timeoutMs, fetch: transportFor(opts.observer),
      });
      const prior = calls.length;
      const start = Date.now();
      let lastReportedUsage: TokenUsage | null = null;
      const seen = { content: false, reasoning: false, tool: false };
      try {
        for await (const event of provider.stream(request, opts)) {
          if (event.type === 'usage' || event.type === 'turn') {
            if (lastReportedUsage && !isDeepStrictEqual(lastReportedUsage, event.usage)) {
              budget.stopped ??= 'conflicting_usage';
              // The second report is evidence, never a second charge or a valid turn.
              if (event.type === 'usage') yield event;
              budget.stop('conflicting_usage');
            }
            if (event.type === 'usage') lastReportedUsage = event.usage;
          }
          if (event.type === 'content') seen.content = true;
          if (event.type === 'reasoning') seen.reasoning = true;
          if (event.type === 'tool_call_delta') seen.tool = true;
          if (event.type === 'turn') {
            const call = calls[prior];
            if (!call || calls.length !== prior + 1) return budget.stop('unexpected_attempt_count');
            call.elapsedMs = Date.now() - start;
            call.finishReason = event.message.finishReason;
            call.outputEmpty = !event.message.content.trim();
            budget.charge(call, event.usage);
          }
          yield event;
        }
      } catch (error) {
        const call = calls[prior];
        if (call && !call.finishReason) {
          // Usage can arrive before a malformed terminal event. It is diagnostic only.
          call.elapsedMs = Date.now() - start;
          call.streamFailure = { code: error instanceof ProviderError ? error.code : 'unclassified',
            ...seen, lastReportedUsage };
        }
        budget.stopped ??= 'provider_or_protocol_error';
        throw error;
      }
    },
  };
}
