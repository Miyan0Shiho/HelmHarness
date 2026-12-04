/**
 * Typed configuration for the web search/fetch tools.
 *
 * The endpoint is the DeepSeek application API root (or another service that
 * implements the same two request/response protocols). Credentials are passed
 * as an explicit snapshot; this module never reads process.env or a project
 * .env file.
 */

export const DEFAULT_WEB_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_WEB_TIMEOUT_MS = 60_000;
export const DEFAULT_WEB_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_WEB_MAX_OUTPUT_CHARS = 120_000;
/** Five requests per second, matching the documented Search/Fetch QPS boundary. */
export const DEFAULT_WEB_MIN_REQUEST_INTERVAL_MS = 200;

/** A credential value together with the exact origin it is allowed to reach. */
export interface WebCredentialsSnapshot {
  readonly apiKey: string;
  readonly origin: string;
}

/**
 * Read the current credential snapshot. The provider is re-evaluated for every
 * request so a settings change (or a cleared key) takes effect without rebuilding
 * the tool registry. Returning null/undefined makes web tools unavailable.
 */
export type WebCredentialsProvider = () => WebCredentialsSnapshot | null | undefined;

export interface CreateWebToolsOptions {
  /** Snapshot provider. No fallback to process.env, .env files or ambient keys. */
  readonly credentials: WebCredentialsProvider;
  /** API root. Defaults to the official DeepSeek endpoint. */
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxOutputChars?: number;
  readonly minRequestIntervalMs?: number;
  /** Injectable clock for deterministic retrieved-at timestamps. */
  readonly now?: () => Date;
}

export interface ResolvedWebToolsConfig {
  readonly baseUrl: string;
  readonly origin: string;
  readonly credentials: WebCredentialsProvider;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly maxOutputChars: number;
  readonly minRequestIntervalMs: number;
  readonly now: () => Date;
}

function normalizeBaseUrl(value: string): { baseUrl: string; origin: string } {
  if (value.length > 8192) {
    throw new TypeError('baseUrl must be at most 8192 characters.');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError('baseUrl must be a valid HTTP(S) URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.hostname === '') {
    throw new TypeError('baseUrl must be a valid HTTP(S) URL with a host.');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new TypeError('baseUrl must not contain credentials, a query, or a fragment.');
  }
  const path = url.pathname.replace(/\/+$/, '');
  const baseUrl = url.origin + path;
  return { baseUrl, origin: url.origin };
}

function integerOption(
  name: string,
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new TypeError(name + ' must be an integer between ' + minimum + ' and ' + maximum + '.');
  }
  return resolved;
}

export function resolveWebToolsConfig(options: CreateWebToolsOptions): ResolvedWebToolsConfig {
  if (typeof options.credentials !== 'function') {
    throw new TypeError('credentials must be a function returning WebCredentialsSnapshot or null.');
  }
  const { baseUrl, origin } = normalizeBaseUrl(options.baseUrl ?? DEFAULT_WEB_BASE_URL);
  return {
    baseUrl,
    origin,
    credentials: options.credentials,
    timeoutMs: integerOption('timeoutMs', options.timeoutMs, DEFAULT_WEB_TIMEOUT_MS, 100, 120_000),
    maxResponseBytes: integerOption(
      'maxResponseBytes', options.maxResponseBytes, DEFAULT_WEB_MAX_RESPONSE_BYTES, 1024, 50 * 1024 * 1024,
    ),
    maxOutputChars: integerOption(
      'maxOutputChars', options.maxOutputChars, DEFAULT_WEB_MAX_OUTPUT_CHARS, 1024, 1_000_000,
    ),
    minRequestIntervalMs: integerOption(
      'minRequestIntervalMs', options.minRequestIntervalMs, DEFAULT_WEB_MIN_REQUEST_INTERVAL_MS, 0, 10_000,
    ),
    now: options.now ?? (() => new Date()),
  };
}
