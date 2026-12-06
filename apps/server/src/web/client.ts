import { request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { z } from 'zod';
import type { ResolvedWebToolsConfig, WebCredentialsSnapshot } from './config.ts';
import { WebToolError } from './errors.ts';
import type { WebFetchResponse, WebSearchItem, WebSearchResponse } from './types.ts';

export interface WebSearchRequest {
  readonly query: string;
  readonly count: number;
  readonly oriQuestion: string | null;
  readonly needContent: boolean;
}

const MAX_ERROR_BODY_BYTES = 64 * 1024;

const RawSearchItem = z.object({
  title: z.string(),
  url: z.string(),
  snippet: z.string().default(''),
  summary: z.string().default(''),
  content: z.string().default(''),
  rerank_score: z.number().default(0),
  site_name: z.string().nullable().default(null),
  site_icon: z.string().nullable().default(null),
  date: z.string().nullable().default(null),
  authority: z.number().int().default(-1),
});
const RawSearchEnvelope = z.object({ results: z.array(RawSearchItem) });
const RawFetchEnvelope = z.object({ title: z.string().default(''), content: z.string() });

const STATUS_REASONS: Readonly<Record<number, string>> = {
  400: 'invalid request',
  401: 'authentication failed',
  402: 'insufficient balance',
  403: 'request rejected by the security policy',
  404: 'the resource or page was not retrievable',
  408: 'request timed out',
  413: 'request body too large',
  429: 'rate limit exceeded',
  500: 'internal server error',
  504: 'downstream request timed out',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitize(value: string, apiKey: string): string {
  let text = value.split(apiKey).join('[redacted]');
  text = text.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  text = text.replace(/[\r\n\t]+/g, ' ');
  return text.trim().slice(0, 500);
}

function safeErrorMessage(error: unknown, apiKey: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return sanitize(message, apiKey) || 'unknown network error';
}

function extractedApiMessage(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
      return parsed.error.message;
    }
  } catch {
    // A non-JSON error body is not echoed.
  }
  return null;
}

function httpStatusError(status: number, body: string, apiKey: string): WebToolError {
  const reason = STATUS_REASONS[status] ?? 'unexpected API response';
  const detail = extractedApiMessage(body);
  let message = 'Web API returned HTTP ' + String(status) + ' (' + reason + ')';
  if (detail !== null && detail.trim() !== '') {
    const clean = sanitize(detail, apiKey);
    if (clean !== '') message += ': ' + clean;
  }
  message += '. The request was sent once and was not retried.';
  return new WebToolError('http_status', message, {
    status,
    retryable: status === 408 || status === 429 || status >= 500,
  });
}

function responseTooLargeError(limit: number): WebToolError {
  return new WebToolError(
    'response_too_large',
    'Web API response exceeded the ' + String(limit) + '-byte limit; the response was not consumed further.',
  );
}

function formatIssues(error: z.ZodError): string {
  return error.issues.slice(0, 6).map(issue => {
    const path = issue.path.length === 0 ? '/' : issue.path.join('.');
    return path + ': ' + issue.message;
  }).join('; ');
}

function retrievedAt(now: () => Date): string {
  const value = now();
  if (Number.isNaN(value.getTime())) return new Date().toISOString();
  return value.toISOString();
}

/**
 * Minimal client for the Search/Fetch application APIs.
 *
 * Requests go only to the configured base URL. The credential snapshot's origin
 * must match that origin; redirects are never followed; each request is sent
 * once and never retried automatically.
 */
export class WebApiClient {
  readonly #config: ResolvedWebToolsConfig;
  readonly #searchUrl: string;
  readonly #fetchUrl: string;
  #nextRequestAt = 0;

  constructor(config: ResolvedWebToolsConfig) {
    this.#config = config;
    const root = config.baseUrl.endsWith('/') ? config.baseUrl : config.baseUrl + '/';
    const prefix = new URL(root).pathname.endsWith('/v1/') ? '' : 'v1/';
    this.#searchUrl = new URL(prefix + 'tools/search', root).toString();
    this.#fetchUrl = new URL(prefix + 'tools/fetch', root).toString();
  }

  get endpointOrigin(): string {
    return this.#config.origin;
  }

  get searchUrl(): string {
    return this.#searchUrl;
  }

  get fetchUrl(): string {
    return this.#fetchUrl;
  }

  async search(input: WebSearchRequest, signal: AbortSignal): Promise<WebSearchResponse> {
    if (signal.aborted) throw this.#cancelled();
    // Fail fast without queueing when there is no usable credential.
    this.#resolveCredentials();
    await this.#throttle(signal);
    const credentials = this.#resolveCredentials();
    const payload: Record<string, unknown> = {
      query: input.query,
      count: input.count,
      need_content: input.needContent,
    };
    if (input.oriQuestion !== null) payload.ori_question = input.oriQuestion;
    const raw = await this.#postJson(new URL(this.#searchUrl), payload, credentials.apiKey, signal);
    const parsed = RawSearchEnvelope.safeParse(raw);
    if (!parsed.success) {
      throw new WebToolError(
        'invalid_response',
        'Web search response did not match the documented shape: ' + formatIssues(parsed.error),
      );
    }
    const results: WebSearchItem[] = parsed.data.results.map(item => ({
      title: item.title,
      url: item.url,
      snippet: item.snippet,
      summary: item.summary,
      content: item.content,
      rerankScore: item.rerank_score,
      siteName: item.site_name,
      siteIcon: item.site_icon,
      date: item.date,
      authority: item.authority,
    }));
    return {
      kind: 'search',
      query: input.query,
      oriQuestion: input.oriQuestion,
      requestedCount: input.count,
      needContent: input.needContent,
      requestUrl: this.#searchUrl,
      endpointOrigin: this.#config.origin,
      retrievedAt: retrievedAt(this.#config.now),
      results,
      omittedResults: 0,
      truncated: false,
    };
  }

  async fetchPage(url: string, signal: AbortSignal): Promise<WebFetchResponse> {
    if (signal.aborted) throw this.#cancelled();
    this.#resolveCredentials();
    await this.#throttle(signal);
    const credentials = this.#resolveCredentials();
    const raw = await this.#postJson(new URL(this.#fetchUrl), { url }, credentials.apiKey, signal);
    const parsed = RawFetchEnvelope.safeParse(raw);
    if (!parsed.success) {
      throw new WebToolError(
        'invalid_response',
        'Web fetch response did not match the documented shape: ' + formatIssues(parsed.error),
      );
    }
    return {
      kind: 'fetch',
      targetUrl: url,
      requestUrl: this.#fetchUrl,
      endpointOrigin: this.#config.origin,
      retrievedAt: retrievedAt(this.#config.now),
      title: parsed.data.title,
      content: parsed.data.content,
      truncated: false,
    };
  }

  #cancelled(): WebToolError {
    return new WebToolError('cancelled', 'Web request was cancelled before completion.');
  }

  #resolveCredentials(): { readonly apiKey: string; readonly origin: string } {
    const snapshot: WebCredentialsSnapshot | null | undefined = this.#config.credentials();
    if (snapshot === null || snapshot === undefined) {
      throw new WebToolError(
        'unavailable',
        'Web tools are unavailable: no web API key is configured for ' + this.#config.origin
          + '. Configure a web credential; this tool does not read .env files.',
      );
    }
    const apiKey = snapshot.apiKey;
    if (typeof apiKey !== 'string' || apiKey.length === 0 || /[^\x21-\x7E]/.test(apiKey)) {
      throw new WebToolError(
        'unavailable',
        'Web tools are unavailable: the web credential snapshot is empty or malformed.',
      );
    }
    let credentialOrigin: string;
    try {
      const parsed = new URL(snapshot.origin);
      if (parsed.origin !== snapshot.origin) throw new Error('origin is not normalized');
      credentialOrigin = parsed.origin;
    } catch {
      throw new WebToolError(
        'unavailable',
        'Web tools are unavailable: the credential origin is not a valid HTTP(S) origin.',
      );
    }
    if (credentialOrigin !== this.#config.origin) {
      throw new WebToolError(
        'credentials_mismatch',
        'Web request was not sent: the credential is bound to ' + credentialOrigin
          + ', but the configured endpoint is ' + this.#config.origin
          + '. Credentials are never sent to another origin.',
      );
    }
    return { apiKey, origin: credentialOrigin };
  }

  async #throttle(signal: AbortSignal): Promise<void> {
    const interval = this.#config.minRequestIntervalMs;
    if (interval === 0) return;
    const now = Date.now();
    const slot = Math.max(now, this.#nextRequestAt);
    this.#nextRequestAt = slot + interval;
    if (slot <= now) return;
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(this.#cancelled());
        return;
      }
      let timer: NodeJS.Timeout | null = null;
      const onAbort = () => {
        if (timer !== null) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(this.#cancelled());
      };
      timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, slot - now);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  async #postJson(
    url: URL,
    payload: Record<string, unknown>,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    const body = JSON.stringify(payload);
    const headers = {
      Authorization: 'Bearer ' + apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Content-Length': String(Buffer.byteLength(body, 'utf8')),
      'Accept-Encoding': 'identity',
      'User-Agent': 'HelmHarness-web-tools/0.2',
    };
    return await new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let request: ClientRequest | null = null;
      let timer: NodeJS.Timeout | null = null;
      let aborted = false;
      let timedOut = false;
      const clear = () => {
        if (timer !== null) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const fail = (error: WebToolError) => {
        if (settled) return;
        settled = true;
        clear();
        reject(error);
      };
      const succeed = (value: unknown) => {
        if (settled) return;
        settled = true;
        clear();
        resolve(value);
      };
      const onAbort = () => {
        if (settled) return;
        aborted = true;
        fail(this.#cancelled());
        request?.destroy();
      };

      if (signal.aborted) {
        fail(this.#cancelled());
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      try {
        request = send(url, { method: 'POST', headers }, (response: IncomingMessage) => {
          const status = response.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            response.resume();
            fail(new WebToolError(
              'redirect',
              'Web API endpoint returned HTTP ' + String(status)
                + ' with a redirect. Redirects are not followed and the request was not retried.',
              { status },
            ));
            return;
          }
          const success = status === 200;
          const limit = success ? this.#config.maxResponseBytes : MAX_ERROR_BODY_BYTES;
          const chunks: Buffer[] = [];
          let bytes = 0;
          let errorBodyTruncated = false;
          const declared = response.headers['content-length'];
          if (declared !== undefined) {
            const length = Number(declared);
            if (Number.isFinite(length) && length > limit) {
              if (success) {
                fail(responseTooLargeError(limit));
                response.destroy();
                request?.destroy();
              } else {
                response.resume();
                fail(httpStatusError(status, '', apiKey));
              }
              return;
            }
          }
          response.on('data', (chunk: Buffer) => {
            if (settled) return;
            bytes += chunk.length;
            if (bytes > limit) {
              if (success) {
                fail(responseTooLargeError(limit));
                response.destroy();
                request?.destroy();
              } else {
                errorBodyTruncated = true;
              }
              return;
            }
            chunks.push(chunk);
          });
          response.on('aborted', () => {
            fail(new WebToolError('network', 'Web API response closed before it completed.'));
          });
          response.on('error', (error: Error) => {
            fail(new WebToolError('network', 'Web API response failed: ' + safeErrorMessage(error, apiKey)));
          });
          response.on('end', () => {
            if (settled) return;
            if (!success) {
              const bodyText = errorBodyTruncated ? '' : Buffer.concat(chunks).toString('utf8');
              fail(httpStatusError(status, bodyText, apiKey));
              return;
            }
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch {
              fail(new WebToolError('invalid_response', 'Web API returned a response that is not valid JSON.'));
              return;
            }
            succeed(parsed);
          });
        });
      } catch (error) {
        fail(new WebToolError('network', 'Web request could not be started: ' + safeErrorMessage(error, apiKey)));
        return;
      }
      request.on('error', (error: Error) => {
        if (settled) return;
        if (aborted || timedOut) return;
        fail(new WebToolError('network', 'Web request failed: ' + safeErrorMessage(error, apiKey)));
      });
      try {
        request.end(body);
      } catch (error) {
        fail(new WebToolError('network', 'Web request could not be sent: ' + safeErrorMessage(error, apiKey)));
        return;
      }
      timer = setTimeout(() => {
        timedOut = true;
        fail(new WebToolError(
          'timeout',
          'Web request timed out after ' + String(this.#config.timeoutMs) + ' ms.',
        ));
        request?.destroy();
      }, this.#config.timeoutMs);
      if (settled) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal.aborted) onAbort();
    });
  }
}
