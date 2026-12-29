import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { EvidenceMutation, EvidenceView } from '@helmharness/contracts';
import { ReadIndex, type Provider, type ProviderRequest } from '@helmharness/runtime';
import { createApplication } from '../src/application.ts';
import { SessionEvidence } from '../src/session-evidence.ts';
import { SqliteStore } from '../src/storage/index.ts';
import { FileGrantPolicy } from '../src/tools/file-grants.ts';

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
  let app = await open().catch(error => {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  });
  t.after(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let origin = await app.listen(0);
  await app.service.createSession({ sessionId });
  const request = async <T>(route: string, body?: object, expected = 200, id = sessionId, headers = {}) => {
    const result = await fetch(origin + (route.startsWith('/api/') ? route : '/api/sessions/' + id + route), {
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
  const propose = async (path: string, id = sessionId, wait?: () => Promise<void>) => {
    const before = calls.length;
    steps.push({ path, content: 'proposed text', ...(wait ? { wait } : {}) }, null);
    await request('/messages', { requestId: 'input-' + before, text: 'Write a file.' }, 200, id);
    const until = async (phase: 'pending' | 'idle') => {
      const deadline = Date.now() + 15000;
      for (;;) {
        const view = await app.service.getSession({ sessionId: id });
        if (phase === 'pending' ? view.approvals.length : view.activity.kind === 'idle') return view;
        assert.ok(Date.now() < deadline, 'expected ' + phase + ' proposal');
        await delay(10);
      }
    };
    const { approvalId } = (await until('pending')).approvals[0]!;
    const vote = (input: object, expected = 200) => request<{
      error: { code: string; message: string; detail: { reviewId: string } };
    }>('/api/approvals/' + approvalId, input, expected);
    const review = async (input: object) => {
      const result = await vote(input, 409);
      assert.doesNotMatch(JSON.stringify(result), /original\.tsv|J83 suspended|proposed text|sensitive/);
      assert.equal(result.error.code, 'EVIDENCE_REVIEW_REQUIRED');
      assert.deepEqual(Object.keys(result.error.detail), ['reviewId']);
      assert.match(result.error.detail.reviewId, /^[0-9a-f-]{36}$/u);
      assert.equal((await until('pending')).approvals[0]!.approvalId, approvalId);
      assert.equal(calls.length, before + 1, 'a warning must not cause another provider turn');
      assert.ok(!existsSync(join(workspace, path)));
      return result.error.detail.reviewId;
    };
    return { approvalId, vote, review, done: () => until('idle') };
  };
  return {
    workspace, calls, list, request, change, grant, run, propose,
    get bus() { return app.globalBus; },
    get service() { return app.service; },
    async reopen() { await app.close(); app = await open(); origin = await app.listen(0); },
  };
}

function mutation(view: EvidenceView, action: EvidenceMutation['action'] = 'grant'): EvidenceMutation {
  return { action, path: source, expectedVersion: digest(original), expectedRevision: view.revision };
}

test('approval evidence review holds the write and rule until the same choice and state are confirmed', async t => {
  const f = await fixture(t);
  await f.grant(source);
  await f.run('Read.', [{ path: source }, null]);
  const pending = await f.propose('out.txt');
  const before = await f.service.getPermissions({ sessionId });
  const updates: object[] = [];
  t.after(f.bus.subscribe(raw => {
    const { at, ...event } = JSON.parse(raw);
    if (event.type === 'evidence.changed') updates.push(event);
  }));
  writeFileSync(join(f.workspace, source), 'replaced');
  const decision = 'approve_session', rulePattern = 'out.txt';
  const first = await pending.review({ decision: 'approve_rule', evidenceReview: 'check' });
  const second = await pending.review({ decision, rulePattern, evidenceReview: first });
  const third = await pending.review({ decision, rulePattern: '*.txt', evidenceReview: second });
  writeFileSync(join(f.workspace, source), 'changed again');
  const fourth = await pending.review({ decision, rulePattern: '*.txt', evidenceReview: third });
  const last = await pending.review({ decision, rulePattern, evidenceReview: fourth });
  assert.equal(new Set([first, second, third, fourth, last]).size, 5);
  assert.deepEqual(updates, [{ type: 'evidence.changed', sessionId }]);
  assert.deepEqual(await f.service.getPermissions({ sessionId }), before);
  assert.equal((await f.list()).sources[0]!.status, 'stale');
  await pending.vote({ decision, rulePattern, evidenceReview: last });
  await pending.done();
  assert.equal(readFileSync(join(f.workspace, 'out.txt'), 'utf8'), 'proposed text');
  assert.equal((await f.service.getPermissions({ sessionId })).sessionRules[0]?.pattern, rulePattern);
  assert.equal((await pending.vote({ decision, evidenceReview: last }, 409)).error.code, 'APPROVAL_NOT_FOUND');
});

test('approval evidence snapshots do not follow withdrawn grants into unrelated future runs', async t => {
  const f = await fixture(t);
  const granted = await f.grant(source);
  const check = { decision: 'approve', evidenceReview: 'check' };
  const waiting = await f.propose('waiting.txt');
  await waiting.vote({ ...check, evidenceReview: 'invalid' }, 400);
  await waiting.vote(check);
  await waiting.done();
  const pending = await f.propose('withdrawn.txt', sessionId, async () => {
    await f.change(mutation(granted, 'revoke'));
  });
  const withdrawn = await pending.review(check);
  await pending.vote({ decision: 'approve', evidenceReview: withdrawn });
  await pending.done();
  const next = await f.propose('fresh.txt');
  assert.equal((await next.vote({ decision: 'approve', evidenceReview: withdrawn }, 409)).error.code,
    'EVIDENCE_REVIEW_EXPIRED');
  await next.vote(check);
  await next.done();
  assert.equal(readFileSync(join(f.workspace, 'fresh.txt'), 'utf8'), 'proposed text');
});

test('approval evidence warnings are unique to the proposal, session, and grant revision', async t => {
  const f = await fixture(t);
  const other = 'second';
  await f.service.createSession({ sessionId: other });
  await f.grant(source);
  const grant = await f.grant(source, other);
  const decision = 'approve';
  const first = await f.propose('one.txt');
  f.service.updateSettings({ provider: { baseUrl: 'https://other.invalid/v1' } });
  const token = await first.review({ decision, evidenceReview: 'check' });
  await first.vote({ decision: 'deny', evidenceReview: token });
  await first.done();
  assert.ok(!existsSync(join(f.workspace, 'one.txt')));
  const second = await f.propose('two.txt');
  const another = await second.review({ decision, evidenceReview: token });
  await second.vote({ decision: 'deny' });
  await second.done();
  const third = await f.propose('two.txt', other);
  const prior = await third.review({ decision, evidenceReview: another });
  const changed = await f.list(other);
  assert.notEqual(changed.revision, grant.revision);
  await f.change(mutation(changed, 'revoke'), other);
  const current = await third.review({ decision, evidenceReview: prior });
  await f.service.approve({ approvalId: third.approvalId, decision, evidenceReview: current });
  await third.done();
  assert.equal(readFileSync(join(f.workspace, 'two.txt'), 'utf8'), 'proposed text');
});

test('approval evidence verifier failures remain reviewable without disclosing errors or blocking denials or legacy votes', async t => {
  const f = await fixture(t);
  await f.grant(source);
  const method = t.mock.method(SessionEvidence.prototype, 'approvalState', () => { throw new Error('sensitive'); });
  const decision = 'approve';
  const pending = await f.propose('out.txt');
  const review = await pending.review({ decision, evidenceReview: 'check' });
  await pending.vote({ decision, evidenceReview: review });
  await pending.done();
  assert.equal(method.mock.callCount(), 2);
  const denied = await f.propose('denied.txt');
  await denied.vote({ decision: 'deny', evidenceReview: 'check' });
  await denied.done();
  const legacy = await f.propose('legacy.txt');
  await legacy.vote({ decision });
  await legacy.done();
  assert.equal(method.mock.callCount(), 2);
  assert.ok(!existsSync(join(f.workspace, 'denied.txt')));
  assert.equal(readFileSync(join(f.workspace, 'legacy.txt'), 'utf8'), 'proposed text');
});

test('approval evidence confirms only the original proposal and never reopens a denied or withdrawn source', async t => {
  const f = await fixture(t);
  const grant = await f.grant(source);
  const pending = await f.propose('out.txt');
  await f.service.updatePermissions({ sessionId, addRule: {
    scope: 'session', tool: 'read_file', effect: 'deny', pattern: source,
  } });
  const inspect = t.mock.method(FileGrantPolicy.prototype, 'resolve');
  const decision = 'approve';
  const token = await pending.review({ decision, evidenceReview: 'check' });
  const originalList = SqliteStore.prototype.listPendingApprovals;
  const altered = t.mock.method(SqliteStore.prototype, 'listPendingApprovals', async function(this: SqliteStore) {
    return (await originalList.call(this)).map(item => ({ ...item, input: { path: 'other.txt', content: 'sensitive' } }));
  });
  try {
    const rejected = await pending.vote({ decision, evidenceReview: token }, 409);
    assert.equal(rejected.error.code, 'APPROVAL_CHANGED');
    assert.doesNotMatch(JSON.stringify(rejected), /other\.txt|sensitive/);
  } finally { altered.mock.restore(); }
  await f.change(mutation(grant, 'revoke'));
  const fresh = await pending.review({ decision, evidenceReview: token });
  await pending.vote({ decision, evidenceReview: fresh });
  await pending.done();
  assert.equal(inspect.mock.callCount(), 0);
  assert.ok(!existsSync(join(f.workspace, 'other.txt')));
});

test('only committed evidence changes invalidate other tabs without broadcasting paths or versions', async t => {
  const f = await fixture(t);
  const events: object[] = [];
  t.after(f.bus.subscribe(raw => {
    const { at, ...event } = JSON.parse(raw);
    if (event.type === 'evidence.changed' || event.type === 'settings.changed') events.push(event);
  }));
  const before = await f.list();
  const granted = await f.change(mutation(before));
  const expected = { type: 'evidence.changed', sessionId };
  assert.deepEqual(events, [expected]);
  await f.request('/evidence', mutation(before, 'revoke'), 409);
  await f.list();
  assert.deepEqual(events, [expected], 'a stale revocation and list reads must not trigger refresh loops');
  await f.service.updateEvidence({ sessionId, change: mutation(granted, 'revoke') });
  assert.deepEqual(events, [expected, expected]);
  await f.grant(source);
  f.service.updateSettings({ provider: { baseUrl: 'https://different.invalid/v1' } });
  assert.equal((await f.list()).sources[0]?.status, 'stale');
  assert.deepEqual(events, [expected, expected, expected, { type: 'settings.changed' }]);
  assert.equal(f.calls.length, 0);
});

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

test('only one authenticated confirmation of the reviewed version can win, even across windows', async t => {
  const f = await fixture(t);
  const empty = await f.list();
  const grant = mutation(empty);
  await f.request('/evidence', grant, 401, sessionId, { authorization: '' });
  await f.request('/evidence', grant, 403, sessionId, { origin: 'https://different.invalid' });
  await f.request('/evidence', { ...grant, authorize: true }, 400);
  await f.request('/evidence', { ...grant, expectedVersion: digest('other version') }, 409);
  assert.deepEqual(await f.list(), empty);
  const attempts = await Promise.allSettled([grant, { ...grant, path: lookup, expectedVersion: digest(query) }]
    .map(change => f.service.updateEvidence({ sessionId, change })));
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
  const failure = attempts.find(a => a.status === 'rejected');
  assert.equal(failure?.reason.code, 'EVIDENCE_CONFLICT');
  const approved = await f.list();
  assert.equal(approved.sources.length, 1);
  const selected = approved.sources[0]!;
  await f.request('/evidence', {
    action: 'revoke', path: selected.path, expectedRevision: approved.revision, expectedVersion: digest('old'),
  }, 409);
  assert.deepEqual(await f.list(), approved);
  assert.equal(f.calls.length, 0);
});

test('an in-flight request cannot block revocation or restore the source on the next provider step', async t => {
  const f = await fixture(t);
  await f.grant(source);
  await f.grant(lookup);
  await f.run('Read.', [{ path: source }, null]);
  await f.run(null, [null]);
  let signal!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { signal = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  const pending = f.run('Verify J83.', [{ path: lookup, wait: () => {
    signal();
    return paused;
  } }, null]);
  try {
    await Promise.race([started, pending.then(() => assert.fail('Did not reach the paused request.'))]);
    const current = await f.list();
    const refusal = await f.request<{ error: { code: string } }>('/evidence', {
      ...mutation(current), path: 'unrelated.txt',
    }, 409);
    assert.equal(refusal.error.code, 'SESSION_BUSY');
    const result = await f.change(mutation(current, 'revoke'));
    assert.equal(result.sources.length, 1);
  } finally { release(); }
  const steps = await pending;
  assert.ok(steps[0]!.includes(source), 'the earlier request had already been dispatched');
  absent(steps.slice(1));
});

test('permission denial and a change of provider both invalidate historical recovery', async t => {
  const f = await fixture(t);
  await f.grant(source);
  await f.grant(lookup);
  await f.run('Read.', [{ path: source }, null]);
  await f.run(null, [null]);
  await f.service.updatePermissions({ sessionId, addRule: {
    effect: 'deny', scope: 'session', tool: 'read_file', pattern: source,
  } });
  absent(await f.run('Verify J83.', [{ path: lookup }, null]));
  const partial = await f.list();
  assert.deepEqual(partial.sources.map(s => s.status), ['stale', 'ready']);
  await f.change(mutation(partial, 'revoke'));
  const single = await f.list();
  await f.request('/evidence', mutation(single), 403);
  f.service.updateSettings({ provider: { baseUrl: 'https://different.invalid/v1' } });
  const after = await f.list();
  assert.notEqual(after.revision, single.revision);
  assert.equal(after.sources[0]!.status, 'stale');
  await f.request('/evidence', mutation(single), 409);
});

test('file custody and complete UTF-8 requirements also apply to direct API callers', async t => {
  const f = await fixture(t);
  const grant = mutation(await f.list());
  const invalid = new Map<string, string | Buffer>([
    ['.env', original], ['secret.txt', original], ['NUL.txt', original], ['empty.txt', ''],
    ['raw.txt', Buffer.from([0xc3, 0x28])], ['binary.txt', 'x\0y'],
    ['huge.txt', 'x'.repeat(65537)], ['clipped.txt', 'x\n'.repeat(2000)],
  ]);
  for (const [name, content] of invalid) {
    if (name !== 'NUL.txt') writeFileSync(join(f.workspace, name), content);
  }
  mkdirSync(join(f.workspace, 'dir'));
  writeFileSync(join(f.workspace, 'dir', source), original);
  symlinkSync(join(f.workspace, 'dir'), join(f.workspace, 'alias'), 'junction');
  linkSync(join(f.workspace, source), join(f.workspace, 'hardlink.txt'));
  for (const path of [...invalid.keys(), 'alias/' + source, 'hardlink.txt', source, '../outside', 'C:/file', 'dir\\original.tsv']) {
    const expectedVersion = createHash('sha256').update(invalid.get(path) ?? original).digest('hex');
    const denial = await f.request<{ error: { code: string } }>('/evidence', { ...grant, path, expectedVersion }, 403);
    assert.equal(denial.error.code, 'EVIDENCE_DENIED');
    assert.ok(!JSON.stringify(denial).includes(path));
  }
  assert.deepEqual((await f.list()).sources, []);
  assert.equal(f.calls.length, 0);
});

test('forking or opening a sibling cannot promote a known workspace product to an original', async t => {
  const f = await fixture(t);
  await f.service.updatePermissions({ sessionId, mode: 'auto-edit' });
  const path = 'draft.txt';
  await f.run('Write a draft.', [{ path, content: original }, null]);
  assert.equal(readFileSync(join(f.workspace, path), 'utf8'), original);
  await f.service.files.registerArtifact({ sessionId, cwd: f.workspace, path: source, renderPreview: false });
  const { sessionId: branch } = await f.request<{ sessionId: string }>('/fork', {});
  const { sessionId: sibling } = await f.service.createSession({});
  for (const id of [sessionId, branch, sibling]) {
    for (const candidate of [path, source]) {
      const denied = await f.request<{ error: { code: string } }>('/evidence',
        { ...mutation(await f.list(id)), path: candidate }, 403, id);
      assert.equal(denied.error.code, 'EVIDENCE_DENIED');
      assert.ok(!JSON.stringify(denied).includes(sessionId));
    }
    assert.deepEqual((await f.list(id)).sources, []);
  }
  const other = join(f.workspace, 'other');
  mkdirSync(other);
  for (const candidate of [path, source]) writeFileSync(join(other, candidate), original);
  const independent = await f.service.createSession({ cwd: other });
  await f.grant(path, independent.sessionId);
  assert.equal((await f.grant(source, independent.sessionId)).sources.length, 2);
});

test('a full eighth file cannot exhaust the index, and a smaller eighth file is accepted', async t => {
  const f = await fixture(t);
  const large = 'x'.repeat(65536);
  for (let i = 0; i < 7; i++) {
    const path = 'sample' + i + '.txt';
    writeFileSync(join(f.workspace, path), large);
    await f.grant(path);
  }
  const before = await f.list();
  writeFileSync(join(f.workspace, 'last.txt'), large);
  const refusal = await f.request<{ error: { code: string } }>('/evidence', {
    ...mutation(before), path: 'last.txt', expectedVersion: digest(large),
  }, 409);
  assert.equal(refusal.error.code, 'EVIDENCE_LIMIT');
  assert.deepEqual(before, await f.list());
  const small = await f.grant(source);
  assert.equal(small.sources.length, 8);
  await f.request('/evidence', { ...mutation(small), path: lookup, expectedVersion: digest(query) }, 409);
});

test('changing the workspace root cannot rename a checkpoint output into a public source', async t => {
  const f = await fixture(t);
  const nested = join(f.workspace, 'out');
  mkdirSync(nested);
  const { sessionId: child } = await f.service.createSession({ cwd: nested });
  for (const id of [sessionId, child]) await f.service.updatePermissions({ sessionId: id, mode: 'auto-edit' });
  await f.run('Save.', [{ path: 'out/items.tsv', content: original }, null]);
  await f.run('Save.', [{ path: 'reply.tsv', content: original }, null], child);
  for (const [id, path] of [[child, 'items.tsv'], [sessionId, 'out/reply.tsv']] as const) {
    const preview = await f.request<{ version: string }>('/workspace/file?path=' + path, undefined, 200, id);
    assert.equal(preview.version, digest(original));
    await f.request('/evidence', { ...mutation(await f.list(id)), path }, 403, id);
  }
  // The same basename under a different root must not match a different file.
  writeFileSync(join(f.workspace, 'items.tsv'), original);
  assert.equal((await f.grant('items.tsv')).sources.length, 1);
});

test('history failure cannot hide a revocable grant, certify a read or half-commit another grant', async t => {
  const f = await fixture(t);
  await f.grant(source);
  await f.run('Read.', [{ path: source }, null]);
  const ready = await f.list();
  assert.equal(ready.sources[0]!.status, 'ready');
  const broken = t.mock.method(SqliteStore.prototype, 'loadSession', async () => { throw new Error('unavailable'); });
  try {
    const waiting = await f.list();
    assert.equal(waiting.sources[0]!.status, 'waiting');
    await f.request('/evidence', { ...mutation(waiting), path: lookup, expectedVersion: digest(query) }, 500);
    assert.deepEqual(await f.list(), waiting);
    assert.deepEqual((await f.change(mutation(waiting, 'revoke'))).sources, []);
    await f.request('/evidence', mutation(await f.list()), 500);
  } finally { broken.mock.restore(); }
  assert.deepEqual((await f.list()).sources, []);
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
