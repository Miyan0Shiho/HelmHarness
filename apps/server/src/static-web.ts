import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { FrontendTransport } from './http.ts';
import { AUTH_COOKIE_NAME } from './request-policy.ts';

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
};

/**
 * Serves a built standalone Vite SPA from distDir with realpath symlink containment,
 * async streaming, ETag caching, strict security headers, and HttpOnly auth cookie bootstrap.
 */
export function createStaticWebFrontend(options: {
  readonly distDir: string;
  readonly authToken?: string;
}): FrontendTransport {
  const root = resolve(options.distDir);
  const realRoot = () => (existsSync(root) ? realpathSync(root) : root);

  function safeResolve(urlPathname: string): string | null {
    let decoded: string;
    try { decoded = decodeURIComponent(urlPathname); }
    catch { return null; }
    if (decoded.includes('\0')) return null;
    const cleaned = normalize(decoded).replace(/^(\.\.[/\\])+/, '');
    const relativePath = cleaned.replace(/^[/\\]+/, '');
    const candidate = resolve(root, relativePath);
    if (candidate !== root && !candidate.startsWith(root + sep)) return null;
    if (!existsSync(candidate)) return null;
    try {
      const resolvedReal = realpathSync(candidate);
      const baseReal = realRoot();
      if (resolvedReal !== baseReal && !resolvedReal.startsWith(baseReal + sep)) return null;
      return resolvedReal;
    } catch {
      return null;
    }
  }

  return {
    async handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
      const method = request.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        response.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
        response.end('Method not allowed.');
        return;
      }
      const rawUrl = request.url ?? '/';
      const pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
      if (pathname.startsWith('/api/')) {
        response.writeHead(404, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
        response.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'API route not found.' } }));
        return;
      }
      const candidate = safeResolve(pathname === '/' ? '/index.html' : pathname);
      let filePath: string | null = null;
      if (candidate !== null) {
        try {
          if (statSync(candidate).isFile()) filePath = candidate;
        } catch { /* fall through */ }
      }
      if (filePath === null && !extname(pathname)) {
        const indexHtml = safeResolve('/index.html');
        if (indexHtml !== null) filePath = indexHtml;
      }
      if (filePath === null) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
        response.end('Frontend build not found. Run `pnpm build` first.');
        return;
      }
      const stat = statSync(filePath);
      const ext = extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      const isHashedAsset = pathname.startsWith('/assets/');
      const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;

      const headers: Record<string, string> = {
        ...SECURITY_HEADERS,
        'content-type': contentType,
        'etag': etag,
        'cache-control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-store',
      };
      if (ext === '.html' && options.authToken) {
        headers['set-cookie'] = `${AUTH_COOKIE_NAME}=${encodeURIComponent(options.authToken)}; HttpOnly; SameSite=Strict; Path=/`;
      }

      if (ext !== '.html' && request.headers['if-none-match'] === etag) {
        response.writeHead(304, headers);
        response.end();
        return;
      }

      headers['content-length'] = String(stat.size);
      response.writeHead(200, headers);
      if (method === 'HEAD') {
        response.end();
        return;
      }
      await new Promise<void>((resolveStream, rejectStream) => {
        const stream = createReadStream(filePath);
        stream.on('error', rejectStream);
        response.on('close', resolveStream);
        response.on('finish', resolveStream);
        stream.pipe(response);
      });
    },
    attach(_server: Server): () => void {
      return () => {};
    },
    async close(): Promise<void> {
      // Static file server holds no background resources.
    },
  };
}
