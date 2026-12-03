import type { IncomingMessage } from 'node:http';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Browser RPC and WebSocket upgrades share the same local-origin boundary. */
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
