import { describe, expect, it, vi } from 'vitest';
import { checkedFailureKind, classifyTransportFailure } from '../src/ports/transport-failure.js';

const coded = (code: unknown) => Object.assign(new Error('PRIVATE-MESSAGE'), { code });
const wrap = (cause: unknown) => new TypeError('PRIVATE-FETCH-ERROR', { cause });

describe('transport failure evidence', () => {
  it('matches only explicit Node codes on the error or a bounded chain of causes', () => {
    for (const [kind, codes] of Object.entries({
      dns: ['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EAI_NODATA', 'EAI_FAIL'],
      reset: ['ECONNRESET'],
      refused: ['ECONNREFUSED'],
      timeout: ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
        'UND_ERR_BODY_TIMEOUT', 'ERR_TLS_HANDSHAKE_TIMEOUT'],
      tls: ['ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
        'ERR_SSL_WRONG_VERSION_NUMBER'],
      cancelled: ['ABORT_ERR', 'ECANCELED', 'UND_ERR_ABORTED'],
    })) {
      for (const code of codes) {
        const error = coded(code);
        expect(classifyTransportFailure(error, false)).toBe(kind);
        expect(classifyTransportFailure(wrap(wrap(wrap(error))), false)).toBe(kind);
        expect(classifyTransportFailure(wrap(wrap(wrap(wrap(error)))), false)).toBe('unknown');
        expect(checkedFailureKind(code)).toBe('unknown');
      }
      expect(checkedFailureKind(kind)).toBe(kind);
      expect(classifyTransportFailure(coded(kind), false)).toBe('unknown');
    }
    const nested = Object.assign(wrap(coded('ECONNREFUSED')), { code: 'ECONNRESET' });
    expect(classifyTransportFailure(nested, false)).toBe('reset');
    expect(classifyTransportFailure(nested, true)).toBe('cancelled');
    expect(classifyTransportFailure(coded('UND_ERR_SOCKET'), false)).toBe('unknown');
  });

  it('ignores accessors, forged errors, sensitive strings, cycles and coercions', () => {
    const read = vi.fn(() => { throw new Error('PRIVATE-ACCESS'); });
    const hostile = { toString: read, [Symbol.toPrimitive]: read };
    const error = new Error();
    for (const name of ['stack', 'name', 'message', 'url', 'headers', 'path', 'code', 'cause']) {
      Object.defineProperty(error, name, { get: read });
    }
    const cycle = wrap(null);
    cycle.cause = wrap(cycle);
    const inherited = Object.setPrototypeOf(new Error(), { code: 'ECONNRESET' });
    const revoked = Proxy.revocable(coded('ECONNRESET'), { get: read, getOwnPropertyDescriptor: read });
    revoked.revoke();
    for (const value of [
      undefined, null, 1, 'ENOTFOUND', new Error('ECONNRESET'), { code: 'ENOTFOUND' }, wrap({ code: 'ENOTFOUND' }),
      inherited, hostile, error, cycle, revoked.proxy, coded('ECONNRESET '), coded('ERR_TLS_PRIVATE'),
      coded('econnreset'), coded('EPIPE'), coded(hostile), coded(['ECONNRESET']), coded(1), coded(null),
    ]) {
      expect(classifyTransportFailure(value, false)).toBe('unknown');
      expect(checkedFailureKind(value)).toBe('unknown');
    }
    expect(read).not.toHaveBeenCalled();
  });
});
