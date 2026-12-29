import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { EvidenceMutation, EvidenceView } from '@helmharness/contracts';
import { ReadIndex, type Provider, type ProviderRequest } from '@helmharness/runtime';
import { createApplication } from '../src/application.ts';

const webRoot = fileURLToPath(new URL('../../web', import.meta.url));
const digest = (body: string) => createHash('sha256').update(body).digest('hex');
const source = 'original.tsv', marker = 'J83 suspended until Tuesday';
const original = 'sample\n'.repeat(44) + marker + '\n';
const lookup = 'check.txt', query = 'Look up J83\n';
const sessionId = 'target';

type Step = { path: string; limit?: number; content?: string; wait?: () => Promise<void> } | null;

async function fixture(t: TestContext, mode: 'local' | 'demo' | 'host' | 'unauthenticated' = 'local') {
  const directory = mkdtempSync(join(tmpdir(), 'helm-consent-'));
  const workspace = join(directory, 'work');
  mkdirSync(workspace);
  writeFileSync(join(workspace, source), original);
  writeFileSync(join(workspace, lookup), query);
  const calls: ProviderRequest[] = [];
  const steps: Step[] = [];
  const provider: Provider = {
    id: 'local-controlled',
    async *stream(request) {
      calls.push(request);
      const step = steps.shift();
      assert.notEqual(step, undefined, 'unexpected provider request');
      await step?.wait?.();
      const content = step ? '' : 'Short note.';
      if (content) yield { type: 'content', delta: content };
      yield { type: 'turn', usage: null, message: {
        role: 'assistant', content, reasoning: '', finishReason: step ? 'tool_calls' : 'stop',
        toolCalls: step ? [{
          name: step.content === undefined ? 'read_file' : 'write_file',
          id: 'action-' + calls.length, argumentsJson: JSON.stringify(step),
        }] : [],
      } };
    },
  };
  const open = () => createApplication({
    workspace, dataDir: join(directory, 'data'), webRoot, demo: mode === 'demo',
    environment: {}, providerFactory: () => provider,
    instructions: { userInstructionFiles: [], userSkillDirectories: [] },
    runtimeConfig: { compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 0 } },
    ...(mode === 'unauthenticated' ? {} : { authToken: 'local-test' }),
    ...(mode === 'host' ? { readEvidence: { index: new ReadIndex(sessionId), authorize: () => false } } : {}),
  });
  let app = await open();
  t.after(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let origin = await app.listen(0);
  await app.service.createSession({ sessionId });
  const request = async <T>(route: string, body?: object, expected = 200, id = sessionId, headers = {}) => {
    const result = await fetch(origin + '/api/sessions/' + id + route, {
      headers: { authorization: 'Bearer local-test', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    const text = await result.text();
    assert.equal(result.status, expected, text);
    return JSON.parse(text) as T;
  };
  const list = (id = sessionId) => request<EvidenceView>('/evidence', undefined, 200, id);
  const change = (data: EvidenceMutation, id = sessionId) => request<EvidenceView>('/evidence', data, 200, id);
  const grant = async (path: string, id = sessionId) => {
    const preview = await request<{ relPath: string; version: string; kind: string; truncated: boolean }>(
      '/workspace/file?path=' + encodeURIComponent(path), undefined, 200, id);
    assert.equal(preview.kind, 'text');
    assert.equal(preview.truncated, false);
    assert.equal(preview.relPath, path);
    return change({ action: 'grant', path, expectedVersion: preview.version, expectedRevision: (await list(id)).revision }, id);
  };
  const run = async (text: string | null, turns: Step[], id = sessionId) => {
    const before = calls.length;
    const requestId = 'input-' + before;
    steps.push(...turns);
    await request(text ? '/messages' : '/compact', text ? { requestId, text } : { requestId }, 200, id);
    const deadline = Date.now() + 15000;
    for (;;) {
      const view = await app.service.getSession({ sessionId: id });
      if (view.activity.kind === 'idle') {
        assert.equal(calls.length, before + turns.length);
        assert.equal(steps.length, 0);
        if (!text) assert.ok(view.checkpoint);
        return calls.slice(before).map(call => JSON.stringify(call.messages));
      }
      assert.ok(Date.now() < deadline, 'controlled turn must settle');
      await delay(10);
    }
  };
  return {
    workspace, calls, list, request, change, grant, run,
    get service() { return app.service; },
    async reopen() { await app.close(); app = await open(); origin = await app.listen(0); },
  };
}

function mutation(view: EvidenceView, action: EvidenceMutation['action'] = 'grant'): EvidenceMutation {
  return { action, path: source, expectedVersion: digest(original), expectedRevision: view.revision };
}

function absent(messages: string[]) {
  for (const message of messages) {
    assert.ok(!message.includes(marker), 'original text must stay out of the request');
    assert.ok(!message.includes(source), 'original location must stay out of the request');
  }
}

test('authenticated preview consent needs a new complete read, then supplies the hidden original only until revoked', async t => {
  const f = await fixture(t);
  await f.run('Read.', [{ path: source }, null]);
  await f.run(null, [null]);
  const empty = await f.list();
  assert.ok(empty.enabled);
  assert.deepEqual(empty.sources, []);
  const grant = await f.grant(source);
  assert.deepEqual(grant.sources, [{ path: source, sha256: digest(original), status: 'waiting' }]);
  await f.request('/evidence', mutation(empty), 409);
  await f.grant(lookup);
  assert.equal(f.calls.length, 3, 'granting or listing must never invoke the provider');
  absent(await f.run('Verify J83.', [{ path: lookup }, null]));
  await f.run('Read a sample.', [{ path: source, limit: 2 }, null]);
  assert.equal((await f.list()).sources[0]!.status, 'waiting');
  await f.run('Read the original.', [{ path: source }, null]);
  assert.equal((await f.list()).sources[0]!.status, 'ready');
  await f.run(null, [null]);
  const active = await f.run('Verify J83.', [{ path: lookup }, null]);
  assert.ok(active[0]!.includes(source) && !active[0]!.includes(marker));
  assert.ok(active[1]!.includes(marker));
  const revoke = mutation(await f.list(), 'revoke');
  const changed = await f.change(revoke);
  assert.deepEqual(changed.sources, [{ path: lookup, sha256: digest(query), status: 'ready' }]);
  absent(await f.run('Recheck J83.', [{ path: lookup }, null]));
  const renewed = await f.grant(source);
  assert.equal(renewed.sources[1]!.status, 'waiting');
  await f.request('/evidence', revoke, 409);
  absent(await f.run('Recheck J83.', [{ path: lookup }, null]));
  const view = await f.service.getSession({ sessionId });
  assert.equal(view.messages.filter(m => m.role === 'tool' && m.content.includes(marker)).length, 2);
  const trace = await f.service.exportTrace({ sessionId });
  assert.doesNotMatch(JSON.stringify(trace.events), /original\.tsv|J83 suspended|Look up J83/);
});

test('a fork and reopening the same SQLite database do not inherit consent, indexes or old revisions', async t => {
  const f = await fixture(t);
  await f.grant(source);
  await f.run('Read.', [{ path: source }, null]);
  await f.run(null, [null]);
  const parent = await f.list();
  assert.equal(parent.sources[0]!.status, 'ready');
  const { sessionId: branch } = await f.request<{ sessionId: string }>('/fork', {});
  assert.deepEqual((await f.list(branch)).sources, []);
  await f.request('/evidence', mutation(parent), 409, branch);
  await f.grant(lookup, branch);
  absent(await f.run('Recheck J83.', [{ path: lookup }, null], branch));
  assert.equal((await f.list()).sources[0]!.status, 'ready');
  await f.reopen();
  assert.deepEqual((await f.list()).sources, []);
  await f.request('/evidence', mutation(parent), 409);
  await f.grant(lookup);
  await f.grant(source);
  absent(await f.run('Recheck J83.', [{ path: lookup }, null]));
});

test('the actual dispatch rechecks the source before the user refreshes the list', async t => {
  const f = await fixture(t);
  await f.grant(source);
  await f.grant(lookup);
  await f.run('Read.', [{ path: source }, null]);
  await f.run(null, [null]);
  writeFileSync(join(f.workspace, source), original.replace('Tuesday', 'Friday'));
  absent(await f.run('Verify J83.', [{ path: lookup }, null]));
  writeFileSync(join(f.workspace, source), original);
  const view = await f.list();
  assert.equal(view.sources[0]!.status, 'stale');
  absent(await f.run('Verify J83.', [{ path: lookup }, null]));
  rmSync(join(f.workspace, source));
  assert.equal((await f.change(mutation(view, 'revoke'))).sources.length, 1);
});

for (const mode of ['host', 'demo', 'unauthenticated'] as const) {
  test('user grants cannot override ' + mode + ' policy', async t => {
    const f = await fixture(t, mode);
    const view = await f.list();
    assert.deepEqual([view.enabled, view.reason, view.sources], [false, mode, []]);
    await f.request('/evidence', mutation(view), 403);
    assert.equal(f.calls.length, 0);
  });
}
