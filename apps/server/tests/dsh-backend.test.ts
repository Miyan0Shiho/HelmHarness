/**
 * Strict fake-HarnessService tests for the DSH production wire adapter.
 *
 * The fake implements the frozen service contract and lets a test append real
 * runtime events in order. It is not a fake product model: no provider, tool,
 * Runtime or SQLite is involved, and every assertion targets the adapter's
 * RPC/stream behavior against the service boundary.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type {
  ApprovalRequest,
  AssistantMessage,
  FinishReason,
  HistoryMessage,
  JsonObject,
  JsonValue,
  RunRecord,
  RunStatus,
  RuntimeEvent,
  SerializedError,
  StoredRuntimeEvent,
  TokenUsage,
  ToolCall,
  ToolContentBlock,
} from '@helmharness/runtime';
import { ServiceFailure } from '../src/service-contract.ts';
import type { HarnessService, ServiceNotification, SessionView } from '../src/service-contract.ts';
import type { SessionRecord } from '../src/storage/index.ts';
import { createDshBackend } from '../src/dsh/backend.ts';
import { DshBackendFailure, type DshBackend, type WireStreamError } from '../src/dsh/wire-types.ts';

const directories: string[] = [];
let workspace = '';
let otherWorkspace = '';

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'helm-dsh-a-'));
  otherWorkspace = mkdtempSync(join(tmpdir(), 'helm-dsh-b-'));
  directories.push(workspace, otherWorkspace);
});

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

interface SubmitCall {
  readonly sessionId: string;
  readonly requestId: string;
  readonly text: string;
}

type UserEventWithIdentity = Extract<RuntimeEvent, { type: 'message.user' }> & {
  requestId?: string;
};

type AssistantEventWithIdentity = Extract<RuntimeEvent, { type: 'message.assistant' }> & {
  model?: string;
  providerId?: string;
};

interface ApprovalCall {
  readonly approvalId: string;
  readonly decision: 'approve' | 'deny';
}

class FakeService implements HarnessService {
  get mcp(): never { throw new Error('DSH wire unexpectedly accessed MCP management.'); }
  get memory(): never { throw new Error('DSH wire unexpectedly accessed memory management.'); }
  get hooks(): never { throw new Error('DSH wire unexpectedly accessed hooks management.'); }
  get files(): never { throw new Error('DSH wire unexpectedly accessed files management.'); }
  get checkpoints(): never { throw new Error('DSH wire unexpectedly accessed checkpoints management.'); }
  get questions(): never { throw new Error('DSH wire unexpectedly accessed questions management.'); }
  get browsers(): never { throw new Error('DSH wire unexpectedly accessed the browser manager.'); }
  get desktops(): never { throw new Error('DSH wire unexpectedly accessed the desktop manager.'); }
  readonly protectedPaths: readonly string[] = [];
  async renameSession(): Promise<never> { throw new Error('No rename fixture.'); }
  async deleteSession(): Promise<never> { throw new Error('No delete fixture.'); }
  async getInstructions(): Promise<never> { throw new Error('No instructions fixture.'); }
  async activateSkill(): Promise<never> { throw new Error('No activateSkill fixture.'); }
  async deactivateSkill(): Promise<never> { throw new Error('No deactivateSkill fixture.'); }
  async steer(): Promise<never> { throw new Error('No active steer fixture.'); }
  async forkSession(): Promise<never> { throw new Error('No fork fixture.'); }
  async startReview(): Promise<never> { throw new Error('No review fixture.'); }
  async getWorkflow(): Promise<never> { throw new Error('No workflow fixture.'); }
  async getObservability(): Promise<never> { throw new Error('No observability fixture.'); }
  readonly sessions = new Map<string, SessionRecord>();
  readonly logs = new Map<string, StoredRuntimeEvent[]>();
  readonly runs = new Map<string, RunRecord>();
  readonly pendingApprovals = new Map<string, ApprovalRequest>();
  readonly submits: SubmitCall[] = [];
  readonly cancels: string[] = [];
  readonly approveCalls: ApprovalCall[] = [];
  readonly created: { sessionId: string; cwd: string }[] = [];
  model: string;
  hasApiKey = true;
  demo = false;
  persistRequestId = true;
  beforeEvents: (() => Promise<void>) | null = null;
  private listeners = new Set<(notification: ServiceNotification) => void>();
  private sequence = 0;
  private clock = 1_000;

  constructor(model = 'deepseek-flash') {
    this.model = model;
  }

  info() {
    return { demo: this.demo, configured: this.demo || this.hasApiKey, model: this.model, defaultWorkspace: workspace };
  }

  async getGoal(): Promise<never> { throw new Error('DSH wire unexpectedly requested goal state.'); }
  async controlGoal(): Promise<never> { throw new Error('DSH wire unexpectedly changed a goal.'); }

  settings() {
    return {
      provider: {
        baseUrl: 'https://api.deepseek.com',
        model: this.model,
        reasoningEffort: 'low' as const,
        contextWindow: 1_048_576,
        maxOutputTokens: 8192,
      },
      hasApiKey: this.hasApiKey,
      credentialSource: this.hasApiKey ? 'environment' as const : 'none' as const,
    };
  }

  updateSettings(): ReturnType<HarnessService['settings']> {
    throw new Error('not used');
  }

  async createSession(input: { sessionId?: string; cwd?: string; title?: string }): Promise<SessionRecord> {
    const sessionId = input.sessionId ?? 'ses-' + String(++this.sequence);
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) return existing;
    const cwd = input.cwd ?? workspace;
    const at = this.tick();
    const record: SessionRecord = {
      sessionId,
      cwd,
      title: input.title ?? null,
      createdAt: at,
      updatedAt: at,
    };
    this.sessions.set(sessionId, record);
    this.logs.set(sessionId, []);
    this.created.push({ sessionId, cwd });
    this.notify({ kind: 'session-created', session: record });
    return record;
  }

  async listSessions(): Promise<readonly SessionRecord[]> {
    return [...this.sessions.values()].sort((left, right) =>
      right.updatedAt - left.updatedAt || left.sessionId.localeCompare(right.sessionId));
  }

  async getSession(input: { sessionId: string }): Promise<SessionView> {
    const record = this.sessions.get(input.sessionId);
    if (record === undefined) throw new ServiceFailure('SESSION_NOT_FOUND', 'Session does not exist.', 404);
    const messages: HistoryMessage[] = [];
    let activeRun: RunRecord | null = null;
    for (const stored of this.logs.get(input.sessionId) ?? []) {
      const event = stored.event;
      if (event.type === 'message.user' || event.type === 'message.assistant') messages.push(event.message);
      if (event.type === 'tool.finished') messages.push(event.message);
      if (event.type === 'run.status' && event.runId !== null) {
        const run = this.runs.get(event.runId);
        if (run !== undefined) {
          if (event.status === 'running' || event.status === 'awaiting_approval') activeRun = run;
          else if (activeRun?.runId === run.runId) activeRun = null;
        }
      }
    }
    const approvals = [...this.pendingApprovals.values()].filter(item => item.sessionId === input.sessionId);
    return {
      session: record,
      lastSeq: this.logs.get(input.sessionId)?.at(-1)?.seq ?? 0,
      messages,
      checkpoint: null,
      approvals,
      activity: activeRun === null ? { kind: 'idle' } : { kind: 'run', run: activeRun },
    };
  }

  async events(input: { sessionId: string; afterSeq?: number; limit?: number }): Promise<readonly StoredRuntimeEvent[]> {
    if (this.beforeEvents !== null) await this.beforeEvents();
    const log = this.logs.get(input.sessionId);
    if (log === undefined) throw new ServiceFailure('SESSION_NOT_FOUND', 'Session does not exist.', 404);
    const after = input.afterSeq ?? 0;
    return log.filter(stored => stored.seq > after).slice(0, input.limit ?? 1000);
  }

  async submit(input: { sessionId: string; requestId: string; text: string }): Promise<{ run: RunRecord; duplicate: boolean }> {
    if (!this.sessions.has(input.sessionId)) throw new ServiceFailure('SESSION_NOT_FOUND', 'Session does not exist.', 404);
    this.submits.push({ ...input });
    const existing = [...this.runs.values()].find(run =>
      run.sessionId === input.sessionId && run.requestId === input.requestId);
    if (existing !== undefined) return { run: existing, duplicate: true };
    const at = this.tick();
    const run: RunRecord = {
      runId: 'run-' + String(++this.sequence),
      sessionId: input.sessionId,
      requestId: input.requestId,
      status: 'running',
      createdAt: at,
      updatedAt: at,
      error: null,
    };
    this.runs.set(run.runId, run);
    this.append(input.sessionId, {
      type: 'run.status', id: this.id(), at: this.tick(), sessionId: input.sessionId,
      runId: run.runId, status: 'running', reason: 'submitted', error: null, finishReason: null,
    });
    const userEvent: UserEventWithIdentity = {
      type: 'message.user', id: this.id(), at: this.tick(), sessionId: input.sessionId,
      runId: run.runId, message: { role: 'user', content: input.text },
      ...(this.persistRequestId ? { requestId: input.requestId } : {}),
    };
    this.append(input.sessionId, userEvent);
    return { run, duplicate: false };
  }

  async cancel(input: { sessionId: string }): Promise<void> {
    this.cancels.push(input.sessionId);
    const run = this.activeRun(input.sessionId);
    if (run === null) return;
    this.setRunStatus(run.runId, 'cancelled', null);
    this.append(input.sessionId, {
      type: 'run.status', id: this.id(), at: this.tick(), sessionId: input.sessionId,
      runId: run.runId, status: 'cancelled', reason: 'cancelled_by_user', error: null, finishReason: null,
    });
  }

  async approve(input: { approvalId: string; decision: 'approve' | 'deny' }): Promise<void> {
    this.approveCalls.push({ ...input });
    const approval = this.pendingApprovals.get(input.approvalId);
    if (approval === undefined) throw new ServiceFailure('APPROVAL_NOT_FOUND', 'Approval is no longer pending.', 409);
    this.pendingApprovals.delete(input.approvalId);
    this.append(approval.sessionId, {
      type: 'approval.resolved', id: this.id(), at: this.tick(), sessionId: approval.sessionId,
      runId: approval.runId, approvalId: input.approvalId,
      decision: input.decision === 'approve' ? 'approved' : 'denied', reason: null,
    });
    const run = this.runs.get(approval.runId);
    if (run !== undefined && (run.status === 'awaiting_approval' || run.status === 'running')) {
      this.setRunStatus(approval.runId, 'running', null);
      this.append(approval.sessionId, {
        type: 'run.status', id: this.id(), at: this.tick(), sessionId: approval.sessionId,
        runId: approval.runId, status: 'running',
        reason: input.decision === 'approve' ? 'approval_granted' : 'approval_denied',
        error: null, finishReason: null,
      });
    }
  }

  async compact(): Promise<{ compactionId: string }> {
    throw new Error('not used');
  }

  subscribe(listener: (notification: ServiceNotification) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }

  listenerCount(): number {
    return this.listeners.size;
  }

  tick(): number {
    this.clock += 1_000;
    return this.clock;
  }

  id(): string {
    this.sequence += 1;
    return 'evt-' + String(this.sequence);
  }

  append(sessionId: string, event: RuntimeEvent): StoredRuntimeEvent {
    const log = this.logs.get(sessionId);
    if (log === undefined) throw new Error('missing session log');
    const stored: StoredRuntimeEvent = { seq: log.length + 1, event };
    log.push(stored);
    const record = this.sessions.get(sessionId);
    if (record !== undefined) {
      this.sessions.set(sessionId, { ...record, updatedAt: Math.max(record.updatedAt, event.at) });
    }
    if (event.type === 'run.status' && event.runId !== null) {
      this.setRunStatus(event.runId, event.status, event.error);
    }
    this.notify({ kind: 'event', record: stored });
    return stored;
  }

  emitDelta(sessionId: string, runId: string, channel: 'content' | 'reasoning', text: string): void {
    this.append(sessionId, {
      type: 'assistant.delta', id: this.id(), at: this.tick(), sessionId, runId, channel, text,
    });
  }

  emitAssistant(
    sessionId: string,
    runId: string,
    input: {
      content: string;
      reasoning?: string;
      toolCalls?: ToolCall[];
      usage?: TokenUsage;
      finishReason?: FinishReason;
      model?: string;
      providerId?: string;
    },
  ): void {
    const message: AssistantMessage = {
      role: 'assistant',
      content: input.content,
      reasoning: input.reasoning ?? '',
      toolCalls: input.toolCalls ?? [],
      finishReason: input.finishReason ?? 'stop',
    };
    const assistantEvent: AssistantEventWithIdentity = {
      type: 'message.assistant', id: this.id(), at: this.tick(), sessionId, runId,
      message, usage: input.usage ?? null,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.providerId === undefined ? {} : { providerId: input.providerId }),
    };
    this.append(sessionId, assistantEvent);
  }

  emitToolStarted(
    sessionId: string,
    runId: string,
    input: { toolCallId: string; toolName: string; input: JsonValue; approvalId?: string },
  ): void {
    this.append(sessionId, {
      type: 'tool.started', id: this.id(), at: this.tick(), sessionId, runId,
      toolCallId: input.toolCallId, toolName: input.toolName, input: input.input,
      approvalId: input.approvalId ?? null,
    });
  }

  emitToolFinished(
    sessionId: string,
    runId: string,
    input: {
      toolCallId: string;
      toolName: string;
      content: string;
      isError: boolean;
      contentBlocks?: readonly ToolContentBlock[];
      structuredContent?: JsonValue;
    },
  ): void {
    this.append(sessionId, {
      type: 'tool.finished', id: this.id(), at: this.tick(), sessionId, runId,
      toolName: input.toolName,
      message: {
        role: 'tool',
        toolCallId: input.toolCallId,
        content: input.content,
        isError: input.isError,
        ...(input.contentBlocks === undefined ? {} : { contentBlocks: input.contentBlocks }),
        ...(input.structuredContent === undefined ? {} : { structuredContent: input.structuredContent }),
      },
    });
  }

  emitTerminal(
    sessionId: string,
    runId: string,
    status: RunStatus,
    error: SerializedError | null = null,
    finishReason: FinishReason | null = null,
  ): void {
    this.setRunStatus(runId, status, error);
    this.append(sessionId, {
      type: 'run.status', id: this.id(), at: this.tick(), sessionId, runId,
      status, reason: 'test_terminal', error, finishReason,
    });
  }

  requestApproval(sessionId: string, runId: string, input: {
    approvalId: string;
    toolCallId: string;
    toolName: string;
    input: JsonValue;
  }): void {
    const approval: ApprovalRequest = {
      approvalId: input.approvalId,
      runId,
      sessionId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      input: input.input,
      createdAt: this.tick(),
    };
    this.pendingApprovals.set(input.approvalId, approval);
    this.setRunStatus(runId, 'awaiting_approval', null);
    this.append(sessionId, {
      type: 'run.status', id: this.id(), at: this.tick(), sessionId, runId,
      status: 'awaiting_approval', reason: 'approval_requested', error: null, finishReason: null,
    });
    this.append(sessionId, {
      type: 'approval.requested', id: this.id(), at: this.tick(), sessionId, runId,
      approvalId: input.approvalId, toolCallId: input.toolCallId, toolName: input.toolName,
      input: input.input,
    });
  }

  private activeRun(sessionId: string): RunRecord | null {
    for (const run of this.runs.values()) {
      if (run.sessionId === sessionId && (run.status === 'running' || run.status === 'awaiting_approval')) return run;
    }
    return null;
  }

  private setRunStatus(runId: string, status: RunStatus, error: SerializedError | null): void {
    const run = this.runs.get(runId);
    if (run === undefined) return;
    this.runs.set(runId, { ...run, status, error, updatedAt: this.tick() });
  }

  private notify(notification: ServiceNotification): void {
    for (const listener of [...this.listeners]) listener(notification);
  }
}

interface Capture {
  readonly items: JsonValue[];
  readonly signal: AbortController;
  ended: boolean;
  error: WireStreamError | undefined;
}

function capture(backend: DshBackend, method: string, payload: unknown): Capture {
  const state: Capture = {
    items: [],
    signal: new AbortController(),
    ended: false,
    error: undefined,
  };
  backend.openStream(method, payload, {
    emit: value => state.items.push(value),
    end: error => {
      state.ended = true;
      state.error = error;
    },
    signal: state.signal.signal,
  });
  return state;
}

function closeCapture(state: Capture): void {
  state.signal.abort();
}

function request(value: unknown): { args: { request: unknown } } {
  return { args: { request: value } };
}

function args(value: unknown): { args: unknown } {
  return { args: value };
}

function objectOf(value: JsonValue | undefined): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('expected a JSON object, got ' + JSON.stringify(value));
  }
  return value;
}

function arrayOf(value: JsonValue | undefined): JsonValue[] {
  if (!Array.isArray(value)) throw new Error('expected a JSON array');
  return value;
}

function textOf(value: JsonValue | undefined): string {
  if (typeof value !== 'string') throw new Error('expected a string');
  return value;
}

function numberOf(value: JsonValue | undefined): number {
  if (typeof value !== 'number') throw new Error('expected a number');
  return value;
}

function typeOf(item: JsonValue): string {
  return textOf(objectOf(item)['type']);
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for ' + label);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

async function settleBackend(backend: DshBackend, sessionId: string): Promise<void> {
  await new Promise(resolve => setImmediate(resolve));
  await backend.call('session/projections', request({ sessionId }), { signal: new AbortController().signal });
  await new Promise(resolve => setImmediate(resolve));
}

async function sessionEvents(backend: DshBackend, sessionId: string): Promise<JsonObject[]> {
  const value = objectOf(await backend.call('session/events', request({
    address: { kind: 'session', sessionId },
  }), { signal: new AbortController().signal }));
  return arrayOf(value['records']).map(record => objectOf(objectOf(record)['event']));
}

function durable(captureState: Capture): JsonObject[] {
  return captureState.items
    .filter(item => typeOf(item) === 'event')
    .map(item => objectOf(objectOf(item)['event']));
}

function frames(captureState: Capture): JsonObject[] {
  return captureState.items
    .filter(item => typeOf(item) === 'assistant-stream')
    .map(item => objectOf(objectOf(item)['frame']));
}

function snapshotOf(captureState: Capture): JsonObject {
  const first = captureState.items.find(item => typeOf(item) === 'snapshot');
  if (first === undefined) throw new Error('follow has no snapshot');
  return objectOf(first);
}

function durableTypes(events: readonly JsonObject[]): string[] {
  return events.map(event => textOf(event['type']));
}

async function expectCode(action: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(action, (error: unknown) =>
    error instanceof DshBackendFailure && error.code === code);
}

test('unary Session RPCs call the real service and validate untrusted payloads', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  const signal = new AbortController().signal;

  const created = await backend.call('session/create', request({ sessionId: 'ses-1', cwd: workspace }), { signal });
  assert.deepEqual(created, { sessionId: 'ses-1' });
  assert.equal(fake.created.length, 1);
  assert.equal(fake.created[0]?.cwd, workspace);

  const list = objectOf(await backend.call('session/list', request({}), { signal }));
  assert.equal(arrayOf(list['items']).length, 1);
  assert.equal(textOf(objectOf(arrayOf(list['items'])[0])['sessionId']), 'ses-1');

  const accepted = await backend.call('session/prompt', request({
    sessionId: 'ses-1',
    requestId: 'req-1',
    content: [{ type: 'text', text: 'hello service' }],
  }), { signal });
  assert.deepEqual(accepted, { accepted: true });
  assert.equal(fake.submits.length, 1);
  assert.deepEqual(fake.submits[0], { sessionId: 'ses-1', requestId: 'req-1', text: 'hello service' });

  await expectCode(
    () => backend.call('session/prompt', request({
      sessionId: 'ses-1', requestId: 'correction', mode: 'steer', content: [{ type: 'text', text: 'change' }],
    }), { signal }),
    'gateway/bad-request',
  );

  await backend.call('session/cancel', request({ sessionId: 'ses-1' }), { signal });
  assert.deepEqual(fake.cancels, ['ses-1']);

  await expectCode(
    () => backend.call('session/unknown', request({}), { signal }),
    'gateway/unimplemented',
  );
  await expectCode(
    () => backend.call('session/prompt', request({ sessionId: 'ses-1', content: [] }), { signal }),
    'gateway/bad-request',
  );
  await expectCode(
    () => backend.call('session/prompt', request({
      sessionId: 'ses-1', requestId: 'req-2', content: [{ type: 'image' }],
    }), { signal }),
    'session/attachment-invalid',
  );

  const direct = await backend.call('session/prompt', { request: {
    sessionId: 'ses-1', requestId: 'req-3', content: [{ type: 'text', text: 'direct envelope' }],
  } }, { signal });
  assert.deepEqual(direct, { accepted: true });
  assert.equal(fake.submits[1]?.requestId, 'req-3');

  await backend.dispose();
});

test('the host failure factory preserves wire codes for the Web transport', async () => {
  class HostFailure extends Error {
    readonly code: string;
    readonly details: JsonValue;
    constructor(code: string, message: string, details: JsonValue) {
      super(message);
      this.name = 'BackendFailure';
      this.code = code;
      this.details = details;
    }
  }
  const fake = new FakeService();
  const backend = createDshBackend(fake, {
    failure: (code, message, details) => new HostFailure(code, message, details),
  });
  await assert.rejects(
    () => backend.call('session/unknown', request({}), { signal: new AbortController().signal }),
    (error: unknown) => error instanceof HostFailure && error.code === 'gateway/unimplemented',
  );
  await assert.rejects(
    () => backend.call('session/prompt', request({ sessionId: 'ses-1' }), {
      signal: new AbortController().signal,
    }),
    (error: unknown) => error instanceof HostFailure && error.code === 'gateway/bad-request',
  );
  await backend.dispose();
});

test('model catalog includes only the configured model and fails clearly without a key', async () => {
  const fake = new FakeService('deepseek-configured');
  const backend = createDshBackend(fake);
  const signal = new AbortController().signal;

  const catalog = objectOf(await backend.call('session/modelCatalog', args({}), { signal }));
  assert.deepEqual(objectOf(catalog['default']), { provider: 'deepseek', model: 'deepseek-configured' });
  assert.deepEqual(arrayOf(catalog['routableProviders']), ['deepseek']);
  const group = objectOf(arrayOf(catalog['groups'])[0]);
  const model = objectOf(arrayOf(group['models'])[0]);
  assert.equal(textOf(model['id']), 'deepseek-configured');
  assert.deepEqual(arrayOf(catalog['failures']), []);

  fake.hasApiKey = false;
  await expectCode(
    () => backend.call('session/modelCatalog', args({}), { signal }),
    'session/provider-credentials-unavailable',
  );
  fake.demo = true;
  const demoCatalog = objectOf(await backend.call('session/modelCatalog', args({}), { signal }));
  assert.deepEqual(objectOf(demoCatalog['default']), { provider: 'deepseek', model: 'deepseek-configured' });
  await backend.dispose();
});

test('wire identity comes from persisted fields and is identical in a new backend after settings change', async () => {
  const fake = new FakeService('settings-before');
  const backendA = createDshBackend(fake);
  const signal = new AbortController().signal;
  await backendA.call('session/create', request({ sessionId: 'ses-identity', cwd: workspace }), { signal });
  await backendA.call('session/prompt', request({
    sessionId: 'ses-identity',
    requestId: 'persisted-req',
    content: [{ type: 'text', text: 'persist identity' }],
  }), { signal });
  const runId = [...fake.runs.keys()][0] ?? '';
  assert.notEqual(runId, '');
  fake.emitAssistant('ses-identity', runId, {
    content: 'answer',
    model: 'model-at-write',
    providerId: 'provider-at-write',
  });
  fake.emitTerminal('ses-identity', runId, 'completed', null, 'stop');
  await settleBackend(backendA, 'ses-identity');

  const recordsA = await sessionEvents(backendA, 'ses-identity');
  const userA = recordsA.find(event => textOf(event['type']) === 'user/message');
  const assistantA = recordsA.find(event => textOf(event['type']) === 'assistant/message');
  assert.deepEqual(objectOf(objectOf(userA)['data'])['source'], {
    kind: 'user', rpcId: 'persisted-req',
  });
  assert.deepEqual(
    objectOf(objectOf(objectOf(assistantA)['data'])['message'])['source'],
    { kind: 'model', provider: 'provider-at-write', model: 'model-at-write' },
  );
  await backendA.dispose();

  fake.model = 'settings-after';
  const backendB = createDshBackend(fake);
  const recordsB = await sessionEvents(backendB, 'ses-identity');
  assert.deepEqual(recordsB, recordsA);
  await backendB.dispose();
});

test('historical events without identity use fixed unknown fallbacks and pending ids never leak', async () => {
  const fake = new FakeService('settings-one');
  fake.persistRequestId = false;
  const backendA = createDshBackend(fake);
  const signal = new AbortController().signal;
  await backendA.call('session/create', request({ sessionId: 'ses-old', cwd: workspace }), { signal });
  await backendA.call('session/prompt', request({
    sessionId: 'ses-old',
    requestId: 'pending-only',
    content: [{ type: 'text', text: 'old journal' }],
  }), { signal });
  const runId = [...fake.runs.keys()][0] ?? '';
  fake.emitAssistant('ses-old', runId, { content: 'old answer' });
  fake.emitTerminal('ses-old', runId, 'completed', null, 'stop');
  await settleBackend(backendA, 'ses-old');

  const recordsA = await sessionEvents(backendA, 'ses-old');
  const userA = recordsA.find(event => textOf(event['type']) === 'user/message');
  const assistantA = recordsA.find(event => textOf(event['type']) === 'assistant/message');
  assert.deepEqual(objectOf(objectOf(userA)['data'])['source'], { kind: 'user' });
  assert.deepEqual(
    objectOf(objectOf(objectOf(assistantA)['data'])['message'])['source'],
    { kind: 'model', provider: 'unknown', model: 'unknown' },
  );
  await backendA.dispose();

  fake.model = 'settings-two';
  const backendB = createDshBackend(fake);
  const recordsB = await sessionEvents(backendB, 'ses-old');
  assert.deepEqual(recordsB, recordsA);
  await backendB.dispose();
});

test('a direct service submission carries its persisted requestId without session/prompt', async () => {
  const fake = new FakeService();
  await fake.createSession({ sessionId: 'ses-direct', cwd: workspace });
  const backend = createDshBackend(fake);
  const follow = capture(backend, 'session/follow', request({
    address: { kind: 'session', sessionId: 'ses-direct' },
    assistantStream: true,
  }));
  await waitFor(() => follow.items.some(item => typeOf(item) === 'snapshot'), 'direct snapshot');
  const submitted = await fake.submit({
    sessionId: 'ses-direct',
    requestId: 'direct-req',
    text: 'direct service submit',
  });
  fake.emitAssistant('ses-direct', submitted.run.runId, {
    content: 'direct answer',
    model: 'direct-model',
    providerId: 'direct-provider',
  });
  fake.emitTerminal('ses-direct', submitted.run.runId, 'completed', null, 'stop');
  await settleBackend(backend, 'ses-direct');

  const records = await sessionEvents(backend, 'ses-direct');
  const user = records.find(event => textOf(event['type']) === 'user/message');
  const assistant = records.find(event => textOf(event['type']) === 'assistant/message');
  assert.deepEqual(objectOf(objectOf(user)['data'])['source'], {
    kind: 'user', rpcId: 'direct-req',
  });
  assert.deepEqual(
    objectOf(objectOf(objectOf(assistant)['data'])['message'])['source'],
    { kind: 'model', provider: 'direct-provider', model: 'direct-model' },
  );
  closeCapture(follow);
  await backend.dispose();
});

test('follow emits the durable turn shape, ordered live frames, tools, reasoning and a settled end', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  await backend.call('session/create', request({ sessionId: 'ses-1', cwd: workspace }), {
    signal: new AbortController().signal,
  });
  const follow = capture(backend, 'session/follow', request({
    address: { kind: 'session', sessionId: 'ses-1' },
    assistantStream: true,
  }));
  await waitFor(() => follow.items.some(item => typeOf(item) === 'snapshot'), 'follow snapshot');
  const initial = snapshotOf(follow);
  assert.equal(numberOf(objectOf(initial['header'])['version']), 3);
  assert.equal(textOf(objectOf(initial['header'])['id']), 'ses-1');
  assert.equal(numberOf(initial['cursor']), -1);
  assert.deepEqual(arrayOf(initial['records']), []);
  assert.equal(numberOf(objectOf(initial['assistantStream'])['revision']), 0);

  await backend.call('session/prompt', request({
    sessionId: 'ses-1', requestId: 'req-1', content: [{ type: 'text', text: 'go' }],
  }), { signal: new AbortController().signal });
  const runId = [...fake.runs.keys()][0] ?? '';
  assert.notEqual(runId, '');

  fake.emitDelta('ses-1', runId, 'reasoning', 'think ');
  fake.emitDelta('ses-1', runId, 'reasoning', 'hard');
  fake.emitDelta('ses-1', runId, 'content', 'Hello');
  fake.emitAssistant('ses-1', runId, {
    reasoning: 'think hard',
    content: 'Hello',
    toolCalls: [{ id: 'call-1', name: 'read_file', argumentsJson: '{"path":"a.txt"}' }],
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    finishReason: 'tool_calls',
  });
  fake.emitToolStarted('ses-1', runId, {
    toolCallId: 'call-1', toolName: 'read_file', input: { path: 'a.txt' },
  });
  const screenshot = Buffer.alloc(12, 9).toString('base64');
  fake.emitToolFinished('ses-1', runId, {
    toolCallId: 'call-1',
    toolName: 'read_file',
    content: 'file body',
    isError: false,
    contentBlocks: [
      { type: 'text', text: 'file body' },
      { type: 'image', mimeType: 'image/png', data: screenshot, name: 'preview.png' },
    ],
    structuredContent: { path: 'a.txt', bytes: 9 },
  });
  fake.emitTerminal('ses-1', runId, 'completed', null, 'stop');
  await settleBackend(backend, 'ses-1');

  const durableEvents = durable(follow);
  assert.deepEqual(durableTypes(durableEvents), [
    'turn/start',
    'user/message',
    'step/start',
    'assistant/message',
    'tool/call',
    'tool/result',
    'step/end',
    'turn/end',
  ]);
  durableEvents.forEach((event, index) => assert.equal(numberOf(event['seq']), index));
  const assistant = objectOf(durableEvents[3]);
  assert.equal(textOf(assistant['type']), 'assistant/message');
  assert.equal(textOf(objectOf(assistant)['surfaceOp']), 'append');
  const assistantData = objectOf(assistant['data']);
  const content = arrayOf(objectOf(assistantData['message'])['content']);
  assert.deepEqual(content.map(block => textOf(objectOf(block)['type'])), ['reasoning', 'text', 'tool-call']);
  assert.equal(textOf(objectOf(content[0])['text']), 'think hard');
  assert.equal(textOf(objectOf(content[1])['text']), 'Hello');
  assert.equal(numberOf(objectOf(assistantData['usage'])['inputTokens']), 10);
  const toolCall = objectOf(durableEvents[4]);
  const toolCallData = objectOf(toolCall['data']);
  assert.equal(textOf(toolCallData['callId']), 'call-1');
  assert.equal(textOf(toolCallData['name']), 'read_file');
  assert.equal(textOf(toolCallData['arguments']), '{"path":"a.txt"}');
  const toolResult = objectOf(durableEvents[5]);
  assert.equal(numberOf(objectOf(toolResult['data'])['step']), 1);
  assert.deepEqual(arrayOf(toolResult['sourceEventSeqs']), [4]);
  const toolResultMessage = objectOf(objectOf(toolResult['data'])['message']);
  const toolResultContent = arrayOf(toolResultMessage['content']);
  assert.deepEqual(toolResultContent.map(block => textOf(objectOf(block)['type'])), ['text', 'text', 'text']);
  assert.equal(textOf(objectOf(toolResultContent[0])['text']), 'file body');
  assert.match(textOf(objectOf(toolResultContent[1])['text']), /image image\/png, 12 bytes, name: preview.png/u);
  assert.equal(JSON.stringify(toolResultContent).includes(screenshot), false);
  const images = arrayOf(objectOf(objectOf(toolResult['data'])['meta'])['helmHarnessImages']);
  assert.deepEqual(images, [{ type: 'image', mimeType: 'image/png', data: screenshot, name: 'preview.png' }]);
  assert.deepEqual(JSON.parse(textOf(objectOf(toolResultContent[2])['text'])), { path: 'a.txt', bytes: 9 });
  const turnEnd = objectOf(durableEvents[7]);
  assert.equal(textOf(objectOf(objectOf(turnEnd['data'])['reason'])['kind']), 'completed');

  const liveFrames = frames(follow);
  const start = objectOf(liveFrames[0]);
  assert.equal(textOf(start['type']), 'start');
  const chunkFrames = liveFrames.filter(frame => textOf(frame['type']) === 'chunk');
  chunkFrames.forEach((frame, index) => assert.equal(numberOf(frame['index']), index));
  const revisions = liveFrames.map(frame => numberOf(frame['revision']));
  for (let index = 1; index < revisions.length; index += 1) {
    assert.ok((revisions[index] ?? 0) > (revisions[index - 1] ?? 0), 'revision must increase');
  }
  const firstChunks = chunkFrames.map(frame => objectOf(frame['chunk']));
  assert.equal(textOf(firstChunks[0]?.['type']), 'block-start');
  assert.equal(textOf(firstChunks[0]?.['blockType']), 'reasoning');
  const end = liveFrames.at(-1);
  assert.equal(textOf(end?.['type']), 'end');
  const outcome = objectOf(end?.['outcome']);
  assert.equal(textOf(outcome['kind']), 'committed');
  assert.equal(numberOf(outcome['seq']), 3);
  assert.equal(numberOf(end?.['index']), chunkFrames.length);
  assert.deepEqual(arrayOf(assistantData['stream']), chunkFrames.map(frame => ({
    type: 'chunk', time: frame['time'], chunk: frame['chunk'],
  })));

  const state = objectOf(await backend.call('session/state', request({ sessionId: 'ses-1' }), {
    signal: new AbortController().signal,
  }));
  assert.equal(state['running'], false);
  assert.equal(state['active'], false);

  const second = capture(backend, 'session/follow', request({ address: { kind: 'session', sessionId: 'ses-1' } }));
  await waitFor(() => second.items.some(item => typeOf(item) === 'snapshot'), 'second snapshot');
  const secondSnapshot = snapshotOf(second);
  assert.deepEqual(
    arrayOf(secondSnapshot['records']),
    durableEvents.map(event => ({ type: 'event', event })),
  );
  assert.equal(numberOf(secondSnapshot['cursor']), durableEvents.length - 1);
  assert.equal(numberOf(objectOf(secondSnapshot['assistantStream'])['revision']), revisions.at(-1));

  closeCapture(second);
  closeCapture(follow);
  await backend.dispose();
});

test('a failed run closes its live attempt and turn with an error instead of staying running', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  await backend.call('session/create', request({ sessionId: 'ses-1', cwd: workspace }), {
    signal: new AbortController().signal,
  });
  const follow = capture(backend, 'session/follow', request({ address: { kind: 'session', sessionId: 'ses-1' } }));
  await waitFor(() => follow.items.some(item => typeOf(item) === 'snapshot'), 'snapshot');
  await backend.call('session/prompt', request({
    sessionId: 'ses-1', requestId: 'req-fail', content: [{ type: 'text', text: 'fail' }],
  }), { signal: new AbortController().signal });
  const runId = [...fake.runs.keys()][0] ?? '';
  fake.emitDelta('ses-1', runId, 'content', 'partial');
  fake.emitTerminal('ses-1', runId, 'failed', {
    code: 'PROVIDER_ERROR', message: 'provider exploded', status: 500, details: null,
  }, null);
  await settleBackend(backend, 'ses-1');

  const events = durable(follow);
  assert.deepEqual(durableTypes(events), [
    'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
  ]);
  const assistant = objectOf(events[3]);
  const assistantData = objectOf(assistant['data']);
  assert.equal(assistantData['interrupted'], true);
  assert.equal(textOf(assistant['surfaceOp']), 'append');
  assert.deepEqual(arrayOf(objectOf(assistantData['message'])['content']), [
    { type: 'text', text: 'partial' },
  ]);
  assert.equal(textOf(objectOf(objectOf(assistantData['message'])['source'])['provider']), 'unknown');
  const endFrame = frames(follow).at(-1);
  assert.equal(textOf(objectOf(endFrame?.['outcome'])['kind']), 'committed');
  assert.equal(textOf(objectOf(endFrame?.['outcome'])['eventType']), 'assistant/message');
  assert.equal(numberOf(objectOf(endFrame?.['outcome'])['seq']), 3);
  const turnEnd = objectOf(events.at(-1));
  const reason = objectOf(objectOf(turnEnd['data'])['reason']);
  assert.equal(textOf(reason['kind']), 'error');
  assert.equal(textOf(objectOf(reason['error'])['code']), 'PROVIDER_ERROR');
  assert.equal(textOf(objectOf(reason['error'])['message']), 'provider exploded');

  const state = objectOf(await backend.call('session/state', request({ sessionId: 'ses-1' }), {
    signal: new AbortController().signal,
  }));
  assert.equal(state['running'], false);

  const recordsA = await sessionEvents(backend, 'ses-1');
  await backend.dispose();
  fake.model = 'settings-after-failure';
  const backendB = createDshBackend(fake);
  const recordsB = await sessionEvents(backendB, 'ses-1');
  assert.deepEqual(recordsB, recordsA);
  await backendB.dispose();
  closeCapture(follow);
});

test('cancel after content deltas keeps the partial text as an interrupted durable message', async () => {
  const fake = new FakeService();
  const backendA = createDshBackend(fake);
  const signal = new AbortController().signal;
  await backendA.call('session/create', request({ sessionId: 'ses-cancel-partial', cwd: workspace }), { signal });
  const follow = capture(backendA, 'session/follow', request({
    address: { kind: 'session', sessionId: 'ses-cancel-partial' },
    assistantStream: true,
  }));
  await waitFor(() => follow.items.some(item => typeOf(item) === 'snapshot'), 'snapshot');
  await backendA.call('session/prompt', request({
    sessionId: 'ses-cancel-partial',
    requestId: 'req-cancel-partial',
    content: [{ type: 'text', text: 'slow stream' }],
  }), { signal });
  const runId = [...fake.runs.keys()][0] ?? '';
  fake.emitDelta('ses-cancel-partial', runId, 'content', 'hello ');
  fake.emitDelta('ses-cancel-partial', runId, 'content', 'world!');
  await backendA.call('session/cancel', request({ sessionId: 'ses-cancel-partial' }), { signal });
  await settleBackend(backendA, 'ses-cancel-partial');

  const events = durable(follow);
  assert.deepEqual(durableTypes(events), [
    'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
  ]);
  const assistant = objectOf(events[3]);
  const data = objectOf(assistant['data']);
  assert.equal(data['interrupted'], true);
  assert.equal(textOf(assistant['surfaceOp']), 'append');
  const content = arrayOf(objectOf(data['message'])['content']);
  assert.deepEqual(content, [{ type: 'text', text: 'hello world!' }]);
  assert.deepEqual(objectOf(objectOf(data['message'])['source']), {
    kind: 'model', provider: 'unknown', model: 'unknown',
  });
  const chunkFrames = frames(follow).filter(frame => textOf(frame['type']) === 'chunk');
  assert.deepEqual(
    arrayOf(data['stream']),
    chunkFrames.map(frame => ({ type: 'chunk', time: frame['time'], chunk: frame['chunk'] })),
  );
  const endFrame = frames(follow).at(-1);
  const outcome = objectOf(endFrame?.['outcome']);
  assert.equal(textOf(outcome['kind']), 'committed');
  assert.equal(textOf(outcome['eventType']), 'assistant/message');
  assert.equal(numberOf(outcome['seq']), 3);
  assert.equal(numberOf(endFrame?.['index']), chunkFrames.length);
  const turnEnd = objectOf(events.at(-1));
  const reason = objectOf(objectOf(turnEnd['data'])['reason']);
  assert.equal(textOf(reason['kind']), 'aborted');
  assert.equal(textOf(objectOf(reason['reason'])['kind']), 'user');

  const recordsA = await sessionEvents(backendA, 'ses-cancel-partial');
  await backendA.dispose();
  fake.model = 'settings-after-cancel';
  const backendB = createDshBackend(fake);
  const recordsB = await sessionEvents(backendB, 'ses-cancel-partial');
  assert.deepEqual(recordsB, recordsA);
  await backendB.dispose();
  closeCapture(follow);
});

test('cancel before any delta does not fabricate a partial message', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  const signal = new AbortController().signal;
  await backend.call('session/create', request({ sessionId: 'ses-cancel-empty', cwd: workspace }), { signal });
  const follow = capture(backend, 'session/follow', request({
    address: { kind: 'session', sessionId: 'ses-cancel-empty' },
    assistantStream: true,
  }));
  await waitFor(() => follow.items.some(item => typeOf(item) === 'snapshot'), 'snapshot');
  await backend.call('session/prompt', request({
    sessionId: 'ses-cancel-empty',
    requestId: 'req-cancel-empty',
    content: [{ type: 'text', text: 'cancel immediately' }],
  }), { signal });
  await backend.call('session/cancel', request({ sessionId: 'ses-cancel-empty' }), { signal });
  await settleBackend(backend, 'ses-cancel-empty');

  const events = durable(follow);
  assert.deepEqual(durableTypes(events), ['turn/start', 'user/message', 'turn/end']);
  assert.equal(events.some(event => textOf(event['type']) === 'assistant/message'), false);
  const turnEnd = objectOf(events.at(-1));
  assert.equal(textOf(objectOf(objectOf(turnEnd['data'])['reason'])['kind']), 'aborted');
  assert.equal(frames(follow).length, 0);

  const recordsA = await sessionEvents(backend, 'ses-cancel-empty');
  await backend.dispose();
  const backendB = createDshBackend(fake);
  const recordsB = await sessionEvents(backendB, 'ses-cancel-empty');
  assert.deepEqual(recordsB, recordsA);
  await backendB.dispose();
  closeCapture(follow);
});

test('an interrupted run preserves its partial text as an interrupted message', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  const signal = new AbortController().signal;
  await backend.call('session/create', request({ sessionId: 'ses-interrupted', cwd: workspace }), { signal });
  const follow = capture(backend, 'session/follow', request({
    address: { kind: 'session', sessionId: 'ses-interrupted' },
    assistantStream: true,
  }));
  await waitFor(() => follow.items.some(item => typeOf(item) === 'snapshot'), 'snapshot');
  await backend.call('session/prompt', request({
    sessionId: 'ses-interrupted',
    requestId: 'req-interrupted',
    content: [{ type: 'text', text: 'interrupt' }],
  }), { signal });
  const runId = [...fake.runs.keys()][0] ?? '';
  fake.emitDelta('ses-interrupted', runId, 'reasoning', 'thinking');
  fake.emitDelta('ses-interrupted', runId, 'content', 'partial');
  fake.emitTerminal('ses-interrupted', runId, 'interrupted', null, null);
  await settleBackend(backend, 'ses-interrupted');

  const events = durable(follow);
  assert.deepEqual(durableTypes(events), [
    'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
  ]);
  const data = objectOf(objectOf(events[3])['data']);
  assert.equal(data['interrupted'], true);
  assert.deepEqual(arrayOf(objectOf(data['message'])['content']), [
    { type: 'reasoning', text: 'thinking' },
    { type: 'text', text: 'partial' },
  ]);
  const turnEnd = objectOf(events.at(-1));
  assert.equal(textOf(objectOf(objectOf(turnEnd['data'])['reason'])['kind']), 'interrupted');

  const recordsA = await sessionEvents(backend, 'ses-interrupted');
  await backend.dispose();
  fake.model = 'settings-after-interruption';
  const backendB = createDshBackend(fake);
  const recordsB = await sessionEvents(backendB, 'ses-interrupted');
  assert.deepEqual(recordsB, recordsA);
  await backendB.dispose();
  closeCapture(follow);
});

test('cancel passes through the service and ends the wire turn as aborted', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  await backend.call('session/create', request({ sessionId: 'ses-1', cwd: workspace }), {
    signal: new AbortController().signal,
  });
  const follow = capture(backend, 'session/follow', request({ address: { kind: 'session', sessionId: 'ses-1' } }));
  await waitFor(() => follow.items.some(item => typeOf(item) === 'snapshot'), 'snapshot');
  await backend.call('session/prompt', request({
    sessionId: 'ses-1', requestId: 'req-cancel', content: [{ type: 'text', text: 'work' }],
  }), { signal: new AbortController().signal });
  await backend.call('session/cancel', request({ sessionId: 'ses-1' }), {
    signal: new AbortController().signal,
  });
  await settleBackend(backend, 'ses-1');
  assert.deepEqual(fake.cancels, ['ses-1']);
  const turnEnd = objectOf(durable(follow).at(-1));
  const reason = objectOf(objectOf(turnEnd['data'])['reason']);
  assert.equal(textOf(reason['kind']), 'aborted');
  assert.equal(textOf(objectOf(reason['reason'])['kind']), 'user');
  closeCapture(follow);
  await backend.dispose();
});

test('approval waterfall resolves through service.approve and control exposes pending approvals', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake, { approvalTransport: 'waterfall' });
  const events = capture(backend, '$events', args({}));
  await backend.call('session/create', request({ sessionId: 'ses-1', cwd: workspace }), {
    signal: new AbortController().signal,
  });
  const follow = capture(backend, 'session/follow', request({ address: { kind: 'session', sessionId: 'ses-1' } }));
  await waitFor(() => events.items.some(item => typeOf(item) === 'ready'), '$events ready');
  await waitFor(() => follow.items.some(item => typeOf(item) === 'snapshot'), 'snapshot');
  const ready = events.items.find(item => typeOf(item) === 'ready');
  const clientId = textOf(objectOf(ready)['clientId']);

  await backend.call('session/prompt', request({
    sessionId: 'ses-1', requestId: 'req-approval', content: [{ type: 'text', text: 'write' }],
  }), { signal: new AbortController().signal });
  const runId = [...fake.runs.keys()][0] ?? '';
  fake.requestApproval('ses-1', runId, {
    approvalId: 'approval-1',
    toolCallId: 'call-1',
    toolName: 'write_file',
    input: { path: 'a.txt', content: 'Review this complete file content before approving.' },
  });
  await waitFor(() => events.items.some(item => typeOf(item) === 'waterfall'), 'approval waterfall');
  const waterfall = events.items.find(item => typeOf(item) === 'waterfall');
  const waterfallObject = objectOf(waterfall);
  assert.equal(textOf(waterfallObject['event']), 'approval/request');
  assert.equal(textOf(waterfallObject['agentId']), 'ses-1');
  assert.equal(textOf(objectOf(waterfallObject['request'])['toolName']), 'write_file');
  const description = textOf(objectOf(waterfallObject['request'])['reason']);
  assert.match(description, /a\.txt/);
  assert.match(description, /写入内容：\d+ 字节/);
  assert.doesNotMatch(description, /Review this complete file content before approving\./);
  const input = (await fake.getSession({ sessionId: 'ses-1' })).approvals[0]?.input;
  assert.deepEqual(input, { path: 'a.txt', content: 'Review this complete file content before approving.' });

  const control = capture(backend, 'session/control', args({}));
  await waitFor(() => control.items.some(item => typeOf(item) === 'baseline'), 'control baseline');
  const baseline = objectOf(control.items.find(item => typeOf(item) === 'baseline'));
  const approvals = arrayOf(objectOf(baseline['value'])['approvals']);
  assert.equal(approvals.length, 1);
  assert.equal(textOf(objectOf(approvals[0])['approvalId']), 'approval-1');

  const eventId = textOf(waterfallObject['eventId']);
  await backend.call('$events/result', args({
    clientId,
    eventId,
    outcome: { kind: 'result', value: 'allowed-once' },
  }), { signal: new AbortController().signal });
  await waitFor(() => fake.approveCalls.length === 1, 'service approve');
  assert.deepEqual(fake.approveCalls[0], { approvalId: 'approval-1', decision: 'approve' });
  await waitFor(() => events.items.some(item => typeOf(item) === 'cancel'), 'approval cancel');
  await settleBackend(backend, 'ses-1');

  fake.requestApproval('ses-1', runId, {
    approvalId: 'approval-2',
    toolCallId: 'call-2',
    toolName: 'shell',
    input: { command: 'ls' },
  });
  await backend.call('session/approve', request({ approvalId: 'approval-2', decision: 'deny' }), {
    signal: new AbortController().signal,
  });
  assert.deepEqual(fake.approveCalls[1], { approvalId: 'approval-2', decision: 'deny' });
  await settleBackend(backend, 'ses-1');
  const state = objectOf(await backend.call('session/state', request({ sessionId: 'ses-1' }), {
    signal: new AbortController().signal,
  }));
  assert.deepEqual(arrayOf(state['pendingInput']), []);

  closeCapture(control);
  closeCapture(follow);
  closeCapture(events);
  await backend.dispose();
});

test('reconnect deduplicates the replayed prefix and continues the active assistant attempt', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  await backend.call('session/create', request({ sessionId: 'ses-1', cwd: workspace }), {
    signal: new AbortController().signal,
  });
  const first = capture(backend, 'session/follow', request({ address: { kind: 'session', sessionId: 'ses-1' } }));
  await waitFor(() => fake.logs.get('ses-1') !== undefined, 'log');
  await backend.call('session/prompt', request({
    sessionId: 'ses-1', requestId: 'req-reconnect', content: [{ type: 'text', text: 'stream' }],
  }), { signal: new AbortController().signal });
  const runId = [...fake.runs.keys()][0] ?? '';
  await waitFor(() => first.items.some(item => typeOf(item) === 'snapshot'), 'first snapshot');
  await waitFor(() => durable(first).length >= 2, 'first turn prefix');

  fake.emitDelta('ses-1', runId, 'content', 'A');
  await waitFor(() => frames(first).some(frame => textOf(frame['type']) === 'chunk'), 'first chunk');
  closeCapture(first);
  const before = durable(first).length;
  fake.emitDelta('ses-1', runId, 'content', 'B');
  await new Promise(resolve => setTimeout(resolve, 10));

  const second = capture(backend, 'session/follow', request({
    address: { kind: 'session', sessionId: 'ses-1' },
    assistantStream: true,
  }));
  await waitFor(() => second.items.some(item => typeOf(item) === 'snapshot'), 'second snapshot');
  const snapshot = snapshotOf(second);
  const records = arrayOf(snapshot['records']);
  assert.equal(records.length, before + 0);
  const snapshotEvents = records.map(record => objectOf(objectOf(record)['event']));
  assert.deepEqual(durableTypes(snapshotEvents), ['turn/start', 'user/message', 'step/start']);
  snapshotEvents.forEach((event, index) => assert.equal(numberOf(event['seq']), index));
  const baseline = objectOf(snapshot['assistantStream']);
  const active = objectOf(baseline['activeAttempt']);
  assert.equal(numberOf(active['nextIndex']), 3);
  assert.equal(arrayOf(active['stream']).length, 3);

  fake.emitDelta('ses-1', runId, 'content', 'C');
  await waitFor(() => frames(second).some(frame => textOf(frame['type']) === 'chunk'), 'continued chunk');
  const continued = frames(second).find(frame => textOf(frame['type']) === 'chunk');
  assert.equal(numberOf(continued?.['index']), 3);
  fake.emitAssistant('ses-1', runId, { content: 'ABC', usage: { promptTokens: 3, completionTokens: 3, totalTokens: 6 } });
  fake.emitTerminal('ses-1', runId, 'completed', null, 'stop');
  await settleBackend(backend, 'ses-1');
  const combined = [...snapshotEvents, ...durable(second)];
  assert.deepEqual(durableTypes(combined), [
    'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
  ]);
  combined.forEach((event, index) => assert.equal(numberOf(event['seq']), index));

  closeCapture(second);
  await backend.dispose();
});

test('a replay already in flight receives an event appended during the load exactly once', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  await backend.call('session/create', request({ sessionId: 'ses-1', cwd: workspace }), {
    signal: new AbortController().signal,
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  fake.beforeEvents = () => gate;
  const follow = capture(backend, 'session/follow', request({ address: { kind: 'session', sessionId: 'ses-1' } }));
  await waitFor(() => true, 'start');
  const runId = 'run-race';
  fake.runs.set(runId, {
    runId, sessionId: 'ses-1', requestId: 'race', status: 'running',
    createdAt: fake.tick(), updatedAt: fake.tick(), error: null,
  });
  fake.append('ses-1', {
    type: 'run.status', id: fake.id(), at: fake.tick(), sessionId: 'ses-1', runId,
    status: 'running', reason: 'submitted', error: null, finishReason: null,
  });
  release();
  await waitFor(() => follow.items.some(item => typeOf(item) === 'snapshot'), 'snapshot');
  await new Promise(resolve => setTimeout(resolve, 20));
  const snapshot = snapshotOf(follow);
  const snapshotEvents = arrayOf(snapshot['records'])
    .map(record => objectOf(objectOf(record)['event']));
  const combined = [...snapshotEvents, ...durable(follow)];
  assert.deepEqual(durableTypes(combined), ['turn/start']);
  assert.equal(numberOf(combined[0]?.['seq']), 0);
  assert.equal(numberOf(snapshot['cursor']), combined.length - 1);
  closeCapture(follow);
  await backend.dispose();
});


test('workspace list/follow and $events describe the same service Sessions', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  const events = capture(backend, '$events', args({}));
  const workspaces = capture(backend, 'workspace/follow', args({}));
  await waitFor(() => workspaces.items.some(item => typeOf(item) === 'baseline'), 'workspace baseline');
  const baseline = objectOf(workspaces.items.find(item => typeOf(item) === 'baseline'));
  const items = arrayOf(objectOf(baseline['value'])['items']);
  assert.equal(items.length, 1);
  assert.equal(textOf(objectOf(items[0])['path']), workspace);

  await backend.call('session/create', request({ sessionId: 'ses-new', cwd: otherWorkspace }), {
    signal: new AbortController().signal,
  });
  await waitFor(() => workspaces.items.some(item => typeOf(item) === 'upsert'), 'workspace upsert');
  const upsert = objectOf(workspaces.items.find(item => typeOf(item) === 'upsert'));
  assert.equal(textOf(objectOf(upsert['workspace'])['path']), otherWorkspace);
  await waitFor(() => events.items.some(item => typeOf(item) === 'emit'
    && textOf(objectOf(item)['event']) === 'api-session/added'), 'api-session/added');
  await waitFor(() => events.items.some(item => typeOf(item) === 'ready'), '$events ready');

  const list = objectOf(await backend.call('workspace/list', args({}), {
    signal: new AbortController().signal,
  }));
  assert.equal(arrayOf(list['items']).length, 2);

  closeCapture(workspaces);
  closeCapture(events);
  await backend.dispose();
});

test('follow snapshots, pages and cleanup stay consistent after several turns', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  await backend.call('session/create', request({ sessionId: 'ses-1', cwd: workspace }), {
    signal: new AbortController().signal,
  });
  const follow = capture(backend, 'session/follow', request({ address: { kind: 'session', sessionId: 'ses-1' } }));
  await waitFor(() => follow.items.some(item => typeOf(item) === 'snapshot'), 'snapshot');

  for (let turn = 0; turn < 3; turn += 1) {
    await backend.call('session/prompt', request({
      sessionId: 'ses-1',
      requestId: 'req-' + String(turn),
      content: [{ type: 'text', text: 'message ' + String(turn) }],
    }), { signal: new AbortController().signal });
    const runId = [...fake.runs.keys()].at(-1) ?? '';
    fake.emitAssistant('ses-1', runId, {
      content: 'reply ' + String(turn),
      usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
    });
    fake.emitTerminal('ses-1', runId, 'completed', null, 'stop');
  }
  await settleBackend(backend, 'ses-1');

  const page = objectOf(await backend.call('session/page', request({
    address: { kind: 'session', sessionId: 'ses-1' },
    maxMessages: 2,
  }), { signal: new AbortController().signal }));
  const pageRecords = arrayOf(page['records']);
  assert.ok(pageRecords.length > 0);
  assert.equal(page['hasMore'], true);
  const last = objectOf(pageRecords.at(-1));
  assert.equal(numberOf(objectOf(last['event'])['seq']), durable(follow).length - 1);

  const full = objectOf(await backend.call('session/events', request({
    address: { kind: 'session', sessionId: 'ses-1' },
  }), { signal: new AbortController().signal }));
  assert.deepEqual(arrayOf(full['records']), durable(follow).map(event => ({ type: 'event', event })));
  assert.equal(numberOf(full['cursor']), durable(follow).length - 1);

  const beforeListeners = fake.listenerCount();
  closeCapture(follow);
  fake.emitDelta('ses-1', [...fake.runs.keys()][0] ?? '', 'content', 'after-close');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fake.listenerCount(), beforeListeners);
  await backend.dispose();
  assert.equal(fake.listenerCount(), 0);
});

test('control streams a baseline and live projection updates', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  const control = capture(backend, 'session/control', args({}));
  await waitFor(() => control.items.some(item => typeOf(item) === 'baseline'), 'control baseline');
  await backend.call('session/create', request({ sessionId: 'ses-1', cwd: workspace }), {
    signal: new AbortController().signal,
  });
  await backend.call('session/prompt', request({
    sessionId: 'ses-1', requestId: 'req-proj', content: [{ type: 'text', text: 'project' }],
  }), { signal: new AbortController().signal });
  const runId = [...fake.runs.keys()][0] ?? '';
  fake.emitAssistant('ses-1', runId, {
    content: 'done', usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 },
  });
  fake.emitTerminal('ses-1', runId, 'completed', null, 'stop');
  await waitFor(() => control.items.some(item => typeOf(item) === 'projection'), 'projection frame');
  const projections = control.items
    .filter(item => typeOf(item) === 'projection')
    .map(item => objectOf(item));
  assert.ok(projections.length > 0);
  projections.forEach(projection => assert.equal(textOf(projection['sessionId']), 'ses-1'));
  const changes = projections.flatMap(projection => arrayOf(projection['changes']));
  const tokenUsage = changes.find(change => textOf(objectOf(change)['key']) === 'tokenUsage');
  assert.notEqual(tokenUsage, undefined);
  assert.equal(numberOf(objectOf(tokenOf(tokenUsage))['uncachedInputTokens']), 7);
  closeCapture(control);
  await backend.dispose();
});

function tokenOf(change: JsonValue | undefined): JsonObject {
  return objectOf(objectOf(change)['val']);
}

test('REST-owned approval stays pending when native client has no waterfall approval plugin', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  const events = capture(backend, '$events', args({}));
  try {
    await backend.call('session/create', request({ sessionId: 'rest-approval', cwd: workspace }), { signal: new AbortController().signal });
    await waitFor(() => events.items.some(item => typeOf(item) === 'ready'), 'native event connection');
    await backend.call('session/prompt', request({ sessionId: 'rest-approval', requestId: 'rest-request', content: [{ type: 'text', text: 'write' }] }), { signal: new AbortController().signal });
    const runId = [...fake.runs.keys()][0] ?? '';
    fake.requestApproval('rest-approval', runId, {
      approvalId: 'rest-approval-1', toolCallId: 'rest-call', toolName: 'write_file', input: { path: 'proof.txt' },
    });
    await settleBackend(backend, 'rest-approval');
    assert.equal(events.items.some(item => typeOf(item) === 'waterfall'), false);
    assert.equal(fake.approveCalls.length, 0);
    assert.equal((await fake.getSession({ sessionId: 'rest-approval' })).approvals.length, 1);
    await fake.approve({ approvalId: 'rest-approval-1', decision: 'approve' });
    assert.deepEqual(fake.approveCalls, [{ approvalId: 'rest-approval-1', decision: 'approve' }]);
  } finally { closeCapture(events); await backend.dispose(); }
});

test('native approval survives an unclaimed client and reconnect until an explicit decision', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake, { approvalTransport: 'waterfall' });
  const captures: Capture[] = [];
  try {
    await fake.createSession({ sessionId: 'native-reconnect', cwd: workspace });
    const { run } = await fake.submit({ sessionId: 'native-reconnect', requestId: 'native-request', text: 'write' });
    fake.requestApproval('native-reconnect', run.runId, {
      approvalId: 'native-pending', toolCallId: 'native-call', toolName: 'write_file',
      input: { path: 'native.txt', content: 'Keep this pending across a page reload.' },
    });
    const noAnswers: JsonValue[] = [
      { kind: 'next' },
      { kind: 'rejected', error: { name: 'AbortError', message: 'View was detached.' } },
      { kind: 'result' },
    ];
    for (const outcome of noAnswers) {
      const events = capture(backend, '$events', args({}));
      captures.push(events);
      await waitFor(() => events.items.some(item => typeOf(item) === 'waterfall'), 'pending approval after reconnect');
      const ready = objectOf(events.items.find(item => typeOf(item) === 'ready'));
      const pending = objectOf(events.items.find(item => typeOf(item) === 'waterfall'));
      await backend.call('$events/result', args({ clientId: ready['clientId'], eventId: pending['eventId'], outcome }), {
        signal: new AbortController().signal,
      });
      assert.equal(fake.approveCalls.length, 0);
      assert.equal((await fake.getSession({ sessionId: 'native-reconnect' })).approvals.length, 1);
      closeCapture(events);
    }
    const events = capture(backend, '$events', args({}));
    captures.push(events);
    await waitFor(() => events.items.some(item => typeOf(item) === 'waterfall'), 'explicit decision after reconnect');
    const ready = objectOf(events.items.find(item => typeOf(item) === 'ready'));
    const pending = objectOf(events.items.find(item => typeOf(item) === 'waterfall'));
    const answer = args({
      clientId: ready['clientId'], eventId: pending['eventId'], outcome: { kind: 'result', value: 'rejected' },
    });
    await backend.call('$events/result', answer, { signal: new AbortController().signal });
    await backend.call('$events/result', answer, { signal: new AbortController().signal });
    assert.deepEqual(fake.approveCalls, [{ approvalId: 'native-pending', decision: 'deny' }]);
    assert.equal((await fake.getSession({ sessionId: 'native-reconnect' })).approvals.length, 0);
  } finally {
    for (const item of captures) closeCapture(item);
    await backend.dispose();
  }
});

test('native shell access and reading metadata follow actual completions without changing history', async () => {
  const fake = new FakeService();
  const backend = createDshBackend(fake);
  const access = capture(backend, 'remoteAccess/follow', args({}));
  const reading = capture(backend, 'sessionStatus/follow', args({}));
  let reconnect: Capture | undefined;
  try {
    await waitFor(() => access.items.length > 0, 'access baseline');
    const baseline = objectOf(access.items[0]);
    assert.equal(baseline['owner'], false);
    assert.match(JSON.stringify(baseline), /settings\/describe/);
    assert.doesNotMatch(JSON.stringify(baseline), /workspace\/(rename|delete|create)/);
    assert.deepEqual(reading.items[0], { type: 'baseline', items: [] });
    await fake.createSession({ sessionId: 'reading', cwd: workspace });
    await waitFor(() => access.items.some(item => typeOf(item) === 'upsert'), 'new session access');
    const grants = access.items.filter(item => typeOf(item) === 'upsert').map(item => objectOf(objectOf(item)['grant']));
    const sessionGrant = grants.find(grant => objectOf(grant['resource'])['id'] === 'reading');
    assert.ok(sessionGrant);
    assert.ok(arrayOf(sessionGrant['actions']).includes('session/prompt'));
    assert.ok(arrayOf(sessionGrant['actions']).includes('session/cancel'));
    assert.doesNotMatch(JSON.stringify(grants), /session\/fork|session\/rename|workspace\/(rename|delete|pin)/);
    const { run } = await fake.submit({ sessionId: 'reading', requestId: 'reading-request', text: 'hello' });
    fake.emitAssistant('reading', run.runId, { content: 'complete' });
    fake.emitTerminal('reading', run.runId, 'completed', null, 'stop');
    await waitFor(() => reading.items.some(item => typeOf(item) === 'changed'
      && objectOf(objectOf(item)['state'])['completedTurn'] === 1), 'reading completion');
    const before = JSON.stringify(await fake.events({ sessionId: 'reading' }));
    await backend.call('sessionStatus/mark', args({ sessionId: 'reading', action: { type: 'unread' } }), {
      signal: new AbortController().signal,
    });
    await backend.call('sessionStatus/mark', args(['reading', { type: 'acknowledge', throughTurn: 99 }]), {
      signal: new AbortController().signal,
    });
    const acknowledged = objectOf(objectOf(reading.items.at(-1))['state']);
    assert.equal(acknowledged['readTurn'], 1);
    assert.equal(acknowledged['manualUnread'], true);
    await backend.call('sessionStatus/mark', args({ sessionId: 'reading', action: { type: 'read', throughTurn: 1 } }), {
      signal: new AbortController().signal,
    });
    const read = objectOf(objectOf(reading.items.at(-1))['state']);
    assert.equal(read['manualUnread'], false);
    closeCapture(reading);
    reconnect = capture(backend, 'sessionStatus/follow', args({}));
    assert.deepEqual(arrayOf(objectOf(reconnect.items[0])['items']), [read]);
    assert.equal(JSON.stringify(await fake.events({ sessionId: 'reading' })), before);
    await assert.rejects(backend.call('sessionStatus/mark', args({ sessionId: 'reading', action: { type: 'read', throughTurn: -1 } }), {
      signal: new AbortController().signal,
    }), error => error instanceof DshBackendFailure && error.code === 'gateway/bad-request');
  } finally {
    closeCapture(access); closeCapture(reading); if (reconnect !== undefined) closeCapture(reconnect);
    await backend.dispose();
  }
});
