import { existsSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { FrontendTransport } from './http.ts';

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

/**
 * Serves a built standalone Vite SPA from distDir with strict path containment
 * and SPA index.html fallback. Zero DSH or WebSocket mux dependencies.
 */
export function createStaticWebFrontend(options: { readonly distDir: string }): FrontendTransport {
  const root = resolve(options.distDir);

  function safeResolve(urlPathname: string): string | null {
    let decoded: string;
    try { decoded = decodeURIComponent(urlPathname); }
    catch { return null; }
    if (decoded.includes('\0')) return null;
    const cleaned = normalize(decoded).replace(/^(\.\.[/\\])+/, '');
    const relativePath = cleaned.replace(/^[/\\]+/, '');
    const candidate = resolve(root, relativePath);
    if (candidate !== root && !candidate.startsWith(root + sep)) return null;
    return candidate;
  }

  return {
    async handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
      const method = request.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        response.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('Method not allowed.');
        return;
      }
      const rawUrl = request.url ?? '/';
      const pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
      if (pathname.startsWith('/api/')) {
        response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'API route not found.' } }));
        return;
      }
      const candidate = safeResolve(pathname === '/' ? '/index.html' : pathname);
      let filePath: string | null = null;
      if (candidate !== null && existsSync(candidate)) {
        try {
          if (statSync(candidate).isFile()) filePath = candidate;
        } catch { /* fall through */ }
      }
      if (filePath === null && !extname(pathname)) {
        const indexHtml = join(root, 'index.html');
        if (existsSync(indexHtml)) filePath = indexHtml;
      }
      if (filePath === null) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('Not found.');
        return;
      }
      const ext = extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      const isHashedAsset = pathname.startsWith('/assets/');
      const body = readFileSync(filePath);
      response.writeHead(200, {
        'content-type': contentType,
        'content-length': String(body.length),
        'cache-control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-store',
      });
      response.end(method === 'HEAD' ? undefined : body);
    },
    attach(_server: Server): () => void {
      return () => {};
    },
    async close(): Promise<void> {
      // Static file server holds no background resources.
    },
  };
}
