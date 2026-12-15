import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
export const AUTH_COOKIE_NAME = 'hh_auth';

function safeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

/** Extract caller-provided auth token from Cookie, Authorization header, custom header, or query string. */
export function extractRequestAuthToken(request: Pick<IncomingMessage, 'headers' | 'url'>): string | null {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token.length > 0) return token;
  }
  const customHeader = request.headers['x-helmharness-token'];
  if (typeof customHeader === 'string' && customHeader.trim().length > 0) {
    return customHeader.trim();
  }
  const cookieToken = parseCookie(request.headers.cookie, AUTH_COOKIE_NAME);
  if (cookieToken && cookieToken.length > 0) return cookieToken;
  if (request.url) {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const queryToken = url.searchParams.get('token');
      if (queryToken && queryToken.length > 0) return queryToken;
    } catch { /* ignore malformed url */ }
  }
  return null;
}

export function verifyRequestAuthToken(
  request: Pick<IncomingMessage, 'headers' | 'url'>,
  expectedToken: string,
): boolean {
  const provided = extractRequestAuthToken(request);
  return provided !== null && safeEquals(provided, expectedToken);
}

/** Browser RPC and SSE endpoints share the same local-origin boundary. */
export function createLocalRequestPolicy({ allowedOrigins = [] }: {
  allowedOrigins?: readonly string[];
} = {}) {
  const permitted = new Set(allowedOrigins.map(value => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value) {
      throw new Error('Allowed browser origins must be complete HTTP(S) origins.');
    }
    return url.origin;
  }));
  return (request: Pick<IncomingMessage, 'headers'>): boolean => {
    const host = request.headers.host;
    if (host === undefined) return false;
    let address: URL;
    try { address = new URL(`http://${host}`); } catch { return false; }
    if (!LOOPBACK_HOSTS.has(address.hostname) || address.username || address.password
        || address.pathname !== '/' || address.search || address.hash) return false;
    const origin = request.headers.origin;
    if (origin === undefined) return true;
    return origin === address.origin || permitted.has(origin);
  };
}
