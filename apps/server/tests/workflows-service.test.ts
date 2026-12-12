import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Provider, ProviderEvent, ProviderRequest } from '@helmharness/runtime';
import { openHarnessStore } from '../src/storage/index.ts';
import { SettingsStore } from '../src/settings.ts';
import { createHarnessService } from '../src/service.ts';
import { createHttpServer } from '../src/http.ts';

async function until(check: () => Promise<boolean>) {
  for (let n = 0; n < 400; n++) { if (await check()) return; await delay(5); }
  throw new Error('State did not settle');
}

test('REST joins steer, JS dispatch, fork/worktree, and durable read-only review in the real service', async () => {
  const root = mkdtempSync(join(tmpdir(), 'helm-workflow-service-'));
  const cwd = join(root, 'repo'); mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(cwd, 'sample.txt'), 'committed'); git('add', '.'); git('commit', '-qm', 'baseline');
  const dataDir = join(root, 'data');
  let gate = () => {};
  const held = new Promise<void>(resolve => { gate = resolve; });
  const requests: ProviderRequest[] = [];
  const provider: Provider = { id: 'controlled-workflows-service', async *stream(request): AsyncIterable<ProviderEvent> {
    requests.push(request);
    const last = request.messages.at(-1);
    if (last?.role === 'user' && last.content === 'hold') await held;
    let toolCalls: { id: string; name: string; argumentsJson: string }[] = [];
    if (last?.role === 'user' && last.content.startsWith('Review the following')) {
      toolCalls = [{ id: 'forbidden-write-' + requests.length, name: 'write_file', argumentsJson: JSON.stringify({ path: 'sample.txt', content: 'must not write' }) }];
      assert.equal(request.tools.some(tool => ['shell', 'write_file', 'run_code'].includes(tool.name)), false);
    }
    if (last?.role === 'user' && last.content === 'javascript') {
      assert(request.tools.some(tool => tool.name === 'run_code'));
      toolCalls = [{ id: 'js-' + requests.length, name: 'run_code', argumentsJson: JSON.stringify({ code: "const r=await tools.read_file({path:'sample.txt'}); return r.content.includes('committed');" }) }];
    }
    yield { type: 'turn', message: { role: 'assistant', content: toolCalls.length ? '' : 'done', reasoning: '', toolCalls, finishReason: toolCalls.length ? 'tool_calls' : 'stop' }, usage: null };
  } };
  let db = await openHarnessStore({ dataDir });
  const settings = new SettingsStore({ dataDir, environment: { HELMHARNESS_API_KEY: 'fixture', HELMHARNESS_BASE_URL: 'https://invalid.example' } });
  const makeService = () => createHarnessService({ store: db.store, settings, dataDir, defaultWorkspace: cwd, providerFactory: () => provider });
  let service = makeService();
  let app = createHttpServer({ service });
  const post = async (path: string, body: unknown) => app.inject({ method: 'POST', url: path, headers: { host: 'localhost', 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  try {
    const source = await service.createSession({ title: 'Source' });
    const run = await service.submit({ sessionId: source.sessionId, requestId: 'initial', text: 'hold' });
    await until(async () => requests.length > 0);
    const base = '/api/sessions/' + source.sessionId;
    const correction = { runId: run.run.runId, requestId: 'correction', text: 'Use the new direction' };
    assert.equal((await post(base + '/steer', correction)).statusCode, 200);
    assert.equal((await post(base + '/steer', correction)).json().duplicate, true);
    gate();
    await until(async () => (await service.getSession({ sessionId: source.sessionId })).activity.kind === 'idle');
    assert(requests.some(request => request.messages.at(-1)?.content === correction.text));
    assert.equal((await post(base + '/steer', { ...correction, requestId: 'late' })).statusCode, 409);
    await service.submit({ sessionId: source.sessionId, requestId: 'js', text: 'javascript' });
    await until(async () => (await service.getSession({ sessionId: source.sessionId })).activity.kind === 'idle');
    assert((await service.events({ sessionId: source.sessionId })).some(record => record.event.type === 'tool.subcall.finished'));
    const forkResponse = await post(base + '/fork', {});
    assert.equal(forkResponse.statusCode, 200, forkResponse.body);
    const forkId = forkResponse.json().sessionId;
    assert.deepEqual((await service.getSession({ sessionId: forkId })).messages, (await service.getSession({ sessionId: source.sessionId })).messages);
    writeFileSync(join(cwd, 'sample.txt'), 'dirty original');
    const isolated = await post(base + '/fork', { worktree: true });
    assert.equal(isolated.statusCode, 200, isolated.body);
    assert.notEqual(isolated.json().cwd, cwd);
    assert.equal(readFileSync(join(isolated.json().cwd, 'sample.txt'), 'utf8'), 'committed');
    assert.equal(readFileSync(join(cwd, 'sample.txt'), 'utf8'), 'dirty original');
    const isolatedId = isolated.json().sessionId;
    await service.submit({ sessionId: isolatedId, requestId: 'fork-js', text: 'javascript' });
    await until(async () => (await service.getSession({ sessionId: isolatedId })).activity.kind === 'idle');
    const isolatedEvents = await service.events({ sessionId: isolatedId });
    assert(isolatedEvents.some(record => record.event.type === 'tool.subcall.finished' && record.event.toolName === 'read_file' && !record.event.message.isError));
    const review = await post(base + '/review', { target: { kind: 'uncommitted' } });
    assert.equal(review.statusCode, 200, review.body);
    const reviewId = review.json().session.sessionId;
    await until(async () => (await service.getSession({ sessionId: reviewId })).activity.kind === 'idle');
    assert.equal(readFileSync(join(cwd, 'sample.txt'), 'utf8'), 'dirty original');
    assert.equal((await service.getWorkflow({ sessionId: reviewId })).profile.kind, 'review');
    const reviewFork = await service.forkSession({ sessionId: reviewId });
    assert.equal((await service.getWorkflow({ sessionId: reviewFork.sessionId })).profile.kind, 'review');
    await app.close(); await service.close(); db.close();
    db = await openHarnessStore({ dataDir }); service = makeService(); app = createHttpServer({ service });
    assert.equal((await service.getWorkflow({ sessionId: reviewId })).profile.kind, 'review');
    await service.submit({ sessionId: reviewId, requestId: 'after-restart', text: 'Review the following unchanged scope' });
    await until(async () => (await service.getSession({ sessionId: reviewId })).activity.kind === 'idle');
    assert.equal(readFileSync(join(cwd, 'sample.txt'), 'utf8'), 'dirty original');
  } finally { gate(); await app.close(); await service.close(); db.close(); rmSync(root, { recursive: true, force: true }); }
});
