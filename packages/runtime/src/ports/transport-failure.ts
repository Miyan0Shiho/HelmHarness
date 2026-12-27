/** Hosts running without the native Error.isError intrinsic may supply
 * their equivalent built-in brand check. Never infer it from the prototype. */
export type ErrorBrand = (value: unknown) => value is Error;
const errorBrand = (Error as ErrorConstructor & { isError?: ErrorBrand }).isError;

const kinds = ['dns', 'reset', 'refused', 'timeout', 'tls', 'cancelled', 'unknown'] as const;
export type TransportFailureKind = typeof kinds[number];

/** Providers may be untyped. Only emit a literal from this second allowlist. */
export function checkedFailureKind(value: unknown): TransportFailureKind {
  return kinds.find(kind => kind === value) ?? 'unknown';
}

function fromCode(code: unknown): TransportFailureKind | undefined {
  // Exact system codes only. EPIPE and UND_ERR_SOCKET, for instance, do not
  // establish that a connection reset occurred.
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
    case 'EAI_FAIL':
    case 'EAI_NONAME':
    case 'EAI_NODATA':
      return 'dns';
    case 'ECONNRESET':
      return 'reset';
    case 'ECONNREFUSED':
      return 'refused';
    case 'ETIMEDOUT':
    case 'ESOCKETTIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'UND_ERR_HEADERS_TIMEOUT':
    case 'UND_ERR_BODY_TIMEOUT':
    case 'ERR_TLS_HANDSHAKE_TIMEOUT':
      return 'timeout';
    case 'CERT_HAS_EXPIRED':
    case 'CERT_NOT_YET_VALID':
    case 'CERT_REVOKED':
    case 'CERT_UNTRUSTED':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'UNABLE_TO_GET_ISSUER_CERT':
    case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
    case 'ERR_SSL_WRONG_VERSION_NUMBER':
    case 'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE':
    case 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION':
      return 'tls';
    case 'ABORT_ERR':
    case 'ECANCELED':
    case 'UND_ERR_ABORTED':
      return 'cancelled';
    default:
      return undefined;
  }
}

function dataField(error: Error, name: 'code' | 'cause'): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(error, name);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

/** Inspect at most the thrown Error and three Error causes. No coercion,
 * inherited properties, accessors, message parsing or exception retention. */
export function classifyTransportFailure(
  error: unknown, callerAborted: boolean, legacyBrand?: ErrorBrand,
): TransportFailureKind {
  if (callerAborted === true) return 'cancelled';
  try {
    const isNativeError = errorBrand ?? legacyBrand;
    if (typeof isNativeError !== 'function') return 'unknown';
    const seen = new Set<Error>();
    let current = error;
    for (let depth = 0; depth < 4 && isNativeError(current) && !seen.has(current); depth++) {
      seen.add(current);
      const kind = fromCode(dataField(current, 'code'));
      if (kind !== undefined) return kind;
      current = dataField(current, 'cause');
    }
  } catch { /* A diagnostic observation must not replace the original failure. */ }
  return 'unknown';
}
