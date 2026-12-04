export type WebFailureKind =
  | 'unavailable'
  | 'credentials_mismatch'
  | 'cancelled'
  | 'timeout'
  | 'network'
  | 'redirect'
  | 'http_status'
  | 'response_too_large'
  | 'invalid_response';

/** A classified web failure. Messages never contain the API key or request headers. */
export class WebToolError extends Error {
  readonly kind: WebFailureKind;
  readonly status: number | null;
  readonly retryable: boolean;

  constructor(
    kind: WebFailureKind,
    message: string,
    options: { readonly status?: number; readonly retryable?: boolean; readonly cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'WebToolError';
    this.kind = kind;
    this.status = options.status ?? null;
    this.retryable = options.retryable ?? false;
  }
}
