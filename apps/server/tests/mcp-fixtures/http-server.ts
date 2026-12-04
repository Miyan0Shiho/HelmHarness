import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

export interface HttpFixtureRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly origin: string | null;
}

export interface HttpMcpFixture {
  readonly url: string;
  readonly port: number;
  readonly requests: HttpFixtureRequest[];
  close(): Promise<void>;
}

function createMcpServer(): Server {
  const server = new Server(
    { name: 'fixture-http', version: '1.0.0' },
    { capabilities: { tools: {}, resources: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'echo',
        description: 'Echo text over HTTP.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
      },
      {
        name: 'fail',
        description: 'Return an MCP error.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    if (request.params.name === 'fail') throw new Error('http fixture failure');
    return { content: [{ type: 'text', text: 'http echo: ' + String(request.params.arguments?.text ?? '') }] };
  });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [{ uri: 'httpfixture://value', name: 'value', mimeType: 'text/plain' }],
  }));
  server.setRequestHandler(ReadResourceRequestSchema, async request => ({
    contents: [{ uri: request.params.uri, text: 'http resource value', mimeType: 'text/plain' }],
  }));
  return server;
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? undefined : JSON.parse(text);
}

function methodNotAllowed(response: ServerResponse): void {
  response.writeHead(405, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }));
}

/**
 * A real loopback MCP server used only by tests. It records request headers so
 * the origin-bound credential behavior can be observed without a network.
 */
export async function startHttpMcpFixture(options: { port?: number; redirectTo?: string } = {}): Promise<HttpMcpFixture> {
  const requests: HttpFixtureRequest[] = [];
  const transports = new Set<StreamableHTTPServerTransport>();
  const http = createHttpServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      requests.push({
        method: request.method ?? 'GET',
        path,
        authorization: typeof request.headers.authorization === 'string' ? request.headers.authorization : null,
        origin: typeof request.headers.origin === 'string' ? request.headers.origin : null,
      });
      if (path === '/redirect' && options.redirectTo !== undefined) {
        response.writeHead(302, { location: options.redirectTo });
        response.end();
        return;
      }
      if (path === '/same-origin-redirect') {
        response.writeHead(307, { location: '/mcp' });
        response.end();
        return;
      }
      if (path !== '/mcp') {
        response.writeHead(404);
        response.end();
        return;
      }
      if (request.method === 'GET' || request.method === 'DELETE') {
        methodNotAllowed(response);
        return;
      }
      if (request.method !== 'POST') {
        methodNotAllowed(response);
        return;
      }
      let body: unknown;
      try {
        body = await readBody(request);
      } catch {
        response.writeHead(400);
        response.end();
        return;
      }
      const server = createMcpServer();
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      transports.add(transport);
      response.on('close', () => {
        transports.delete(transport);
        void server.close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(request, response, body);
      } catch (error) {
        if (!response.headersSent) {
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: String(error) }, id: null }));
        } else {
          response.end();
        }
      }
    })().catch(() => {
      if (!response.headersSent) {
        response.writeHead(500);
        response.end();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port ?? 0, '127.0.0.1', () => resolve());
  });
  const address = http.address() as AddressInfo;
  const port = address.port;
  return {
    url: 'http://127.0.0.1:' + String(port) + '/mcp',
    port,
    requests,
    async close() {
      for (const transport of transports) await transport.close().catch(() => undefined);
      transports.clear();
      http.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        http.close(error => (error === undefined ? resolve() : reject(error)));
      });
    },
  };
}