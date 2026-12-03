import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { createLocalRequestPolicy } from '../src/request-policy.ts';

test('local HTTP entry rejects foreign origins and rebinding hosts', async () => {
  const allowed = createLocalRequestPolicy();
  const server = createServer((request, response) => {
    response.writeHead(allowed(request) ? 200 : 403);
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address !== null && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  try {
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(url, { headers: { origin: url } })).status, 200);
    assert.equal((await fetch(url, { method: 'POST', headers: { origin: 'https://foreign.example' } })).status, 403);
    assert.equal((await fetch(url, { headers: { origin: 'null' } })).status, 403);
    const rebound = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(url, { headers: { host: `foreign.example:${address.port}` } }, response => {
        response.resume();
        response.once('end', () => resolve(response.statusCode ?? 0));
      });
      request.once('error', reject);
      request.end();
    });
    assert.equal(rebound, 403);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('development origins are explicit and do not disable the host check', () => {
  const allowed = createLocalRequestPolicy({ allowedOrigins: ['http://127.0.0.1:5186'] });
  assert.equal(allowed({ headers: { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:5186' } }), true);
  assert.equal(allowed({ headers: { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:5187' } }), false);
  assert.equal(allowed({ headers: { host: 'foreign.example', origin: 'http://127.0.0.1:5186' } }), false);
  assert.equal(allowed({ headers: { host: 'user@localhost:4317' } }), false);
  assert.equal(allowed({ headers: {} }), false);
});

test('the same policy accepts WebSocket handshake headers without trusting a foreign origin', () => {
  const allowed = createLocalRequestPolicy();
  assert.equal(allowed({ headers: { host: 'localhost:4317', origin: 'http://localhost:4317' } }), true);
  assert.equal(allowed({ headers: { host: 'localhost:4317', origin: 'https://foreign.example' } }), false);
  assert.equal(allowed({ headers: { host: '[::1]:4317', origin: 'http://[::1]:4317' } }), true);
});
