/** Launched only by application-transport.test.ts in a disposable home. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { HarnessService, ServiceInfo, SessionView, SettingsView } from '../../src/service-contract.ts';

const root = realpathSync(process.cwd());
assert.equal(realpathSync(homedir()), root);
assert.equal(realpathSync(tmpdir()), root);
const { createApplication } = await import('../../src/application.ts');
const workspace = join(root, 'workspace');
mkdirSync(join(workspace, '.git'), { recursive: true });
const write = { path: 'result.txt', content: '本地验收\n' };
const output = join(workspace, write.path);
const receipt = 'Wrote ' + Buffer.byteLength(write.content) + ' bytes to ' + write.path;
const key = randomUUID();
const callId = 'fixture_write';
type Submission = Awaited<ReturnType<HarnessService['submit']>>;
type Completion = {
  model: string; stream: boolean;
  tools: Array<{ function: { name: string } }>;
  messages: Array<{ role: string; content: string; tool_call_id?: string }>;
};
let started = 0;
const requests: Completion[] = [];
const upstream = createServer((req, res) => {
  started++;
  let body = '';
  req.setEncoding('utf8');
  req.on('data', part => { body += part; });
  req.on('end', () => {
    assert.ok(req.complete);
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    for (const name of ['openai-organization', 'openai-project', 'x-ambient-fixture', 'api-key']) {
      assert.ok(req.headers[name] === undefined, 'unrelated SDK header sent: ' + name);
    }
    assert.ok(req.headers.authorization === 'Bearer ' + key);
    assert.equal(req.headers['content-type'], 'application/json');
    const request: Completion = JSON.parse(body);
    requests.push(request);
    assert.equal(request.stream, true);
    assert.equal(request.model, 'deepseek-flash');
    if (requests.length >= 3) {
      // Deliberately lose the response only AFTER receipt of the complete POST.
      // Keep counting any unwanted retry, including a replay on a new socket.
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (delta: object, finish_reason: string | null = null) =>
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    if (requests.length === 1) {
      assert.ok(request.tools.some(tool => tool.function.name === 'write_file'));
      const args = JSON.stringify(write);
      frame({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: 'write_file', arguments: args.slice(0, 8) } }] });
      frame({ tool_calls: [{ index: 0, function: { arguments: args.slice(8) } }] });
      frame({}, 'tool_calls');
    } else {
      const last = request.messages.at(-1);
      assert.ok(last?.role === 'tool' && last.tool_call_id === callId);
      assert.equal(last.content, receipt);
      assert.equal(readFileSync(output, 'utf8'), write.content);
      frame({ content: '已确认 ' });
      frame({ content: last.content }, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
});

async function open(baseUrl: string) {
  const authToken = randomUUID();
  const app = await createApplication({
    dataDir: join(root, 'data'), workspace, webRoot: join(root, 'web'), worktreeRoot: join(root, 'worktrees'),
    authToken, instructions: {}, environment: {
      HELMHARNESS_BASE_URL: baseUrl, HELMHARNESS_API_KEY: key, HELMHARNESS_SECRET_STORE: 'file',
    },
  });
  try {
    const origin = await app.listen(0);
    async function api<T>(path: string, payload?: object): Promise<T> {
      const res = await fetch(origin + '/api/' + path, {
        method: payload ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { authorization: 'Bearer ' + authToken, ...(payload ? { 'content-type': 'application/json' } : {}) },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
      assert.equal(res.status, 200, path);
      const text = await res.text();
      assert.ok(!text.includes(key) && !text.includes(authToken));
      return JSON.parse(text);
    }
    const info = await api<ServiceInfo>('info');
    assert.ok(!info.demo && info.configured);
    const settings = await api<SettingsView>('settings');
    assert.equal(settings.credentialSource, 'environment');
    assert.equal(settings.provider.baseUrl, baseUrl);
    async function settle(path: string) {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const view = await api<SessionView>(path);
        if (view.activity.kind === 'idle' || view.approvals.length) return view;
        assert.ok(Date.now() < deadline, 'timed out waiting for approval or completion');
        await delay(20);
      }
    }
    return { api, settle, close: app.close };
  } catch (error) { await app.close(); throw error; }
}

upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
try {
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1';
  const interrupted = { requestId: 'lost', text: '确认第二次回复' };
  let app = await open(baseUrl);
  try {
    const path = 'sessions/' + (await app.api<{ sessionId: string }>('sessions', {})).sessionId;
    const run = await app.api<Submission>(path + '/messages', { requestId: 'write', text: '创建文件' });
    const pending = await app.settle(path);
    assert.equal(started, 1);
    assert.equal(pending.approvals.length, 1);
    const approval = pending.approvals[0]!;
    assert.equal(approval.runId, run.run.runId);
    assert.equal(approval.toolCallId, callId);
    assert.equal(approval.toolName, 'write_file');
    assert.deepEqual(approval.input, write);
    assert.ok(!existsSync(output));
    await app.api('approvals/' + approval.approvalId, { decision: 'approve' });
    const done = await app.settle(path);
    assert.equal(started, 2);
    const reply = done.messages.at(-1);
    assert.ok(reply?.role === 'assistant' && reply.content === '已确认 ' + receipt);
    assert.equal(readFileSync(output, 'utf8'), write.content);
    const failed = await app.api<Submission>(path + '/messages', interrupted);
    const lost = await app.settle(path);
    assert.equal(started, 3);
    assert.equal(requests[2]?.messages.at(-1)?.content, interrupted.text);
    assert.deepEqual(lost.providerWarning, { seq: lost.lastSeq, runId: failed.run.runId, compactionId: null });
    await app.close();
    app = await open(baseUrl);
    const restored = await app.api<SessionView>(path);
    assert.deepEqual(restored.providerWarning, lost.providerWarning);
    assert.deepEqual(restored.messages, lost.messages);
    const duplicate = await app.api<Submission>(path + '/messages', interrupted);
    assert.ok(duplicate.duplicate && duplicate.run.runId === failed.run.runId);
    assert.equal(duplicate.run.status, 'failed');
    assert.equal(duplicate.run.error?.code, 'provider_network');
    const outcome = duplicate.run.error?.details?.['providerOutcome'];
    assert.equal(outcome, 'unknown');
    assert.equal(readFileSync(output, 'utf8'), write.content);
    const writes = restored.messages.filter(m => m.role === 'tool' && m.toolCallId === callId && !m.isError).length;
    await app.close();
    assert.equal(started, requests.length);
    console.log(JSON.stringify({ requests: started, writes, outcome, reopened: true }));
  } finally { await app.close(); }
} finally {
  upstream.closeAllConnections();
  upstream.close();
}
