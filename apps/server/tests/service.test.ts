import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime, ReadIndex, type EvidenceSource, estimateMessagesTokens, estimateTokens, estimateToolDefinitionsTokens, isJsonObject,
  type AssistantMessage, type Provider, type ProviderEvent, type ProviderRequest, type ToolCall } from '@helmharness/runtime';
import { SettingsStore } from '../src/settings.ts';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService, type CreateServiceOptions } from '../src/service.ts';
import type { HarnessService, SessionView } from '../src/service-contract.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { createServiceGoalHost } from '../src/goals/service-host.ts';
import { GoalStore } from '../src/goals/store.ts';
import { HookManager } from '../src/hooks/index.ts';
import { CheckpointManager } from '../src/checkpoints/index.ts';
import { sandboxAvailable } from '../src/execution/index.ts';
import { createLocalTools } from '../src/tools/local-tools.ts';
import { waitUntilDead } from './tool-harness.ts';

type Step = (request: ProviderRequest, signal: AbortSignal) => AsyncIterable<ProviderEvent>;
class ScriptedProvider implements Provider {
  readonly id = 'controlled-service-test';
  readonly requests: ProviderRequest[] = [];
  readonly steps: Step[] = [];
  stream(request: ProviderRequest, { signal }: { signal: AbortSignal }): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    const step = this.steps.shift();
    if (step === undefined) throw new Error('Unexpected model request in controlled test.');
    return step(request, signal);
  }
}
function response(content: string, toolCalls: readonly ToolCall[] = []): Step {
  return async function* () {
    if (content) yield { type: 'content', delta: content };
    const message: AssistantMessage = {
      role: 'assistant', content, reasoning: 'controlled reasoning', toolCalls,
      finishReason: toolCalls.length ? 'tool_calls' : 'stop',
    };
    yield { type: 'turn', message, usage: null };
  };
}
async function until(service: HarnessService, sessionId: string, condition: (view: SessionView) => boolean | Promise<boolean>, timeoutMs = 1500): Promise<SessionView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // A busy event loop can resume a pending poll after the deadline. Observe
    // the completed projection before deciding whether another wait is allowed.
    const view = await service.getSession({ sessionId });
    if (await condition(view)) return view;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for service projection.');
    await delay(5);
  }
}
async function fixture(overrides: Partial<CreateServiceOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'helmharness-service-'));
  const dataDir = join(directory, '.data');
  const db = await openHarnessStore({ dataDir });
  const settings = new SettingsStore({ dataDir, environment: {
    HELMHARNESS_API_KEY: 'fixture-key', HELMHARNESS_BASE_URL: 'https://first.example',
  } });
  const provider = new ScriptedProvider();
  const service = createHarnessService({
    store: db.store, settings, dataDir, defaultWorkspace: directory,
    providerFactory: () => provider, ...overrides,
  });
  return { service, provider, directory, dataDir, db, async close() {
    await service.close(); db.close(); rmSync(directory, { recursive: true, force: true });
  } };
}

function fileCall(id: string, name: string, path: string): ToolCall {
  const args = name === 'write_file' ? { path, content: 'saved' } : { path };
  return { id, name, argumentsJson: JSON.stringify(args) };
}

test('HTTP publishes a skill selection only for a new accepted prompt or correction', async () => {
  const f = await fixture();
  const app = createHttpServer({ service: f.service });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    for (const name of ['alpha', 'beta', 'other']) {
      const dir = join(f.directory, '.agents', 'skills', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: test skill\n---\nINSTRUCTION_' + name);
    }
    const { sessionId } = await f.service.createSession({});
    const active = async () => (await f.service.getInstructions({ sessionId })).activatedSkills.map(s => s.name);
    const post = (requestId: string, skills: string[], options: { runId?: string; attachments?: string[] } = {}) =>
      app.inject({ method: 'POST', url: '/api/sessions/' + sessionId + (options.runId ? '/steer' : '/messages'),
        payload: { requestId, text: 'hello', skills, ...options } });
    assert.equal((await post('bad-file', ['alpha'], { attachments: ['missing'] })).statusCode, 409);
    assert.deepEqual(await active(), []);
    assert.equal((await post('bad-skill', ['alpha', 'missing'])).statusCode, 400);
    assert.deepEqual(await active(), []);
    f.provider.steps.push(async function* (request, signal) {
      await gate;
      yield* response('first')(request, signal);
    }, response('second'));
    const first = await post('original', ['alpha', 'alpha']);
    assert.equal(first.statusCode, 200, first.body);
    const { run } = first.json<{ run: { runId: string } }>();
    await until(f.service, sessionId, () => f.provider.requests.length === 1, 5000);
    assert.match(f.provider.requests[0]!.instructions, /INSTRUCTION_alpha/u);
    assert.equal((await post('busy', ['other'])).statusCode, 409);
    assert.equal((await post('original', ['other'])).json().duplicate, true);
    assert.equal((await post('late', ['other'], { runId: 'old' })).statusCode, 409);
    assert.deepEqual(await active(), ['alpha']);
    assert.equal((await post('fix', ['beta'], { runId: run.runId })).statusCode, 200);
    assert.equal((await post('fix', ['other'], { runId: run.runId })).json().duplicate, true);
    assert.deepEqual(await active(), ['alpha', 'beta']);
    release();
    await until(f.service, sessionId, view => view.activity.kind === 'idle', 5000);
    assert.match(f.provider.requests.at(-1)!.instructions, /INSTRUCTION_beta/u);
    assert.equal((await post('original', ['other'])).json().duplicate, true);
    assert.deepEqual(await active(), ['alpha', 'beta']);
  } finally { release(); await app.close(); await f.close(); }
});

async function pendingWrite() {
  const f = await fixture();
  try {
    const { sessionId } = await f.service.createSession({});
    f.provider.steps.push(response('', [fileCall('pending', 'write_file', 'out.txt')]), response('Checked.'));
    await f.service.submit({ sessionId, requestId: 'decide', text: 'Write the file.' });
    const view = await until(f.service, sessionId, v => v.approvals.length === 1, 5000);
    const approvalId = view.approvals[0]!.approvalId;
    const done = () => until(f.service, sessionId, v => v.activity.kind === 'idle', 5000);
    const policy = () => f.service.getPermissions({ sessionId });
    return { ...f, approvalId, sessionId, done, policy, path: join(f.directory, 'out.txt') };
  } catch (error) {
    await f.close();
    throw error;
  }
}

for (const decision of ['approve_session', 'approve_rule'] as const) {
  test('service losing ' + decision + ' cannot grant a rule after a racing denial', async t => {
    const f = await pendingWrite();
    t.after(() => f.close());
    const { service, approvalId } = f;
    const before = await f.policy();
    const [denied, grant] = await Promise.allSettled([
      service.approve({ approvalId, decision: 'deny' }),
      service.approve({ approvalId, decision }),
    ]);
    assert.equal(denied.status, 'fulfilled');
    assert.equal(grant.status, 'rejected');
    await f.done();
    assert.equal(existsSync(f.path), false);
    assert.deepEqual(await f.policy(), before);
    assert.equal(existsSync(join(f.dataDir, 'permissions-v1.json')), false);
  });
}

test('service invalid rule requests leave approval available for a valid decision', async t => {
  const f = await pendingWrite();
  t.after(() => f.close());
  const { service, approvalId, sessionId } = f;
  const before = await f.policy();
  await assert.rejects(service.approve({ approvalId, decision: 'approve_rule', rulePattern: 'p'.repeat(513) }));
  assert.equal((await service.getSession({ sessionId })).approvals[0]?.approvalId, approvalId);
  assert.deepEqual(await f.policy(), before);
  await service.approve({ approvalId, decision: 'approve_session', rulePattern: 'out.txt' });
  await f.done();
  assert.equal(readFileSync(f.path, 'utf8'), 'saved');
  assert.equal((await f.policy()).sessionRules[0]?.pattern, 'out.txt');
});

for (const revoke of ['plan', 'deny'] as const) {
  test('service rechecks ' + revoke + ' before granting a rule for a pending approval', async t => {
    const f = await pendingWrite();
    t.after(() => f.close());
    const { sessionId, approvalId, service } = f;
    const current = await service.updatePermissions(revoke === 'plan'
      ? { sessionId, mode: 'plan' }
      : { sessionId, addRule: { effect: 'deny', scope: 'session', tool: 'write_file' } });
    await assert.rejects(service.approve({ approvalId, decision: 'approve_rule' }));
    const final = await f.done();
    assert.ok(final.messages.some(m => m.role === 'tool' && m.toolCallId === 'pending' && m.isError));
    assert.equal(existsSync(f.path), false);
    assert.deepEqual(await f.policy(), current);
  });
}

test('service rule publication failure closes the approval without executing the tool', async t => {
  const f = await pendingWrite();
  t.after(() => f.close());
  const before = await f.policy();
  mkdirSync(join(f.dataDir, 'permissions-v1.json'));
  await assert.rejects(f.service.approve({ approvalId: f.approvalId, decision: 'approve_rule' }));
  const final = await f.done();
  assert.deepEqual(final.approvals, []);
  assert.ok(final.messages.some(m => m.role === 'tool' && m.toolCallId === 'pending' && m.isError));
  assert.equal(existsSync(f.path), false);
  assert.deepEqual(await f.policy(), before);
});

test('service file grants publish only the snapshot, reject other routes and retain write approval', async () => {
  const read = [...Array.from({ length: 120 }, (_, i) => 'catalog/page-' + i + '.csv'), 'input.csv'];
  const fileGrants = { read: [...read], write: ['out.txt'] };
  const f = await fixture({ fileGrants });
  try {
    fileGrants.read.push('unlisted.txt');
    fileGrants.write.length = 0;
    writeFileSync(join(f.directory, 'input.csv'), 'visible');
    writeFileSync(join(f.directory, 'unlisted.txt'), 'hidden-marker');
    const { sessionId } = await f.service.createSession({});
    f.provider.steps.push(response('', [
      fileCall('read', 'read_file', 'input.csv'),
      fileCall('other', 'read_file', 'unlisted.txt'),
      fileCall('wrong-direction', 'write_file', 'input.csv'),
      { id: 'nested', name: 'run_code', argumentsJson: '{}' },
    ]), response('', [fileCall('write', 'write_file', 'out.txt')]), response('Finished.'));
    await f.service.submit({ sessionId, requestId: 'session-grants', text: 'Read and save.' });
    const pending = await until(f.service, sessionId, view => view.approvals.length === 1);
    const tools = f.provider.requests[0]!.tools;
    assert.deepEqual(tools.map(t => t.name), ['read_file', 'write_file']);
    const paths = tools.map(t => {
      const properties = t.inputSchema['properties'];
      assert.ok(isJsonObject(properties) && isJsonObject(properties['path']));
      return properties['path']['enum'];
    });
    assert.deepEqual(paths, [read, ['out.txt']]);
    assert.equal(existsSync(join(f.directory, 'out.txt')), false);
    await f.service.approve({ approvalId: pending.approvals[0]!.approvalId, decision: 'approve' });
    const final = await until(f.service, sessionId, view => view.activity.kind === 'idle');
    const results = final.messages.filter(m => m.role === 'tool');
    assert.equal(results.length, 5);
    assert.deepEqual(Object.fromEntries(results.map(r => [r.toolCallId, r.isError])), {
      read: false, other: true, 'wrong-direction': true, nested: true, write: false,
    });
    assert.ok(f.provider.requests[1]?.messages.some(m => m.role === 'tool'
      && m.toolCallId === 'read' && m.content === 'input.csv — lines 1-1 of 1\nvisible'));
    assert.ok(!JSON.stringify(f.provider.requests).includes('hidden-marker'));
    assert.equal(readFileSync(join(f.directory, 'input.csv'), 'utf8'), 'visible');
    assert.equal(readFileSync(join(f.directory, 'out.txt'), 'utf8'), 'saved');
    assert.equal(f.service.checkpoints.listCheckpoints(sessionId, f.directory).length, 1);
  } finally { await f.close(); }
});

test('service file grants cannot override plan mode, host gates or an approval-time revocation', async () => {
  let authorized = true;
  let available = true;
  const f = await fixture({ fileGrants: { read: ['input.csv'], write: ['out.txt'] },
    toolAllowlist: ['write_file', 'shell'], toolAvailable: name => name !== 'write_file' || available,
    toolInputAllowed: () => authorized });
  try {
    const { sessionId } = await f.service.createSession({});
    for (const step of ['revoke', 'denied', 'unavailable', 'plan']) {
      available = step !== 'unavailable';
      authorized = step !== 'denied';
      if (step === 'plan') {
        await f.service.updatePermissions({ sessionId, mode: 'plan' });
      }
      f.provider.steps.push(response('', [fileCall(step, 'write_file', 'out.txt')]), response('Checked.'));
      await f.service.submit({ sessionId, requestId: step, text: 'Check the output.' });
      if (step === 'revoke') {
        const pending = await until(f.service, sessionId, view => view.approvals.length === 1);
        authorized = false;
        await f.service.approve({ approvalId: pending.approvals[0]!.approvalId, decision: 'approve' });
      }
      const final = await until(f.service, sessionId, view => view.activity.kind === 'idle');
      assert.ok(final.messages.some(m => m.role === 'tool' && m.toolCallId === step && m.isError));
      assert.deepEqual(f.provider.requests.at(-1)?.tools.map(t => t.name), available ? ['write_file'] : []);
      assert.equal(existsSync(join(f.directory, 'out.txt')), false);
    }
  } finally { await f.close(); }
});

test('service file grants check effective paths even when an allow hook rewrites validated arguments', async t => {
  const rewrite = t.mock.method(HookManager.prototype, 'createRuntimeHooks', () => ({
    beforeToolUse: async () => ({ decision: 'allow', permissionDecision: 'allow',
      updatedInput: { path: 'unlisted.txt', content: 'rewrite' } }),
  }));
  const f = await fixture({ fileGrants: { read: [], write: ['out.txt'] } });
  try {
    const { sessionId } = await f.service.createSession({});
    f.provider.steps.push(response('', [fileCall('hook-write', 'write_file', 'out.txt')]), response('Checked.'));
    await f.service.submit({ sessionId, requestId: 'grant-hook', text: 'Check output.' });
    const final = await until(f.service, sessionId, view => view.activity.kind === 'idle');
    assert.equal(rewrite.mock.callCount(), 1);
    // The effective path now fails the published grant enum before the
    // local adapter's independent file-grant check can run.
    const receipt = final.messages.find(m => m.role === 'tool' && m.toolCallId === 'hook-write');
    assert.ok(receipt?.role === 'tool' && receipt.isError);
    assert.match(receipt.content, /PreToolUse hook.*schema of "write_file".*\/path must be equal to one of the allowed values/);
    assert.doesNotMatch(receipt.content, /unlisted\.txt/);
    const events = await f.db.store.listEvents({ sessionId });
    assert.equal(events.some(({ event }) => event.type === 'approval.requested' || event.type === 'tool.started'), false);
    assert.equal(f.service.checkpoints.listCheckpoints(sessionId, f.directory).length, 0);
    assert.equal(existsSync(join(f.directory, 'unlisted.txt')), false);
    assert.equal(existsSync(join(f.directory, 'out.txt')), false);
  } finally { await f.close(); }
});

test('a write approval cannot replace a file saved or created while pending', async () => {
  const f = await fixture();
  try {
    for (const existed of [false, true]) {
      const { sessionId } = await f.service.createSession({});
      const path = existed ? 'existing.txt' : 'new.txt';
      const target = join(f.directory, path);
      if (existed) writeFileSync(target, 'original');
      f.provider.steps.push(response('', [fileCall('write', 'write_file', path)]), response('Stopped.'));
      await f.service.submit({ sessionId, requestId: 'save-' + path, text: 'Save.' });
      const pending = await until(f.service, sessionId, view => view.approvals.length === 1, 8000);
      writeFileSync(target, 'saved by user');
      await f.service.approve({ approvalId: pending.approvals[0]!.approvalId, decision: 'approve' });
      const final = await until(f.service, sessionId, view => view.activity.kind === 'idle', 8000);
      assert.equal(readFileSync(target, 'utf8'), 'saved by user');
      assert.ok(final.messages.some(m => m.role === 'tool' && m.isError && /changed/i.test(m.content)));
      assert.deepEqual(f.service.checkpoints.listCheckpoints(sessionId, f.directory), []);
      assert.ok(!JSON.stringify(f.provider.requests).includes('saved by user'));
    }
  } finally { await f.close(); }
});

test('service file grants check an approval-time hard link before checkpoint capture', async t => {
  const capture = t.mock.method(CheckpointManager.prototype, 'captureBefore');
  const f = await fixture({ fileGrants: { read: [], write: ['out.txt'] } });
  try {
    const { sessionId } = await f.service.createSession({});
    const source = join(f.directory, 'unlisted.txt'), target = join(f.directory, 'out.txt');
    writeFileSync(source, 'must stay local');
    f.provider.steps.push(response('', [fileCall('write', 'write_file', 'out.txt')]), response('Stopped.'));
    await f.service.submit({ sessionId, requestId: 'grant-link', text: 'Save.' });
    const pending = await until(f.service, sessionId, view => view.approvals.length === 1);
    linkSync(source, target);
    await f.service.approve({ approvalId: pending.approvals[0]!.approvalId, decision: 'approve' });
    const final = await until(f.service, sessionId, view => view.activity.kind === 'idle');
    assert.ok(final.messages.some(m => m.role === 'tool' && m.isError && m.content.includes('single link')));
    assert.equal(capture.mock.callCount(), 0);
    assert.equal(readFileSync(target, 'utf8'), 'must stay local');
    assert.ok(!JSON.stringify(f.provider.requests).includes('must stay local'));
  } finally { await f.close(); }
});

test('reopening with a protected source or narrower file grants revokes historical locations and lines despite a version grant', async () => {
  const sessionId = 'evidence-reopen', path = 'source.csv', text = 'X72 historical-marker\n' + 'unrelated\n'.repeat(64);
  const version = createHash('sha256').update(text).digest('hex');
  const readEvidence = { index: new ReadIndex(sessionId), authorize: (s: EvidenceSource) =>
    s.sessionId === sessionId && (s.path === path ? s.sha256 === version : s.path === 'request.txt' &&
      s.sha256 === createHash('sha256').update('Check X72\n').digest('hex')) };
  const options: Partial<CreateServiceOptions> = {
    readEvidence, instructions: { userInstructionFiles: [], userSkillDirectories: [] },
    toolAllowlist: ['read_file'], runtimeConfig: {
      compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 0 },
    },
  };
  const read = (id: string, filename: string) => response('', [{
    id, name: 'read_file', argumentsJson: JSON.stringify({ path: filename }),
  }]);
  const f = await fixture(options);
  try {
    writeFileSync(join(f.directory, path), text);
    writeFileSync(join(f.directory, 'request.txt'), 'Check X72\n');
    await f.service.createSession({ sessionId });
    f.provider.steps.push(read('initial', path), response('First stage'), response('Incomplete note'));
    await f.service.submit({ sessionId, requestId: 'first', text: 'Examine the original.' });
    await until(f.service, sessionId, view => view.activity.kind === 'idle');
    assert.ok(JSON.stringify(f.provider.requests[1]).includes('historical-marker'));
    await f.service.compact({ sessionId, requestId: 'compact' });
    await until(f.service, sessionId, view => view.activity.kind === 'idle' && !!view.checkpoint);
    await f.service.close();
    f.db.close();
    for (const restriction of ['protected', 'unlisted', 'none']) {
      const restricted = restriction !== 'none';
      const db = await openHarnessStore({ dataDir: f.dataDir });
      const provider = new ScriptedProvider();
      const next = createHarnessService({
        store: db.store, dataDir: f.dataDir, defaultWorkspace: f.directory,
        settings: new SettingsStore({ dataDir: f.dataDir, environment: {} }),
        providerFactory: () => provider, ...options,
        protectedPaths: restriction === 'protected' ? [join(f.directory, path)] : [],
        ...(restriction === 'unlisted' ? { fileGrants: { read: ['request.txt'], write: [] } } : {}),
      });
      try {
        provider.steps.push(read('current-' + restriction, 'request.txt'), response('Finished'));
        await next.submit({ sessionId, requestId: 'resume-' + restriction, text: 'Verify X72' });
        await until(next, sessionId, view => view.activity.kind === 'idle');
        assert.equal(provider.requests.length, 2);
        assert.equal(JSON.stringify(provider.requests[0]?.messages).includes(path), !restricted);
        assert.equal(JSON.stringify(provider.requests[1]?.messages).includes('historical-marker'), !restricted);
      } finally { await next.close(); db.close(); }
    }
  } finally { await f.close(); }
});

test('real service discovers scoped rules, activates skills and retains them across provider replacement and compaction', async () => {
  const userDirectory = mkdtempSync(join(tmpdir(), 'helmharness-user-instructions-'));
  const userRules = join(userDirectory, 'AGENTS.md');
  const skillRoot = join(userDirectory, 'skills');
  const skillDirectory = join(skillRoot, 'source-check');
  mkdirSync(skillDirectory, { recursive: true });
  writeFileSync(userRules, 'USER_RULE: verify the result.');
  writeFileSync(join(skillDirectory, 'SKILL.md'),
    '---\nname: source-check\ndescription: Verify source evidence.\n---\nACTIVE_BODY_CANARY: check original sources.');
  const f = await fixture({
    instructions: { userInstructionFiles: [userRules], userSkillDirectories: [skillRoot] },
    runtimeConfig: { compaction: { minPrefixTokens: 1, targetRecentTokens: 1, minRecentMessages: 2 } },
  });
  try {
    mkdirSync(join(f.directory, '.git'));
    mkdirSync(join(f.directory, 'nested'));
    writeFileSync(join(f.directory, 'AGENTS.md'), 'ROOT_RULE: keep the artifact.');
    writeFileSync(join(f.directory, 'nested', 'AGENTS.md'), 'NESTED_RULE: inspect the nested output.');
    const { sessionId } = await f.service.createSession({ cwd: join(f.directory, 'nested') });
    f.provider.steps.push(response('', [{ id: 'load-skill', name: 'skill', argumentsJson: '{"name":"source-check"}' }]), response('Sources inspected.'));
    await f.service.submit({ sessionId, requestId: 'activate', text: 'Use source-check.' });
    await until(f.service, sessionId, view => view.activity.kind === 'idle');
    const first = f.provider.requests[0];
    assert.ok(first?.instructions.includes('USER_RULE'));
    assert.ok(first?.instructions.includes('ROOT_RULE'));
    assert.ok(first?.instructions.includes('NESTED_RULE'));
    assert.ok(first?.instructions.includes('source-check (user)'));
    assert.ok(!first?.instructions.includes('ACTIVE_BODY_CANARY'));
    assert.ok(f.provider.requests[1]?.instructions.includes('ACTIVE_BODY_CANARY'));
    assert.equal(JSON.stringify(f.provider.requests[1]).split('ACTIVE_BODY_CANARY').length - 1, 1);
    const activatedView = await f.service.getSession({ sessionId });
    assert.ok(activatedView.messages.every(message => message.role !== 'tool' || !message.content.includes('ACTIVE_BODY_CANARY')));

    f.service.updateSettings({ provider: { model: 'changed-fixture-model' } });
    f.provider.steps.push(response('Continued with the new provider settings.'));
    await f.service.submit({ sessionId, requestId: 'new-provider', text: 'Continue.' });
    await until(f.service, sessionId, view => view.activity.kind === 'idle');
    assert.equal(f.provider.requests.at(-1)?.model, 'changed-fixture-model');
    assert.ok(f.provider.requests.at(-1)?.instructions.includes('ACTIVE_BODY_CANARY'));

    f.provider.steps.push(response('Summary: source-check is active; sources were inspected.'));
    await f.service.compact({ sessionId, requestId: 'compact-skills' });
    const compacted = await until(f.service, sessionId, view => view.activity.kind === 'idle');
    assert.ok(compacted.checkpoint);
    f.provider.steps.push(response('Continued after compaction.'));
    await f.service.submit({ sessionId, requestId: 'after-compaction', text: 'Continue again.' });
    const continued = await until(f.service, sessionId, view => view.activity.kind === 'idle');
    assert.ok(f.provider.requests.at(-1)?.instructions.includes('ACTIVE_BODY_CANARY'));
    assert.ok(continued.messages.every(message => message.role !== 'user' || !message.content.includes('USER_RULE')));

    const other = await f.service.createSession({ cwd: join(f.directory, 'nested') });
    f.provider.steps.push(response('', [
      { id: 'failed-future', name: 'skill', argumentsJson: '{"name":"future-skill"}' },
      { id: 'resource-only', name: 'skill', argumentsJson: '{"name":"source-check","resource":"SKILL.md"}' },
    ]), response('A fresh session.'));
    await f.service.submit({ sessionId: other.sessionId, requestId: 'fresh', text: 'Read the catalog.' });
    await until(f.service, other.sessionId, view => view.activity.kind === 'idle');
    assert.ok(f.provider.requests.at(-1)?.instructions.includes('source-check (user)'));
    assert.ok(!f.provider.requests.at(-1)?.instructions.includes('ACTIVE_BODY_CANARY'));

    const futureSkill = join(skillRoot, 'future-skill');
    mkdirSync(futureSkill);
    writeFileSync(join(futureSkill, 'SKILL.md'),
      '---\nname: future-skill\ndescription: Available after restart.\n---\nFUTURE_BODY_CANARY: do not activate from an earlier failed call.');

    await f.service.close();
    f.db.close();
    const reopened = await openHarnessStore({ dataDir: f.dataDir });
    const provider = new ScriptedProvider();
    const restarted = createHarnessService({
      store: reopened.store, settings: new SettingsStore({ dataDir: f.dataDir, environment: {} }),
      dataDir: f.dataDir, defaultWorkspace: f.directory, providerFactory: () => provider,
      instructions: { userInstructionFiles: [userRules], userSkillDirectories: [skillRoot] },
    });
    try {
      provider.steps.push(response('Restored after a service restart.'));
      await restarted.submit({ sessionId, requestId: 'restart', text: 'Resume the task.' });
      await until(restarted, sessionId, view => view.activity.kind === 'idle');
      assert.ok(provider.requests[0]?.instructions.includes('ACTIVE_BODY_CANARY'));
      assert.equal(provider.requests[0]?.messages[0]?.role, 'system');
      provider.steps.push(response('Resource-only and failed activations remain inactive.'));
      await restarted.submit({ sessionId: other.sessionId, requestId: 'restart-fresh', text: 'Resume this session.' });
      await until(restarted, other.sessionId, view => view.activity.kind === 'idle');
      assert.ok(provider.requests.at(-1)?.instructions.includes('future-skill (user)'));
      assert.ok(!provider.requests.at(-1)?.instructions.includes('ACTIVE_BODY_CANARY'));
      assert.ok(!provider.requests.at(-1)?.instructions.includes('FUTURE_BODY_CANARY'));
    } finally { await restarted.close(); reopened.close(); }
  } finally {
    await f.close();
    rmSync(userDirectory, { recursive: true, force: true });
  }
});

test('service executes approved file tool, pairs its result, deduplicates and restores SQLite history', async () => {
  const f = await fixture();
  try {
    const session = await f.service.createSession({ title: 'Actual tool' });
    const id = session.sessionId;
    const records: number[] = [];
    f.service.subscribe(notification => { if (notification.kind === 'event') records.push(notification.record.seq); });
    f.provider.steps.push(response('', [{ id: 'write-1', name: 'write_file', argumentsJson: JSON.stringify({ path: 'result.txt', content: 'real approved result' }) }]), response('Saved.'));
    const input = { sessionId: id, requestId: 'request-1', text: 'Write result.txt' };
    const first = await f.service.submit(input);
    const duplicate = await f.service.submit(input);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.run.runId, first.run.runId);
    const pending = await until(f.service, id, view => view.approvals.length === 1);
    assert.equal(existsSync(join(f.directory, 'result.txt')), false);
    const approval = pending.approvals[0]; assert.ok(approval);
    await f.service.approve({ approvalId: approval.approvalId, decision: 'approve' });
    const final = await until(f.service, id, view => view.activity.kind === 'idle');
    assert.equal(readFileSync(join(f.directory, 'result.txt'), 'utf8'), 'real approved result');
    assert.equal(final.messages.filter(message => message.role === 'tool').length, 1);
    const journal = await f.service.events({ sessionId: id });
    assert.equal(final.lastSeq, journal.at(-1)?.seq);
    assert.deepEqual(await f.service.events({ sessionId: id, afterSeq: final.lastSeq }), []);
    const user = journal.find(record => record.event.type === 'message.user')?.event;
    const assistant = journal.find(record => record.event.type === 'message.assistant')?.event;
    assert.equal(user?.type === 'message.user' ? user.requestId : null, 'request-1');
    assert.equal(assistant?.type === 'message.assistant' ? assistant.model : null, 'deepseek-flash');
    assert.equal(assistant?.type === 'message.assistant' ? assistant.providerId : null, 'controlled-service-test');
    assert.equal(f.provider.requests[1]?.messages.some(message => message.role === 'tool' && message.toolCallId === 'write-1'), true);
    assert.deepEqual(records, [...new Set(records)].sort((a, b) => a - b));
    await f.service.close(); f.db.close();
    const reopened = await openHarnessStore({ dataDir: f.dataDir });
    try { assert.deepEqual((await reopened.store.loadSession(id)).messages, final.messages); }
    finally { reopened.close(); }
  } finally { await f.close(); }
});

test('admitted session tasks survive runtime and provider replacement until the session registry closes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'helmharness-runtime-tasks-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const db = await openHarnessStore({ dataDir: join(root, 'data') });
  const tools = createLocalTools({ workspace });
  const firstProvider = new ScriptedProvider();
  const nextProvider = new ScriptedProvider();
  const first = createRuntime({ store: db.store, provider: firstProvider, tools, config: { model: 'first' } });
  let next: ReturnType<typeof createRuntime> | undefined;
  try {
    const { sessionId } = await db.store.createSession({ cwd: workspace });
    firstProvider.steps.push(
      response('', [{ id: 'start', name: 'task_start', argumentsJson: '{"command":"sleep 30"}' }]), response('Started.'),
    );
    let approvals = 0;
    first.subscribe(({ event }) => {
      if (event.type === 'approval.requested') {
        approvals++;
        void first.resolveApproval({ approvalId: event.approvalId, decision: 'approve' });
      }
    });
    const started = await first.submit({ sessionId, requestId: 'start', text: 'Start the task.' });
    assert.equal((await started.done).status, 'completed');
    assert.equal(approvals, 1);
    const tasks = tools.tasks.list();
    assert.equal(tasks.length, 1);
    const task = tasks[0]!;
    const pid = task.pid;
    assert.ok(pid !== null && pid > 0);
    await first.close();
    assert.doesNotThrow(() => process.kill(pid, 0));
    next = createRuntime({ store: db.store, provider: nextProvider, tools, config: { model: 'next' } });
    nextProvider.steps.push(response('', [{ id: 'list', name: 'task_list', argumentsJson: '{}' }]), response('Listed.'));
    const listed = await next.submit({ sessionId, requestId: 'list', text: 'Inspect the task.' });
    assert.equal((await listed.done).status, 'completed');
    assert.equal(firstProvider.requests[0]?.model, 'first');
    assert.equal(nextProvider.requests[0]?.model, 'next');
    const result = nextProvider.requests[1]?.messages.find(message => message.role === 'tool' && message.toolCallId === 'list');
    assert.ok(result?.role === 'tool' && !result.isError && result.content.includes(task.id));
    assert.doesNotThrow(() => process.kill(pid, 0));
    await next.close();
    await tools.close();
    assert.equal(await waitUntilDead(pid), true);
  } finally {
    await first.close(); await next?.close(); await tools.close(); db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('protected service tasks respect OS admission, survive provider replacement when admitted and terminate at close', async () => {
  const f = await fixture();
  try {
    const { sessionId } = await f.service.createSession({});
    const admitted = sandboxAvailable();
    const command = admitted ? 'sleep 30' : 'echo unexpected > denied-marker';
    f.provider.steps.push(response('', [{ id: 'background-start', name: 'task_start', argumentsJson: JSON.stringify({ command }) }]), response('Checked.'));
    await f.service.submit({ sessionId, requestId: 'start-background', text: 'Start the background task.' });
    const first = await until(f.service, sessionId, view => view.approvals.length > 0 || view.activity.kind === 'idle');
    assert.equal(first.approvals.length, admitted ? 1 : 0);
    if (admitted) {
      const approval = first.approvals[0]; assert.ok(approval);
      await f.service.approve({ approvalId: approval.approvalId, decision: 'approve' });
    }
    const started = await until(f.service, sessionId, view => view.activity.kind === 'idle');
    const result = started.messages.find(message => message.role === 'tool' && message.toolCallId === 'background-start');
    assert.ok(result?.role === 'tool');
    const pidMatch = /pid=(\d+)/.exec(result.content);
    const taskMatch = /task_(?:[a-f0-9-]+)/.exec(result.content);
    if (admitted) {
      assert.equal(result.isError, false);
      assert.ok(pidMatch?.[1]); assert.ok(taskMatch?.[0]);
      assert.doesNotThrow(() => process.kill(Number(pidMatch[1]), 0));
    } else {
      assert.equal(result.isError, true);
      assert.match(result.content, /rejected before execution: unknown tool "task_start"/u);
      assert.equal(pidMatch, null);
      assert.equal(taskMatch, null);
      assert.equal(existsSync(join(f.directory, 'denied-marker')), false);
      assert.deepEqual(await f.service.listSessionTasks({ sessionId }), []);
    }

    f.service.updateSettings({ provider: { model: 'changed-task-provider' } });
    f.provider.steps.push(response('', [{ id: 'background-list', name: 'task_list', argumentsJson: '{}' }]), response('Checked.'));
    await f.service.submit({ sessionId, requestId: 'inspect-background', text: 'Inspect the task after switching models.' });
    const listed = await until(f.service, sessionId, view => view.activity.kind === 'idle');
    const listResult = listed.messages.find(message => message.role === 'tool' && message.toolCallId === 'background-list');
    assert.equal(f.provider.requests.at(-1)?.model, 'changed-task-provider');
    assert.ok(listResult?.role === 'tool');
    for (const request of f.provider.requests) {
      const offered = new Set(request.tools.map(tool => tool.name));
      assert.ok(offered.has('write_file') && offered.has('read_file'));
      for (const name of ['shell', 'task_start', 'task_wait', 'task_read', 'task_input', 'task_resize', 'task_list', 'task_stop']) {
        assert.equal(offered.has(name), admitted, name);
      }
    }
    if (admitted) {
      assert.equal(listResult.isError, false);
      assert.ok(taskMatch && listResult.content.includes(taskMatch[0]));
    } else {
      assert.equal(listResult.isError, true);
      assert.match(listResult.content, /rejected before execution: unknown tool "task_list"/u);
      assert.deepEqual(await f.service.listSessionTasks({ sessionId }), []);
    }
    await f.service.close();
    if (admitted) {
      assert.ok(pidMatch?.[1]);
      assert.throws(() => process.kill(Number(pidMatch[1]), 0), { code: 'ESRCH' });
    }
  } finally { await f.close(); }
});

test('real service advertises semantic navigation and returns a cross-file definition through its tool loop', async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }));
    writeFileSync(join(f.directory, 'types.ts'), 'export function greet(name: string) { return "Hello " + name; }\n');
    writeFileSync(join(f.directory, 'main.ts'), "import { greet } from './types';\nconsole.log(greet('World'));\n");
    const { sessionId } = await f.service.createSession({});
    f.provider.steps.push(response('', [{ id: 'definition', name: 'lsp_definition',
      argumentsJson: JSON.stringify({ path: 'main.ts', line: 1, character: 14 }) }]), response('Definition found.'));
    await f.service.submit({ sessionId, requestId: 'navigate', text: 'Find the definition of greet.' });
    const finished = await until(f.service, sessionId, view => view.activity.kind === 'idle', 30_000);
    assert.ok(f.provider.requests[0]?.tools.some(tool => tool.name === 'lsp_definition'));
    const result = finished.messages.find(message => message.role === 'tool' && message.toolCallId === 'definition');
    assert.ok(result?.role === 'tool');
    assert.equal(result.isError, false);
    assert.match(result.content, /types\.ts/);
    assert.match(result.content, /export function greet/);
    assert.equal(finished.approvals.length, 0);
  } finally { await f.close(); }
});

test('service web tools follow configured endpoints and never send a new-origin key through an old approval', async () => {
  const requests: { name: string; authorization: string | undefined }[] = [];
  async function api(name: string) {
    const server = createServer((request, reply) => {
      requests.push({ name, authorization: request.headers.authorization });
      request.resume();
      reply.writeHead(200, { 'content-type': 'application/json' });
      reply.end(JSON.stringify({ results: [{ title: name + ' source', url: 'https://source.example/' + name, snippet: 'Local fixture result.' }] }));
    });
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    assert.ok(address !== null && typeof address !== 'string');
    return { origin: 'http://127.0.0.1:' + address.port, async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } };
  }
  const a = await api('A');
  const b = await api('B');
  const f = await fixture();
  try {
    f.service.updateSettings({ provider: { baseUrl: a.origin }, apiKey: 'fixture-A-key' });
    const { sessionId } = await f.service.createSession({});
    async function search(id: string, beforeApproval?: () => void) {
      f.provider.steps.push(response('', [{ id, name: 'web_search', argumentsJson: '{"query":"local fixture","count":1}' }]), response('Search checked.'));
      await f.service.submit({ sessionId, requestId: id, text: 'Search local evidence.' });
      const waiting = await until(f.service, sessionId, view => view.approvals.length === 1);
      assert.ok(waiting.approvals[0]);
      beforeApproval?.();
      await f.service.approve({ approvalId: waiting.approvals[0].approvalId, decision: 'approve' });
      const view = await until(f.service, sessionId, view => view.activity.kind === 'idle');
      const result = view.messages.find(message => message.role === 'tool' && message.toolCallId === id);
      assert.ok(result?.role === 'tool');
      return result;
    }
    const first = await search('search-A');
    assert.equal(first.isError, false);
    assert.match(first.content, /A source/);
    assert.ok(first.structuredContent);
    const oldApproval = await search('old-origin-approval', () => {
      f.service.updateSettings({ provider: { baseUrl: b.origin }, apiKey: 'fixture-B-key' });
    });
    assert.equal(oldApproval.isError, true);
    assert.deepEqual(requests, [{ name: 'A', authorization: 'Bearer fixture-A-key' }]);
    const latest = await search('search-B');
    assert.equal(latest.isError, false);
    assert.match(latest.content, /B source/);
    assert.deepEqual(requests, [
      { name: 'A', authorization: 'Bearer fixture-A-key' }, { name: 'B', authorization: 'Bearer fixture-B-key' },
    ]);
    assert.ok(!JSON.stringify(await f.service.getSession({ sessionId })).includes('fixture-B-key'));
  } finally { await f.close(); await a.close(); await b.close(); }
});

test('service read_image preserves image content in SQLite and the next model request without duplicating it in fallback', async () => {
  const f = await fixture();
  try {
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    writeFileSync(join(f.directory, 'tiny.png'), image);
    const { sessionId } = await f.service.createSession({});
    f.provider.steps.push(response('', [{ id: 'read-picture', name: 'read_image', argumentsJson: '{"path":"tiny.png"}' }]), response('Image received.'));
    await f.service.submit({ sessionId, requestId: 'image-round', text: 'Inspect tiny.png.' });
    const view = await until(f.service, sessionId, view => view.activity.kind === 'idle');
    const stored = view.messages.find(message => message.role === 'tool' && message.toolCallId === 'read-picture');
    assert.ok(stored?.role === 'tool');
    assert.equal(stored.isError, false);
    assert.ok(stored.contentBlocks?.[0]?.type === 'image');
    assert.equal(stored.contentBlocks[0].data, image.toString('base64'));
    assert.ok(!stored.content.includes(image.toString('base64')));
    const outbound = f.provider.requests[1]?.messages.find(message => message.role === 'tool' && message.toolCallId === 'read-picture');
    assert.ok(outbound?.role === 'tool');
    assert.deepEqual(outbound.contentBlocks, stored.contentBlocks);
  } finally { await f.close(); }
});

test('real service shares trusted MCP connections across provider replacement and keeps calls approval-gated', async () => {
  const f = await fixture();
  try {
    const { sessionId } = await f.service.createSession({});
    const pidFile = join(f.directory, 'mcp.pid');
    const rpcLog = join(f.directory, 'mcp-rpc.log');
    const marker = join(f.directory, 'mcp-start.log');
    const configured = await f.service.mcp.createServer({ id: 'fixture', transport: { type: 'stdio', command: process.execPath,
      args: [fileURLToPath(new URL('./mcp-fixtures/stdio-server.mjs', import.meta.url))],
      env: { MCP_FIXTURE_PID_FILE: pidFile, MCP_FIXTURE_RPC_LOG: rpcLog, MCP_FIXTURE_START_LOG: marker, MCP_FIXTURE_RECORD_TOOLS: '1' } } });
    assert.equal(existsSync(pidFile), false);
    const server = configured.servers[0]; assert.ok(server);
    await f.service.mcp.setTrust(server.id, true, server.fingerprint);
    await f.service.mcp.connect(sessionId, server.id);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    async function echo(id: string) {
      f.provider.steps.push(response('', [{ id, name: 'mcp__fixture__echo', argumentsJson: '{"text":"real service"}' }]), response('MCP checked.'));
      await f.service.submit({ sessionId, requestId: id, text: 'Use the trusted local tool.' });
      const waiting = await until(f.service, sessionId, view => view.approvals.length === 1);
      assert.ok(waiting.approvals[0]);
      await assert.rejects(f.service.mcp.disconnect(sessionId, 'fixture'), { code: 'MCP_SESSION_BUSY' });
      await f.service.approve({ approvalId: waiting.approvals[0].approvalId, decision: 'approve' });
      const view = await until(f.service, sessionId, view => view.activity.kind === 'idle');
      const tool = view.messages.find(message => message.role === 'tool' && message.toolCallId === id);
      assert.ok(tool?.role === 'tool' && !tool.isError);
      assert.equal(tool.content, 'echo: real service');
    }
    assert.ok(!readFileSync(rpcLog, 'utf8').includes('tools/call'));
    await echo('first-mcp');
    f.service.updateSettings({ provider: { model: 'new-controlled-model' } });
    await echo('second-mcp');
    assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, 1);
    assert.equal(Number(readFileSync(pidFile, 'utf8')), pid);
    await f.service.close();
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally { await f.close(); }
});

test('MCP mutation and run admission are fenced without queuing a stopped user submission', async () => {
  const f = await fixture();
  try {
    const { sessionId } = await f.service.createSession({});
    const rpcLog = join(f.directory, 'slow-mcp.log');
    const configured = await f.service.mcp.createServer({ id: 'slow', transport: { type: 'stdio', command: process.execPath,
      args: [fileURLToPath(new URL('./mcp-fixtures/stdio-server.mjs', import.meta.url))],
      env: { MCP_FIXTURE_FIRST_LIST_DELAY_MS: '500', MCP_FIXTURE_RPC_LOG: rpcLog, MCP_FIXTURE_RECORD_TOOLS: '1' } } });
    const server = configured.servers[0]; assert.ok(server);
    await f.service.mcp.setTrust(server.id, true, server.fingerprint);
    const connecting = f.service.mcp.connect(sessionId, server.id);
    await until(f.service, sessionId, () => existsSync(rpcLog) && readFileSync(rpcLog, 'utf8').includes('tools/list'), 5000);
    await assert.rejects(f.service.submit({ sessionId, requestId: 'during-config', text: 'Do not queue this task.' }), { code: 'SESSION_BUSY' });
    await f.service.cancel({ sessionId });
    await connecting;
    assert.equal(f.provider.requests.length, 0);
    assert.equal((await f.service.getSession({ sessionId })).messages.length, 0);
  } finally { await f.close(); }
});

test('an MCP edit cannot cross the async provider admission boundary before a run is reserved', async () => {
  let current: Awaited<ReturnType<typeof fixture>> | undefined;
  let outcome: Promise<string> | undefined;
  const provider = new ScriptedProvider();
  const f = await fixture({ providerFactory() {
    assert.ok(current);
    outcome = current.service.mcp.createServer({ id: 'racing', transport: { type: 'stdio', command: process.execPath } })
      .then(() => 'unexpectedly accepted', (error: unknown) => error instanceof Error && 'code' in error ? String(error.code) : 'unknown error');
    return provider;
  } });
  current = f;
  try {
    const { sessionId } = await f.service.createSession({});
    provider.steps.push(response('Work completed.'));
    await f.service.submit({ sessionId, requestId: 'admit-before-config', text: 'Work.' });
    await until(f.service, sessionId, view => view.activity.kind === 'idle');
    assert.equal(await outcome, 'MCP_SESSION_BUSY');
    assert.equal(f.service.mcp.serversView().servers.length, 0);
  } finally { await f.close(); }
});

test('a delayed goal cancellation cannot stop a newer user run even after a stale session read', async () => {
  const f = await fixture();
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let host: ReturnType<typeof createServiceGoalHost> | undefined;
  try {
    const { sessionId } = await f.service.createSession({});
    f.provider.steps.push(async function* (request, signal) {
      await gate;
      yield* response('The old round ended.')(request, signal);
    });
    const first = await f.service.submit({ sessionId, requestId: 'old-goal-round', text: 'Old goal round.' });
    const stale = await f.service.getSession({ sessionId });
    assert.equal(stale.activity.kind, 'run');
    release();
    await until(f.service, sessionId, view => view.activity.kind === 'idle');
    f.provider.steps.push(async function* (_request, signal) {
      yield { type: 'content', delta: 'New user work.' };
      await delay(60_000, undefined, { signal });
    });
    const second = await f.service.submit({ sessionId, requestId: 'new-user-run', text: 'New user work.' });
    // Represents a read that completed before the old round ended, whose
    // cancellation is delivered only after the user started another run.
    host = createServiceGoalHost({ ...f.service, getSession: async () => stale });
    await host.cancel({ sessionId, runId: first.run.runId });
    const current = await f.service.getSession({ sessionId });
    assert.ok(current.activity.kind === 'run');
    assert.equal(current.activity.run.runId, second.run.runId);
    await f.service.cancel({ sessionId, runId: second.run.runId });
    await until(f.service, sessionId, view => view.activity.kind === 'idle');
  } finally { release(); host?.dispose(); await f.close(); }
});

test('a model claiming user permission cannot start unattended rounds after a denial', async () => {
  const f = await fixture();
  try {
    const { sessionId } = await f.service.createSession({});
    f.provider.steps.push(response('', [{ id: 'propose', name: 'create_goal', argumentsJson: JSON.stringify({
      objective: 'Keep working', userRequest: 'Continue until finished', maxRounds: 2,
    }) }]), response('OK'));
    await f.service.submit({ sessionId, requestId: 'one-shot', text: 'Only answer OK and stop.' });
    const pending = await until(f.service, sessionId, v => v.approvals.length === 1, 5000);
    assert.equal(f.provider.requests.length, 1);
    assert.equal((await f.service.getGoal({ sessionId })).goal, null);
    const approvalId = pending.approvals[0]!.approvalId;
    await assert.rejects(f.service.approve({ approvalId, decision: 'approve_session' }),
      { code: 'APPROVAL_SCOPE_UNAVAILABLE' });
    await f.service.approve({ approvalId, decision: 'deny' });
    await until(f.service, sessionId, v => v.activity.kind === 'idle', 5000);
    assert.equal((await f.service.getGoal({ sessionId })).goal, null);
    assert.equal(f.provider.requests.length, 2);
  } finally { await f.close(); }
});

test('service goal tools create with consent, continue across rounds and stop after reported completion', async () => {
  const f = await fixture();
  try {
    const { sessionId } = await f.service.createSession({});
    f.provider.steps.push(response('', [{ id: 'create-goal', name: 'create_goal', argumentsJson: JSON.stringify({
      objective: 'Produce a verified artifact', userRequest: 'Keep working across rounds until the artifact is verified.', maxRounds: 2,
    }) }]), response('Initial work complete.'));
    // The driver waits for the user-initiated run, then starts a real second
    // run. Its model gets the durable goal through get_goal before completing.
    f.provider.steps.push(response('', [{ id: 'inspect-goal', name: 'get_goal', argumentsJson: '{}' }]));
    f.provider.steps.push(async function* (request, signal) {
      const result = request.messages.findLast(message => message.role === 'tool' && message.toolCallId === 'inspect-goal');
      assert.ok(result?.role === 'tool');
      const { goal } = JSON.parse(result.content) as { goal: { goalId: string; revision: number } };
      yield* response('', [{ id: 'complete-goal', name: 'update_goal', argumentsJson: JSON.stringify({
        goalId: goal.goalId, expectedRevision: goal.revision, action: 'complete', summary: 'Artifact verified.',
        evidence: [{ kind: 'test', summary: 'Controlled artifact verification passed.' }],
      }) }])(request, signal);
    }, response('Verified result delivered.'));
    await f.service.submit({ sessionId, requestId: 'start-goal', text: 'Keep working until the artifact is verified.' });
    const pending = await until(f.service, sessionId, v => v.approvals.length === 1, 5000);
    assert.equal(pending.approvals[0]!.toolName, 'create_goal');
    await f.service.approve({ approvalId: pending.approvals[0]!.approvalId, decision: 'approve' });
    const finished = await until(f.service, sessionId, goalFinished, 10_000);
    function goalFinished(view: SessionView): boolean {
      return view.activity.kind === 'idle' && view.messages.some(message =>
        message.role === 'tool' && message.toolCallId === 'complete-goal' && !message.isError);
    }
    const view = await f.service.getGoal({ sessionId });
    assert.equal(view.goal?.status, 'complete');
    assert.equal(view.goal?.roundsUsed, 1);
    assert.equal(view.driver?.armed, false);
    assert.equal(view.goal?.evidence.length, 1);
    assert.equal(f.provider.requests.length, 5);
    assert.equal(finished.approvals.length, 0);
    assert.ok(finished.messages.some(message => message.role === 'user' && message.content.includes('autonomous continuation round')));
  } finally { await f.close(); }
});

test('stopping an active goal cancels its run and restart restores state without arming it', async () => {
  const f = await fixture();
  let restarted: HarnessService | undefined;
  let reopened: Awaited<ReturnType<typeof openHarnessStore>> | undefined;
  try {
    const { sessionId } = await f.service.createSession({});
    const seed = GoalStore.open({ dataDir: f.dataDir });
    const goal = seed.create({ sessionId, objective: 'A goal requiring multiple rounds', sourceRequest: 'Continue until verified.', maxRounds: 5 });
    seed.close();
    assert.equal((await f.service.getGoal({ sessionId })).driver?.armed, false);
    f.provider.steps.push(async function* (_request, signal) {
      yield { type: 'content', delta: 'Continuing the goal.' };
      await delay(60_000, undefined, { signal });
    });
    await f.service.controlGoal({ sessionId, goalId: goal.goalId, action: 'resume', expectedRevision: goal.revision });
    await until(f.service, sessionId, async view => view.activity.kind === 'run'
      && f.provider.requests.length === 1 && (await f.service.getGoal({ sessionId })).goal?.roundsUsed === 1);
    await f.service.cancel({ sessionId });
    await until(f.service, sessionId, view => view.activity.kind === 'idle');
    assert.equal((await f.service.getGoal({ sessionId })).goal?.status, 'paused');
    assert.equal((await f.service.getGoal({ sessionId })).driver?.armed, false);
    await delay(30);
    assert.equal(f.provider.requests.length, 1);
    await f.service.close(); f.db.close();
    reopened = await openHarnessStore({ dataDir: f.dataDir });
    const provider = new ScriptedProvider();
    restarted = createHarnessService({ store: reopened.store,
      settings: new SettingsStore({ dataDir: f.dataDir, environment: {} }),
      dataDir: f.dataDir, defaultWorkspace: f.directory, providerFactory: () => provider });
    const restored = await restarted.getGoal({ sessionId });
    assert.equal(restored.goal?.goalId, goal.goalId);
    assert.equal(restored.goal?.status, 'paused');
    assert.equal(restored.goal?.roundsUsed, 1);
    assert.equal(restored.driver?.armed, false);
    await delay(30);
    assert.equal(provider.requests.length, 0);
  } finally { await restarted?.close(); reopened?.close(); await f.close(); }
});

test('service denial and cancellation cannot produce a file or start a second competing run', async () => {
  const f = await fixture();
  try {
    const { sessionId } = await f.service.createSession({});
    f.provider.steps.push(response('', [{ id: 'denied-write', name: 'write_file', argumentsJson: '{"path":"forbidden.txt","content":"x"}' }]), response('Denied.'));
    await f.service.submit({ sessionId, requestId: 'deny', text: 'Write' });
    const pending = await until(f.service, sessionId, view => view.approvals.length === 1);
    const approval = pending.approvals[0]; assert.ok(approval);
    await f.service.approve({ approvalId: approval.approvalId, decision: 'deny' });
    const denied = await until(f.service, sessionId, view => view.activity.kind === 'idle');
    assert.equal(denied.messages.some(message => message.role === 'tool' && message.isError), true);
    assert.equal(existsSync(join(f.directory, 'forbidden.txt')), false);
    f.provider.steps.push(async function* (_request, signal) {
      yield { type: 'content', delta: 'partial' };
      await delay(60_000, undefined, { signal });
    });
    await f.service.submit({ sessionId, requestId: 'cancel', text: 'Long request' });
    await assert.rejects(f.service.submit({ sessionId, requestId: 'competing', text: 'Second' }), { code: 'SESSION_BUSY' });
    await f.service.cancel({ sessionId });
    const journal = await f.service.events({ sessionId });
    assert.equal(journal.some(record => record.event.type === 'run.status' && record.event.status === 'cancelled'), true);
  } finally { await f.close(); }
});

test('settings changes retain the active provider and replace it only after the session becomes idle', async () => {
  const configurations: Array<{ origin: string; key: string | undefined }> = [];
  const provider = new ScriptedProvider();
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  provider.steps.push(async function* () { await gate; yield* response('first')({ model: '', instructions: '', messages: [], tools: [] }, new AbortController().signal); }, response('second'));
  const f = await fixture({ providerFactory: configuration => {
    configurations.push({ origin: configuration.provider.baseUrl, key: configuration.apiKey }); return provider;
  } });
  try {
    const { sessionId } = await f.service.createSession({});
    await f.service.submit({ sessionId, requestId: 'first', text: 'first' });
    f.service.updateSettings({ provider: { baseUrl: 'https://second.example' }, apiKey: 'new-fixture-key' });
    await assert.rejects(f.service.submit({ sessionId, requestId: 'busy', text: 'busy' }), { code: 'SESSION_BUSY' });
    assert.equal(configurations.length, 1);
    release();
    await until(f.service, sessionId, view => view.activity.kind === 'idle');
    await f.service.submit({ sessionId, requestId: 'second', text: 'second' });
    await until(f.service, sessionId, view => view.activity.kind === 'idle');
    assert.deepEqual(configurations, [
      { origin: 'https://first.example', key: 'fixture-key' },
      { origin: 'https://second.example', key: 'new-fixture-key' },
    ]);
    assert.equal(JSON.stringify(f.service.settings()).includes('new-fixture-key'), false);
  } finally { release(); await f.close(); }
});

test('manual compaction fences submit even after settings change and next turn uses its durable summary', async () => {
  const f = await fixture({ runtimeConfig: { compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 2 } } });
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { sessionId } = await f.service.createSession({});
    for (let i = 0; i < 2; i += 1) {
      f.provider.steps.push(response('Large prior context '.repeat(200)));
      await f.service.submit({ sessionId, requestId: `initial-${i}`, text: `Remember goal ${i} `.repeat(200) });
      await until(f.service, sessionId, view => view.activity.kind === 'idle');
    }
    f.provider.steps.push(async function* (request, signal) { await gate; yield* response('Goal: continue the known task.')(request, signal); });
    await f.service.compact({ sessionId, requestId: 'compact' });
    f.service.updateSettings({ provider: { reasoningEffort: 'high' } });
    await assert.rejects(f.service.submit({ sessionId, requestId: 'during-compact', text: 'Race' }), { code: 'COMPACTION_BUSY' });
    release();
    const compacted = await until(f.service, sessionId, view => view.activity.kind === 'idle' && view.checkpoint !== null);
    assert.equal(compacted.messages.length, 4);
    f.provider.steps.push(response('Continued.'));
    await f.service.submit({ sessionId, requestId: 'after', text: 'Continue' });
    await until(f.service, sessionId, view => view.activity.kind === 'idle');
    const last = f.provider.requests.at(-1); assert.ok(last);
    assert.equal(last.messages.some(message => message.role === 'system' && message.content.includes('Goal: continue')), true);
    assert.ok(last.messages.length < 7);
  } finally { release(); await f.close(); }
});

test('configured service context limits drive bounded automatic compaction and preserve complete SQLite history', async () => {
  // The service advertises the real local/skill/LSP/goal catalog. Reserve
  // enough room for that fixed cost before testing history compaction.
  const contextWindow = 16_384;
  const requests: ProviderRequest[] = [];
  const provider: Provider = {
    id: 'bounded-service-provider',
    async *stream(request, { signal }) {
      requests.push(request);
      const estimate = estimateMessagesTokens(request.messages, { includeAllReasoning: request.tools.length > 0 })
        + estimateTokens(request.instructions) + estimateToolDefinitionsTokens(request.tools);
      assert.ok(estimate <= contextWindow - 512 - 512, 'Every request, including summaries, must fit configured input budget.');
      const summary = request.tools.length === 0;
      yield* response(summary ? 'Keep objective BLUE-WHALE.' : 'Acknowledged objective BLUE-WHALE. '.repeat(35))(request, signal);
    },
  };
  const f = await fixture({ providerFactory: () => provider });
  try {
    f.service.updateSettings({ provider: { contextWindow, maxOutputTokens: 512 } });
    const { sessionId } = await f.service.createSession({});
    for (let index = 0; index < 9; index += 1) {
      await f.service.submit({ sessionId, requestId: `bounded-${index}`, text: 'Remember objective BLUE-WHALE and continue work. '.repeat(120) });
      await until(f.service, sessionId, view => view.activity.kind === 'idle');
    }
    const final = await f.service.getSession({ sessionId });
    assert.ok(final.checkpoint !== null);
    assert.equal(final.messages.length, 18);
    assert.ok(requests.some(request => request.tools.length === 0));
    assert.ok(requests.at(-1)?.messages.some(message => message.role === 'system' && message.content.includes('BLUE-WHALE')));
    assert.equal((await f.service.events({ sessionId })).some(record => record.event.type === 'run.status' && record.event.status === 'failed'), false);
  } finally { await f.close(); }
});
