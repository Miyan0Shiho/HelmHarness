import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { EVIDENCE_LIMITS } from '@helmharness/contracts/evidence';
import { changeEvidence, fetchEvidence, previewEvidence } from '../src/api/evidence.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const path = 'source/record.tsv';
const text = '\uFEFF公开原件\r\nX-12\t第 4 版\n';
const file = {
  relPath: path, content: text, kind: 'text', truncated: false, sizeBytes: Buffer.byteLength(text), version: sha(text),
};
const change = { action: 'grant', path, expectedVersion: file.version, expectedRevision: 'initial' } as const;
const view = {
  sessionId: 'A', enabled: true, reason: null, revision: 'after',
  sources: [{ path, sha256: file.version, status: 'waiting' }],
};

test('preview preserves BOM and mixed newlines, and POST sends only the approved version and revision', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(init.method + ' ' + url);
    if (init.method === 'GET') return Response.json(file);
    assert.deepEqual(JSON.parse(String(init.body)), change);
    return Response.json(view);
  });
  const preview = await previewEvidence('A', path, 'initial');
  assert.equal(preview.content, text);
  assert.deepEqual(preview.change, change);
  assert.deepEqual(calls, ['GET /api/sessions/A/workspace/file?path=source%2Frecord.tsv']);
  assert.deepEqual(await changeEvidence('A', preview.change), view);
  assert.equal(calls.at(1), 'POST /api/sessions/A/evidence');
});

test('invalid paths do not request a preview and unsuitable or mismatched previews cannot be confirmed', async t => {
  let response: unknown = null;
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  for (const p of ['../record.txt', 'secrets.txt', 'C:/input', 'x '.repeat(100), 'record.txt\n']) {
    await assert.rejects(previewEvidence('A', p, 'initial'));
  }
  assert.equal(fetch.mock.callCount(), 0);
  const tooMany = 'a\n'.repeat(EVIDENCE_LIMITS.lines);
  const oversized = 'a'.repeat(EVIDENCE_LIMITS.bytes + 1);
  for (const invalid of [
    { relPath: 'other.txt' }, { kind: 'image' }, { truncated: true }, { version: undefined },
    { sizeBytes: file.sizeBytes - 1 }, { version: sha('different') }, { content: 'hi' },
    ...['', 'a\0b', tooMany, oversized].map(content => ({ content, version: sha(content), sizeBytes: content.length })),
  ]) {
    response = { ...file, ...invalid };
    await assert.rejects(previewEvidence('A', path, 'initial'));
  }
});

test('a list from another session or a damaged reply never looks like a valid empty or ready list', async t => {
  let response: unknown = null;
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  for (response of [null, { ...view, sessionId: 'B' }, { ...view, revision: '' }, { ...view, sources: null },
    { ...view, sources: [{ ...view.sources[0], status: 'success' }] }]) {
    await assert.rejects(fetchEvidence('A', new AbortController().signal));
  }
});

test('an invalidated list cannot return an old ready file even if the transport ignores abort', async t => {
  const late = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<void>();
  const first = new AbortController();
  t.mock.method(globalThis, 'fetch', async () => {
    if (!first.signal.aborted) {
      sent.resolve();
      return late.promise;
    }
    return Response.json({ ...view, sources: [], revision: 'revoked' });
  });
  const previous = fetchEvidence('A', first.signal);
  await sent.promise;
  first.abort();
  const fresh = await fetchEvidence('A', new AbortController().signal);
  assert.deepEqual(fresh.sources, []);
  late.resolve(Response.json({ ...view, sources: [{ ...view.sources[0], status: 'ready' }] }));
  await assert.rejects(previous, { name: 'AbortError' });
});

test('a reopened panel waits for an ambiguous POST then reads the list, without resending the grant', async t => {
  const pending = Promise.withResolvers<Response>();
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(init.method + ' ' + url);
    if (init.method === 'POST') return pending.promise;
    return Response.json(url.includes('/B/') ? { ...view, sessionId: 'B', sources: [] } : view);
  });
  const first = changeEvidence('A', change);
  const reopened = fetchEvidence('A', new AbortController().signal);
  await assert.rejects(changeEvidence('A', change));
  const other = await fetchEvidence('B', new AbortController().signal);
  assert.equal(other.sources.length, 0);
  assert.deepEqual(calls, ['POST /api/sessions/A/evidence', 'GET /api/sessions/B/evidence']);
  pending.reject(new Error('lost response'));
  await assert.rejects(first, /lost response/);
  assert.deepEqual(await reopened, view);
  assert.deepEqual(calls.slice(2), ['GET /api/sessions/A/evidence']);
});
