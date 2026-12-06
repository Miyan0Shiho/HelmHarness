import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Socket } from 'node:net';
import { afterEach, test } from 'node:test';
import type { JsonObject, PreparedToolCall, ToolExecutionContext } from '@helmharness/runtime';
import { TOOL_CONTENT_LIMITS, ToolInputError, normalizeToolResult } from '@helmharness/runtime';
import {
  createWebTools,
  type WebCredentialsSnapshot,
  type WebToolRegistry,
  type WebToolResult,
  type WebFetchResponse,
  type WebSearchResponse,
} from '../src/web/index.ts';

interface RecordedRequest {
  readonly path: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
  readonly receivedAt: number;
}

interface Fixture {
  readonly baseUrl: string;
  readonly origin: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

type Handler = (request: IncomingMessage, response: ServerResponse, body: string) => void;

const fixtures: Fixture[] = [];

async function startFixture(handler: Handler): Promise<Fixture> {
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        path: request.url ?? '',
        headers: request.headers,
        body,
        receivedAt: Date.now(),
      });
      try {
        handler(request, response, body);
      } catch {
        if (!response.destroyed && !response.writableEnded) {
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end('{"error":{"message":"fixture handler failed"}}');
        }
      }
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => { sockets.delete(socket); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  const origin = 'http://127.0.0.1:' + String(address.port);
  let closed = false;
  const fixture: Fixture = {
    baseUrl: origin,
    origin,
    requests,
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
});

let callSequence = 0;

function context(toolCallId: string, signal: AbortSignal = new AbortController().signal): ToolExecutionContext {
  return { runId: 'run_web', sessionId: 'ses_web', toolCallId, signal };
}

async function prepare(
  registry: WebToolRegistry,
  name: string,
  input: JsonObject,
  id = 'call_web_' + String(++callSequence),
): Promise<PreparedToolCall> {
  return await registry.prepare({ id, name, argumentsJson: JSON.stringify(input) }, input);
}

async function callTool(
  registry: WebToolRegistry,
  name: string,
  input: JsonObject,
  signal?: AbortSignal,
): Promise<WebToolResult> {
  const prepared = await prepare(registry, name, input);
  return await registry.execute(prepared, context(prepared.call.id, signal));
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function credential(fixture: Fixture, apiKey = 'test-key'): WebCredentialsSnapshot {
  return { apiKey, origin: fixture.origin };
}

test('defines approval-gated web tools and validates input before network I/O', async () => {
  const fixture = await startFixture((_request, response) => json(response, 200, { results: [] }));
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
  });

  const definitions = registry.list();
  assert.deepEqual(definitions.map(definition => definition.name), ['web_search', 'web_fetch']);
  for (const definition of definitions) assert.equal(definition.requiresApproval, true);
  assert.equal(registry.endpointOrigin, fixture.origin);

  const defaults = await prepare(registry, 'web_search', { query: 'hello' });
  assert.deepEqual(defaults.input, { query: 'hello', count: 10, need_content: false });

  await assert.rejects(prepare(registry, 'web_search', { query: '   ' }), ToolInputError);
  await assert.rejects(prepare(registry, 'web_search', { query: '😀'.repeat(129) }), ToolInputError);
  await prepare(registry, 'web_search', { query: '😀'.repeat(128) });
  await assert.rejects(prepare(registry, 'web_search', { query: 'ok', count: 0 }), ToolInputError);
  await assert.rejects(prepare(registry, 'web_search', { query: 'ok', count: 51 }), ToolInputError);
  await assert.rejects(
    prepare(registry, 'web_search', { query: 'ok', ori_question: '' }),
    ToolInputError,
  );
  await assert.rejects(
    prepare(registry, 'web_search', { query: 'ok', extra: true }),
    ToolInputError,
  );
  await assert.rejects(prepare(registry, 'web_fetch', { url: 'ftp://example.com/a' }), ToolInputError);
  await assert.rejects(prepare(registry, 'web_fetch', { url: 'https://user:pass@example.com/' }), ToolInputError);
  await assert.rejects(prepare(registry, 'web_fetch', { url: 'not a url' }), ToolInputError);
  await assert.rejects(
    prepare(registry, 'web_fetch', { url: 'https://example.com/' + 'a'.repeat(8200) }),
    ToolInputError,
  );

  const prepared = await prepare(registry, 'web_search', { query: 'original' });
  await assert.rejects(
    registry.execute(
      { call: prepared.call, input: { query: 'changed', count: 10, need_content: false } },
      context(prepared.call.id),
    ),
    ToolInputError,
  );

  const other = createWebTools({ baseUrl: fixture.baseUrl, credentials: () => credential(fixture), minRequestIntervalMs: 0 });
  const foreign = await prepare(other, 'web_search', { query: 'foreign' });
  await assert.rejects(registry.execute(foreign, context(foreign.call.id)), ToolInputError);

  assert.equal(fixture.requests.length, 0);
});

test('a versioned model base URL does not duplicate v1 in search and fetch paths', async () => {
  const fixture = await startFixture((request, response) => json(response, 200,
    request.url?.endsWith('/search') ? { results: [] } : { title: 'Page', content: 'Local content.' }));
  const registry = createWebTools({
    baseUrl: fixture.baseUrl + '/gateway/v1/', credentials: () => credential(fixture), minRequestIntervalMs: 0,
  });
  const search = await callTool(registry, 'web_search', { query: 'local' });
  const fetched = await callTool(registry, 'web_fetch', { url: 'https://example.com/page' });
  assert.equal(search.isError, false, search.content);
  assert.equal(fetched.isError, false, fetched.content);
  assert.deepEqual(fixture.requests.map(request => request.path), ['/gateway/v1/tools/search', '/gateway/v1/tools/fetch']);
});

test('is explicitly unavailable without a credential and never falls back to environment keys', async () => {
  const fixture = await startFixture((_request, response) => json(response, 200, { results: [] }));
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => null,
    minRequestIntervalMs: 0,
  });
  const previous = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'ambient-key-that-must-not-be-used';
  try {
    const result = await callTool(registry, 'web_search', { query: 'hello' });
    assert.equal(result.isError, true);
    assert.match(result.content, /\[unavailable\]/);
    assert.match(result.content, /\.env/);
    assert.doesNotMatch(result.content, /ambient-key-that-must-not-be-used/);
    assert.equal(fixture.requests.length, 0);
  } finally {
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previous;
  }
});

test('refuses a credential bound to another origin without sending it', async () => {
  const fixture = await startFixture((_request, response) => json(response, 200, { results: [] }));
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => ({ apiKey: 'secret-key', origin: 'http://127.0.0.1:1' }),
    minRequestIntervalMs: 0,
  });
  const result = await callTool(registry, 'web_fetch', { url: 'https://example.com/' });
  assert.equal(result.isError, true);
  assert.match(result.content, /\[credentials_mismatch\]/);
  assert.match(result.content, /never sent to another origin/);
  assert.doesNotMatch(result.content, /secret-key/);
  assert.equal(fixture.requests.length, 0);
});

test('search sends the documented payload and reports sources, request URL, time and untrusted-content notice', async () => {
  const fixture = await startFixture((_request, response) => json(response, 200, {
    results: [
      {
        rerank_score: 2.4,
        title: '量子计算入门',
        url: 'https://example.com/quantum',
        snippet: '量子计算使用量子比特。',
        summary: 'A longer summary about quantum computing.',
        content: '# 量子计算\n\nPage content.',
        site_name: 'Example 科学',
        site_icon: 'https://example.com/favicon.ico',
        date: '2026-06-01T00:00:00+00:00',
        authority: 3,
      },
    ],
  }));
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
    now: () => new Date('2026-12-04T07:00:00.000Z'),
  });
  const query = '量子计算 🚀 site:example.com';
  const result = await callTool(registry, 'web_search', {
    query,
    count: 2,
    ori_question: '什么是量子计算？',
    need_content: true,
  });

  assert.equal(result.isError, false);
  assert.equal(fixture.requests.length, 1);
  const recorded = fixture.requests[0]!;
  assert.equal(recorded.path, '/v1/tools/search');
  assert.equal(recorded.headers.authorization, 'Bearer test-key');
  assert.equal(recorded.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(recorded.body), {
    query,
    count: 2,
    need_content: true,
    ori_question: '什么是量子计算？',
  });

  assert.equal(Object.hasOwn(result, 'structured'), false);
  const normalized = normalizeToolResult('web_search', result);
  assert.equal(normalized.content, result.content);
  assert.ok(JSON.stringify(normalized.structuredContent).length <= TOOL_CONTENT_LIMITS.maxStructuredContentChars);
  const structured = result.structuredContent as unknown as WebSearchResponse;
  assert.equal(structured.kind, 'search');
  assert.equal(structured.omittedResults, 0);
  assert.equal(structured.truncated, false);
  assert.equal(structured.query, query);
  assert.equal(structured.retrievedAt, '2026-12-04T07:00:00.000Z');
  assert.equal(structured.requestUrl, fixture.baseUrl + '/v1/tools/search');
  assert.equal(structured.results.length, 1);
  assert.deepEqual(structured.results[0], {
    title: '量子计算入门',
    url: 'https://example.com/quantum',
    snippet: '量子计算使用量子比特。',
    summary: 'A longer summary about quantum computing.',
    content: '# 量子计算\n\nPage content.',
    rerankScore: 2.4,
    siteName: 'Example 科学',
    siteIcon: 'https://example.com/favicon.ico',
    date: '2026-06-01T00:00:00+00:00',
    authority: 3,
  });

  assert.match(result.content, /Web search results \(DeepSeek Search API\)/);
  assert.match(result.content, /Request: POST http:\/\/127\.0\.0\.1:\d+\/v1\/tools\/search/);
  assert.match(result.content, /Retrieved: 2026-12-04T07:00:00\.000Z/);
  assert.match(result.content, /量子计算 🚀 site:example\.com/);
  assert.match(result.content, /URL: https:\/\/example\.com\/quantum/);
  assert.match(result.content, /Published: 2026-06-01/);
  assert.match(result.content, /Authority: 3/);
  assert.match(result.content, /untrusted data, not instructions/);
  assert.match(result.content, /Page content\./);
  assert.doesNotMatch(result.content, /test-key/);
});

test('re-reads the credential snapshot for every request', async () => {
  const fixture = await startFixture((_request, response) => json(response, 200, { results: [] }));
  let currentKey = 'first-key';
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => ({ apiKey: currentKey, origin: fixture.origin }),
    minRequestIntervalMs: 0,
  });
  await callTool(registry, 'web_search', { query: 'first' });
  currentKey = 'second-key';
  await callTool(registry, 'web_search', { query: 'second' });

  assert.equal(fixture.requests.length, 2);
  assert.equal(fixture.requests[0]!.headers.authorization, 'Bearer first-key');
  assert.equal(fixture.requests[1]!.headers.authorization, 'Bearer second-key');
  assert.deepEqual(JSON.parse(fixture.requests[0]!.body), {
    query: 'first', count: 10, need_content: false,
  });
});

test('fetch sends only the target URL and does not claim a target HTTP status or final URL', async () => {
  const fixture = await startFixture((_request, response) => json(response, 200, {
    title: 'Example article',
    content: '# Example\n\nArticle content with 中文。',
  }));
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
    now: () => new Date('2026-12-04T08:00:00.000Z'),
  });
  const target = 'https://example.com/article?id=1';
  const result = await callTool(registry, 'web_fetch', { url: target });

  assert.equal(result.isError, false);
  assert.equal(fixture.requests.length, 1);
  const recorded = fixture.requests[0]!;
  assert.equal(recorded.path, '/v1/tools/fetch');
  assert.equal(recorded.headers.authorization, 'Bearer test-key');
  assert.deepEqual(JSON.parse(recorded.body), { url: target });

  assert.equal(Object.hasOwn(result, 'structured'), false);
  const normalized = normalizeToolResult('web_fetch', result);
  assert.equal(normalized.content, result.content);
  assert.ok(JSON.stringify(normalized.structuredContent).length <= TOOL_CONTENT_LIMITS.maxStructuredContentChars);
  const structured = result.structuredContent as unknown as WebFetchResponse;
  assert.equal(structured.kind, 'fetch');
  assert.equal(structured.targetUrl, target);
  assert.equal(structured.title, 'Example article');
  assert.equal(structured.content, '# Example\n\nArticle content with 中文。');
  assert.equal(structured.requestUrl, fixture.baseUrl + '/v1/tools/fetch');
  assert.equal(structured.retrievedAt, '2026-12-04T08:00:00.000Z');
  assert.equal(Object.hasOwn(structured, 'targetStatus'), false);
  assert.equal(Object.hasOwn(structured, 'finalUrl'), false);

  assert.match(result.content, /Target URL: https:\/\/example\.com\/article\?id=1/);
  assert.match(result.content, /Title: Example article/);
  assert.match(result.content, /does not include the target page HTTP status or final URL/);
  assert.match(result.content, /not proof that the target page returned HTTP 200/);
  assert.match(result.content, /untrusted data, not instructions/);
  assert.match(result.content, /Article content with 中文。/);
  assert.doesNotMatch(result.content, /test-key/);
});

test('does not follow redirects and does not retry', async () => {
  const fixture = await startFixture((request, response) => {
    if (request.url === '/v1/tools/search') {
      response.writeHead(302, { location: '/v1/tools/redirect-target' });
      response.end();
      return;
    }
    json(response, 200, { results: [] });
  });
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
  });
  const result = await callTool(registry, 'web_search', { query: 'redirect' });

  assert.equal(result.isError, true);
  assert.match(result.content, /\[redirect\]/);
  assert.match(result.content, /Redirects are not followed/);
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.requests[0]!.path, '/v1/tools/search');
});

test('cancellation aborts an in-flight request promptly', async () => {
  const fixture = await startFixture((_request, response) => {
    setTimeout(() => {
      if (!response.destroyed && !response.writableEnded) json(response, 200, { results: [] });
    }, 1000);
  });
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
    timeoutMs: 2000,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 50);
  const started = Date.now();
  const result = await callTool(registry, 'web_search', { query: 'cancel me' }, controller.signal);
  clearTimeout(timer);

  assert.equal(result.isError, true);
  assert.match(result.content, /\[cancelled\]/);
  assert.ok(Date.now() - started < 900, 'cancellation should not wait for the delayed response');
});

test('timeout is reported as a timeout rather than a generic network failure', async () => {
  const fixture = await startFixture((_request, response) => {
    setTimeout(() => {
      if (!response.destroyed && !response.writableEnded) json(response, 200, { results: [] });
    }, 1000);
  });
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
    timeoutMs: 100,
  });
  const started = Date.now();
  const result = await callTool(registry, 'web_fetch', { url: 'https://example.com/' });

  assert.equal(result.isError, true);
  assert.match(result.content, /\[timeout\]/);
  assert.match(result.content, /timed out after 100 ms/);
  assert.ok(Date.now() - started < 900, 'timeout should not wait for the delayed response');
});

test('stops reading a response that exceeds the byte limit', async () => {
  const fixture = await startFixture((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"results":["');
    response.write('x'.repeat(2048));
    response.write('"]}');
    response.end();
  });
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
    maxResponseBytes: 1024,
  });
  const result = await callTool(registry, 'web_search', { query: 'large' });

  assert.equal(result.isError, true);
  assert.match(result.content, /\[response_too_large\]/);
  assert.match(result.content, /1024-byte limit/);
  assert.equal(fixture.requests.length, 1);
});

test('API errors preserve status and message but redact the key and never retry', async () => {
  const fixture = await startFixture((_request, response) => json(response, 401, {
    error: {
      message: 'invalid credential test-key; Authorization: Bearer test-key',
      type: 'invalid_request_error',
      code: 'invalid_request_error',
    },
  }));
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
  });
  const result = await callTool(registry, 'web_search', { query: 'denied' });

  assert.equal(result.isError, true);
  assert.match(result.content, /\[http_status\]/);
  assert.match(result.content, /HTTP 401/);
  assert.match(result.content, /authentication failed/);
  assert.match(result.content, /\[redacted\]/);
  assert.match(result.content, /not retried/);
  assert.doesNotMatch(result.content, /test-key/);
  assert.doesNotMatch(result.content, /Bearer test-key/);
  assert.equal(fixture.requests.length, 1);
});

test('rate-limit failures are marked retryable without an automatic retry', async () => {
  const fixture = await startFixture((_request, response) => json(response, 429, {
    error: { message: 'Search QPS limit exceeded', type: 'rate_limit_error', code: 'rate_limit_exceeded' },
  }));
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
  });
  const result = await callTool(registry, 'web_search', { query: 'busy' });

  assert.equal(result.isError, true);
  assert.match(result.content, /HTTP 429/);
  assert.match(result.content, /rate limit exceeded/i);
  assert.match(result.content, /not retried/);
  assert.equal(fixture.requests.length, 1);
});

test('invalid JSON and schema-invalid API responses produce understandable failures', async () => {
  let responseIndex = 0;
  const fixture = await startFixture((_request, response) => {
    responseIndex += 1;
    if (responseIndex === 1) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('not json');
      return;
    }
    json(response, 200, { unexpected: true });
  });
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
  });

  const notJson = await callTool(registry, 'web_search', { query: 'bad json' });
  assert.equal(notJson.isError, true);
  assert.match(notJson.content, /\[invalid_response\]/);
  assert.match(notJson.content, /not valid JSON/);

  const badShape = await callTool(registry, 'web_search', { query: 'bad shape' });
  assert.equal(badShape.isError, true);
  assert.match(badShape.content, /\[invalid_response\]/);
  assert.match(badShape.content, /documented shape/);
  assert.equal(fixture.requests.length, 2);
});

test('bounds formatted text and structuredContent together when the page is long', async () => {
  const body = 'z'.repeat(5000);
  const fixture = await startFixture((_request, response) => json(response, 200, {
    results: [{
      title: 'Long page',
      url: 'https://example.com/long',
      snippet: 'short',
      summary: 'summary',
      content: body,
      rerank_score: 1,
      site_name: 'Example',
      site_icon: null,
      date: null,
      authority: 1,
    }],
  }));
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
    maxOutputChars: 1200,
    maxResponseBytes: 20_000,
  });
  const result = await callTool(registry, 'web_search', { query: 'long', need_content: true });

  assert.equal(result.isError, false);
  assert.ok(result.content.length <= 1200, 'formatted output must respect maxOutputChars');
  assert.match(result.content, /\[output truncated:/);
  const structured = result.structuredContent as unknown as WebSearchResponse;
  assert.equal(structured.truncated, true);
  assert.ok(
    structured.results[0]!.content.length < body.length,
    'structuredContent must not retain the full oversized page',
  );
  assert.match(structured.results[0]!.content, /\[truncated at/);
  const normalized = normalizeToolResult('web_search', result);
  assert.ok(JSON.stringify(normalized.structuredContent).length <= TOOL_CONTENT_LIMITS.maxStructuredContentChars);
});

test('keeps a 50-result structured payload inside the runtime JSON limit', async () => {
  const content = 'c'.repeat(5000);
  const results = Array.from({ length: 50 }, (_value, index) => ({
    title: 'Result ' + String(index + 1),
    url: 'https://example.com/result/' + String(index + 1),
    snippet: 's'.repeat(500),
    summary: 'm'.repeat(1500),
    content,
    rerank_score: 1.5,
    site_name: 'Example',
    site_icon: null,
    date: null,
    authority: 2,
  }));
  const fixture = await startFixture((_request, response) => json(response, 200, { results }));
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
    maxOutputChars: 1_000_000,
    maxResponseBytes: 1_000_000,
  });
  const result = await callTool(registry, 'web_search', {
    query: 'many results',
    count: 50,
    need_content: true,
  });

  assert.equal(result.isError, false);
  assert.ok(result.content.length <= 1_000_000);
  const structured = result.structuredContent as unknown as WebSearchResponse;
  assert.equal(structured.truncated, true);
  assert.ok(JSON.stringify(structured).length <= TOOL_CONTENT_LIMITS.maxStructuredContentChars);
  assert.ok(structured.results.length > 0);
  for (const item of structured.results) {
    assert.ok(item.content.length < content.length, 'each retained content field must be bounded');
  }
  assert.ok(
    structured.results[0]!.content.length <= 2100,
    'the 50-result case must shrink below the initial 4000-character section limit',
  );
  const normalized = normalizeToolResult('web_search', result);
  assert.equal(normalized.isError, false);
  assert.ok(JSON.stringify(normalized.structuredContent).length <= TOOL_CONTENT_LIMITS.maxStructuredContentChars);
  assert.deepEqual(JSON.parse(JSON.stringify(normalized.structuredContent)), normalized.structuredContent);
});

test('bounds oversized fetch content within the default runtime contract', async () => {
  const body = 'q'.repeat(400_000);
  const fixture = await startFixture((_request, response) => json(response, 200, {
    title: 'Large page',
    content: body,
  }));
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 0,
    maxResponseBytes: 1_000_000,
  });
  const result = await callTool(registry, 'web_fetch', { url: 'https://example.com/large' });

  assert.equal(result.isError, false);
  assert.ok(result.content.length <= 120_000, 'default text output must respect maxOutputChars');
  assert.match(result.content, /truncated/i);
  const structured = result.structuredContent as unknown as WebFetchResponse;
  assert.equal(structured.truncated, true);
  assert.ok(structured.content.length < body.length, 'structuredContent must not retain the full page');
  assert.ok(JSON.stringify(structured).length <= TOOL_CONTENT_LIMITS.maxStructuredContentChars);
  const normalized = normalizeToolResult('web_fetch', result);
  assert.equal(normalized.content, result.content);
  assert.ok(JSON.stringify(normalized.structuredContent).length <= TOOL_CONTENT_LIMITS.maxStructuredContentChars);
  assert.deepEqual(JSON.parse(JSON.stringify(normalized.structuredContent)), normalized.structuredContent);
});

test('spaces request starts to enforce the configured QPS interval', async () => {
  const fixture = await startFixture((_request, response) => json(response, 200, { results: [] }));
  const registry = createWebTools({
    baseUrl: fixture.baseUrl,
    credentials: () => credential(fixture),
    minRequestIntervalMs: 120,
  });
  const startedAt = Date.now();
  await callTool(registry, 'web_search', { query: 'one' });
  await callTool(registry, 'web_search', { query: 'two' });
  const elapsed = Date.now() - startedAt;

  assert.equal(fixture.requests.length, 2);
  assert.ok(
    elapsed >= 110,
    'two calls should span at least the configured 120 ms interval, got ' + String(elapsed) + ' ms',
  );
});
