import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime, type Provider, type ProviderRequest, type ProviderEvent } from '@helmharness/runtime';
import { createCodeModeTools } from '../src/code-mode/index.ts';
import { PermissionManager } from '../src/permissions/index.ts';
import { createCompositeTools, createLocalTools } from '../src/tools/index.ts';
import { openHarnessStore } from '../src/storage/index.ts';

async function fixture(code: string, timeoutMs?: number) {
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-code-mode-'));
  const handle = await openHarnessStore({ dataDir: join(directory, '.data') });
  const session = await handle.store.createSession({ cwd: directory });
  const requests: ProviderRequest[] = [];
  const provider: Provider = {
    id: 'controlled-code-mode',
    async *stream(request): AsyncIterable<ProviderEvent> {
      requests.push(request);
      yield { type: 'turn', usage: null, message: {
        role: 'assistant', content: requests.length === 1 ? '' : 'complete', reasoning: '',
        finishReason: requests.length === 1 ? 'tool_calls' : 'stop',
        toolCalls: requests.length === 1 ? [{ id: 'outer-code', name: 'run_code',
          argumentsJson: JSON.stringify({ code, ...(timeoutMs === undefined ? {} : { timeoutMs }) }) }] : [],
      } };
    },
  };
  const local = createLocalTools({ workspace: directory });
  const runtime = createRuntime({ store: handle.store, provider,
    tools: createCompositeTools([local, createCodeModeTools()]), config: { model: 'fixture' } });
  return { directory, runtime, session, requests, store: handle.store,
    start: () => runtime.submit({ sessionId: session.sessionId, requestId: 'request', text: 'Run controlled program' }),
    async close() { await runtime.close(); await local.close(); handle.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('Plan rejects writes even if a trusted hook grants permission or requests user approval', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-plan-hook-'));
  const dataDir = join(directory, '.data');
  const handle = await openHarnessStore({ dataDir });
  const { sessionId } = await handle.store.createSession({ cwd: directory });
  const permissions = new PermissionManager(dataDir);
  permissions.setMode(sessionId, 'plan');
  const local = createLocalTools({ workspace: directory });
  let proposed = false;
  const runtime = createRuntime({
    store: handle.store, tools: local, permissions: permissions.createRuntimeGate(sessionId),
    hooks: {
      async beforeToolUse({ toolCallId }) {
        return { decision: 'allow', permissionDecision: toolCallId === 'allow' ? 'allow' : 'ask' };
      },
    },
    provider: {
      id: 'controlled-plan-hook',
      async *stream(): AsyncIterable<ProviderEvent> {
        const toolCalls = proposed ? [] : ['allow', 'ask'].map(id => ({
          id, name: 'write_file', argumentsJson: JSON.stringify({ path: id + '.txt', content: 'never' }),
        }));
        proposed = true;
        yield { type: 'turn', usage: null, message: {
          role: 'assistant', content: toolCalls.length ? '' : 'complete', reasoning: '',
          finishReason: toolCalls.length ? 'tool_calls' : 'stop', toolCalls,
        } };
      },
    },
  });
  runtime.subscribe(({ event }) => {
    if (event.type === 'approval.requested') void runtime.resolveApproval({ approvalId: event.approvalId, decision: 'deny' });
  });
  try {
    const run = await runtime.submit({ sessionId, requestId: 'plan', text: 'try writes' });
    assert.equal((await run.done).status, 'completed');
    const events = await handle.store.listEvents({ sessionId });
    assert.equal(events.filter(({ event }) => event.type === 'tool.finished' && event.message.isError &&
      event.message.content.includes('denied by permission policy')).length, 2);
    assert.equal(events.some(({ event }) => event.type === 'approval.requested' || event.type === 'tool.started'), false);
    for (const path of ['allow.txt', 'ask.txt']) assert.equal(existsSync(join(directory, path)), false);
  } finally {
    await runtime.close();
    await local.close();
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('real SQLite/runtime/local file pipeline audits child calls and omits raw bodies from model history', async () => {
  const f = await fixture(`const items = await Promise.all(['a.txt','b.txt'].map(path => tools.read_file({path})));
    return items.map(item => item.content.includes('needle'));`);
  try {
    writeFileSync(join(f.directory, 'a.txt'), 'SECRET_A needle');
    writeFileSync(join(f.directory, 'b.txt'), 'SECRET_B');
    const outcome = await (await f.start()).done;
    assert.equal(outcome.status, 'completed');
    assert.equal(f.requests.length, 2);
    assert.doesNotMatch(JSON.stringify(f.requests[1]?.messages), /SECRET_[AB]/);
    assert.match(JSON.stringify(f.requests[1]?.messages), /\[true,false\]/);
    const events = await f.store.listEvents({ sessionId: f.session.sessionId });
    assert.equal(events.filter(x => x.event.type === 'tool.subcall.started').length, 2);
    const finished = events.filter(x => x.event.type === 'tool.subcall.finished');
    assert.equal(finished.length, 2);
    assert.match(JSON.stringify(finished), /SECRET_A/);
    assert.equal((await f.store.loadSession(f.session.sessionId)).messages.filter(x => x.role === 'tool').length, 1);
  } finally { await f.close(); }
});

test('nested write approval displays exact child input, approves selected effects and persists accurate history', async () => {
  const f = await fixture(`const outcomes = await Promise.all(['yes.txt','no.txt'].map(async path => {
    try { await tools.write_file({path,content:path}); return path + ':written'; }
    catch(error) { return path + ':denied'; }
  })); return outcomes;`);
  try {
    let approvals = 0;
    f.runtime.subscribe(({ event }) => {
      if (event.type !== 'approval.requested') return;
      approvals += 1;
      assert.equal(existsSync(join(f.directory, 'yes.txt')), false);
      assert.equal(existsSync(join(f.directory, 'no.txt')), false);
      const approve = JSON.stringify(event.input).includes('yes.txt');
      void f.runtime.resolveApproval({ approvalId: event.approvalId, decision: approve ? 'approve' : 'deny' });
    });
    assert.equal((await (await f.start()).done).status, 'completed');
    assert.equal(approvals, 2);
    assert.equal(readFileSync(join(f.directory, 'yes.txt'), 'utf8'), 'yes.txt');
    assert.equal(existsSync(join(f.directory, 'no.txt')), false);
    const snapshot = await f.store.loadSession(f.session.sessionId);
    assert.match(JSON.stringify(snapshot.messages), /yes.txt:written/);
    assert.match(JSON.stringify(snapshot.messages), /no.txt:denied/);
    assert.equal((await f.store.listPendingApprovals(f.session.sessionId)).length, 0);
  } finally { await f.close(); }
});

test('code timeout cancels pending child approval and late approval cannot write', async () => {
  const f = await fixture(`await tools.write_file({path:'late.txt',content:'never'})`, 80);
  try {
    let approvalId: string | undefined;
    f.runtime.subscribe(({ event }) => { if (event.type === 'approval.requested') approvalId = event.approvalId; });
    assert.equal((await (await f.start()).done).status, 'completed');
    assert.ok(approvalId);
    assert.equal((await f.store.listPendingApprovals(f.session.sessionId)).length, 0);
    await assert.rejects(f.runtime.resolveApproval({ approvalId, decision: 'approve' }));
    await delay(15);
    assert.equal(existsSync(join(f.directory, 'late.txt')), false);
    const snapshot = await f.store.loadSession(f.session.sessionId);
    assert.match(JSON.stringify(snapshot.messages), /timeout/);
    const events = await f.store.listEvents({ sessionId: f.session.sessionId });
    assert.equal(events.filter(x => x.event.type === 'tool.subcall.started').length, 0);
    assert.equal(events.filter(x => x.event.type === 'tool.subcall.finished').length, 1);
  } finally { await f.close(); }
});

test('nested schema/path validation rejects invalid writes before any approval or side effect', async () => {
  const f = await fixture(`const results = [];
    for (const args of [{path:'x.txt'}, {path:'../escape.txt',content:'never'}]) {
      try { await tools.write_file(args); results.push('bad'); } catch(e) { results.push(e.name); }
    } return results;`);
  try {
    assert.equal((await (await f.start()).done).status, 'completed');
    const events = await f.store.listEvents({ sessionId: f.session.sessionId });
    assert.equal(events.filter(x => x.event.type === 'approval.requested').length, 0);
    assert.equal(events.filter(x => x.event.type === 'tool.subcall.started').length, 0);
    assert.equal(events.filter(x => x.event.type === 'tool.subcall.finished').length, 2);
    assert.match(JSON.stringify(f.requests[1]?.messages), /ToolCallError/);
  } finally { await f.close(); }
});

test('a program cannot catch a durable child-start failure and perform a later write', async () => {
  const f = await fixture(`try { await tools.write_file({path:'first.txt',content:'never'}); } catch(e) {}
    try { await tools.write_file({path:'second.txt',content:'never'}); } catch(e) {}
    return 'pretend success';`);
  try {
    const append = f.store.appendEvent.bind(f.store);
    f.store.appendEvent = async event => {
      if (event.type === 'tool.subcall.started') throw new Error('controlled journal failure');
      return append(event);
    };
    let approvals = 0;
    f.runtime.subscribe(({ event }) => {
      if (event.type !== 'approval.requested') return;
      approvals += 1;
      void f.runtime.resolveApproval({ approvalId: event.approvalId, decision: 'approve' });
    });
    const outcome = await (await f.start()).done;
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error?.code, 'STORE_FAILURE');
    assert.equal(approvals, 1);
    assert.equal(existsSync(join(f.directory, 'first.txt')), false);
    assert.equal(existsSync(join(f.directory, 'second.txt')), false);
    assert.equal(f.requests.length, 1);
  } finally { await f.close(); }
});
